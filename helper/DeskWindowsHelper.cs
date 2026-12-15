// DeskWindowsHelper.cs: the Windows desk helper of
// @vibecontrols/vibe-plugin-desk-windows (BOFF-16566).
//
// desk_windows_helper.ps1 compiles this file with Add-Type, so it is written
// for the C# 5 compiler of the .NET Framework 4.x (no string interpolation,
// no `?.`, no expression-bodied members).
//
// One process serves one desk for as long as the agent runs. It speaks JSON
// over stdin and stdout, one object per line:
//
//   helper -> {"ready":true,"width":W,"height":H,"left":L,"top":T,"uia":true}
//   agent  -> {"id":1,"op":"click","target":{"by":"ref","ref":"e3"},"button":"left","count":1}
//   helper -> {"id":1,"ok":true}
//          or {"id":1,"ok":false,"code":"TARGET_NOT_FOUND","message":"..."}
//
// Operations:
//   screenshot    every monitor (the virtual screen) as a PNG, base64, with
//                 password fields and fields labelled as secrets boxed out
//   snapshot      the UI Automation elements on screen, each with a ref
//   click         target, button ("left" | "right"), count (1 | 2)
//   type          text, optional target to focus first
//   key           combos: [[{vk,ext} | {char}, ...], ...]; all but the last
//                 key of a combo are held while the last is pressed
//   scroll        notchesX, notchesY (positive: right, down), optional target
//   focus_window  app (process name), optional title (substring)
//   active_app    the app of the window in front: {"app":{"name","exe","title"}}
//                 or {"app":null} when no window is in front
//   indicator     state {stewardName, since, holderKind?} shows the "Steward
//                 in control" indicator; with holderKind "workflow" the name
//                 is the whole label ("FluidGrids workflow Invoices"); state
//                 null hides it
//   viewing       state {since, viewers: ["person"|"steward"|"workflow"]}
//                 shows the purple "being viewed" live-view state (BOFF-19327,
//                 DR12), composed with indicator when both are active; state
//                 null clears the viewing state without hiding control
//   watch_input   on (bool): while on, the person's own mouse and keyboard
//                 input is reported as "input" events (S-16567)
//
// Desk contract v3 operations (BOFF-18560), sent with "v3": true so they get
// the v3 error codes and an error "detail"; see the "Desk contract v3"
// section below: find, get, invoke, set_value, toggle, select, expand,
// list_windows, open_app (then launch_windows, which the backend polls for
// the new window), close_app, window_state, highlight, tree (snapshot with
// options, desk-tree-v1) and sessions. A version 2 request (no "v3")
// gets exactly the codes it got before.
//
// Events the helper sends on its own, without an id (BOFF-16566):
//
//   {"event":"kill","source":"hotkey"|"tray"}  the person pressed the kill
//          hotkey (Ctrl+Alt+Shift+K) or "Stop Steward" in the tray menu
//   {"event":"notice","message":"..."}          something the person should
//          know, for example a kill hotkey another program already holds
//   {"event":"input","kind":"pointer"|"keyboard"}  while watch_input is on,
//          the person moved the mouse, clicked, scrolled or pressed a key
//          (S-16567). Low-level hooks see every input; input that a program
//          injected (SendInput, so this helper's own actions and a takeover
//          from the live view too) carries LLMHF_INJECTED / LLKHF_INJECTED
//          (or the LOWER_IL variants) and is ignored. At most one event per
//          kind every 100 ms.
//
// The indicator, the tray icon and the hotkey live on their own UI thread
// (StewardControls), so the hotkey works while a request is running.
//
// Coordinates on the wire are pixels of the screenshot: (0, 0) is the top
// left corner of the virtual screen. The process is per-monitor DPI aware,
// so they are physical pixels.
//
// A click (left, single) or a scroll on a ref goes through a UI Automation
// control pattern first (Invoke, Toggle or SelectionItem; Scroll), and
// `type` on a ref focuses the element through UI Automation. The reply says
// "via":"uia" or "via":"input". Everything else, and every case where the
// element has no fitting pattern, goes through SendInput, which is subject
// to UIPI: windows of elevated (administrator) processes and the secure
// desktop (UAC, lock screen) cannot be driven. Windows drops such input
// without an error, so the helper checks first: a target (or, for keys, the
// window in front) whose process runs at a higher integrity level than the
// helper, and any action while the input desktop is not the user's desktop,
// is refused with DESK_OFFLINE, not reported as done. Text itself is always typed as keystrokes:
// ValuePattern.SetValue would replace the whole value, not type at the caret.

using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;

namespace VibeDeskWindows
{
    /// <summary>A request that failed for a reason the caller can act on.</summary>
    public class OpException : Exception
    {
        public readonly string Code;
        /// <summary>Contract v3 `error.detail`; sent only on v3 requests.</summary>
        public readonly Dictionary<string, object> Detail;

        public OpException(string code, string message) : base(message)
        {
            Code = code;
        }

        public OpException(string code, string message, Dictionary<string, object> detail) : base(message)
        {
            Code = code;
            Detail = detail;
        }
    }

    internal static class Native
    {
        public const uint INPUT_MOUSE = 0;
        public const uint INPUT_KEYBOARD = 1;
        public const uint MOUSEEVENTF_MOVE = 0x0001;
        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_WHEEL = 0x0800;
        public const uint MOUSEEVENTF_HWHEEL = 0x1000;
        public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        public const uint KEYEVENTF_KEYUP = 0x0002;
        public const uint KEYEVENTF_UNICODE = 0x0004;
        public const int WHEEL_DELTA = 120;
        public const int GWL_EXSTYLE = -20;
        public const long WS_EX_TOOLWINDOW = 0x00000080L;
        public const uint GA_ROOT = 2;
        public const int SW_RESTORE = 9;
        public const int DWMWA_CLOAKED = 14;
        public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Explicit)]
        public struct InputUnion
        {
            [FieldOffset(0)]
            public MOUSEINPUT mi;
            [FieldOffset(0)]
            public KEYBDINPUT ki;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT
        {
            public uint type;
            public InputUnion u;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT
        {
            public int X;
            public int Y;
        }

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetCursorPos(int x, int y);

        [DllImport("user32.dll")]
        public static extern bool GetCursorPos(out POINT point);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern short VkKeyScanW(char ch);

        [DllImport("user32.dll")]
        public static extern uint MapVirtualKeyW(uint uCode, uint uMapType);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowTextLengthW(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int maxCount);

        [DllImport("user32.dll")]
        public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

        [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
        public static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int index);

        [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
        public static extern int GetWindowLong32(IntPtr hWnd, int index);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool BringWindowToTop(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int cmd);

        [DllImport("user32.dll")]
        public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);

        [DllImport("kernel32.dll")]
        public static extern uint GetCurrentThreadId();

        [DllImport("user32.dll")]
        public static extern IntPtr WindowFromPoint(POINT point);

        [DllImport("user32.dll")]
        public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        public const int WM_HOTKEY = 0x0312;
        public const uint MOD_ALT = 0x0001;
        public const uint MOD_CONTROL = 0x0002;
        public const uint MOD_SHIFT = 0x0004;
        public const uint MOD_NOREPEAT = 0x4000;
        public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        public const uint TOKEN_QUERY = 0x0008;
        public const int TokenIntegrityLevel = 25;
        public const int UOI_NAME = 2;
        public const uint DESKTOP_READOBJECTS = 0x0001;

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint modifiers, uint vk);

        [DllImport("user32.dll")]
        public static extern bool UnregisterHotKey(IntPtr hWnd, int id);

        [DllImport("kernel32.dll")]
        public static extern uint GetCurrentProcessId();

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);

        [DllImport("kernel32.dll")]
        public static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder name, ref int size);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int returned);

        [DllImport("advapi32.dll")]
        public static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);

        [DllImport("advapi32.dll")]
        public static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);

        // Native Windows Credential Manager API (H2 / BOFF-19434): stage and
        // delete temporary TERMSRV/* credentials without passing secrets on
        // process command lines (cmdkey /pass:...) or environment variables.
        public const uint CRED_TYPE_GENERIC = 1;
        public const uint CRED_PERSIST_SESSION = 1;
        public const int ERROR_NOT_FOUND = 1168;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct CREDENTIAL
        {
            public uint Flags;
            public uint Type;
            public string TargetName;
            public string Comment;
            public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
            public uint CredentialBlobSize;
            public IntPtr CredentialBlob;
            public uint Persist;
            public uint AttributeCount;
            public IntPtr Attributes;
            public string TargetAlias;
            public string UserName;
        }

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CredWriteW([In] ref CREDENTIAL userCredential, [In] uint flags);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CredDeleteW(string target, uint type, uint flags);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credentialPtr);

        [DllImport("advapi32.dll")]
        public static extern void CredFree(IntPtr buffer);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);

        [DllImport("user32.dll")]
        public static extern bool CloseDesktop(IntPtr desktop);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool GetUserObjectInformationW(IntPtr obj, int index, StringBuilder info, int length, out int needed);

        [DllImport("dwmapi.dll")]
        public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out int value, int size);

        [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")]
        public static extern int DwmGetWindowRect(IntPtr hWnd, int attribute, out RECT value, int size);

        // App scope (BOFF-18648, BOFF-18783): per-window screenshot
        // composition (PW_RENDERFULLCONTENT) and keys the person already holds.
        public const uint PW_RENDERFULLCONTENT = 0x00000002;

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);

        [DllImport("user32.dll")]
        public static extern short GetAsyncKeyState(int vk);

        [StructLayout(LayoutKind.Sequential)]
        public struct GUITHREADINFO
        {
            public int cbSize;
            public uint flags;
            public IntPtr hwndActive;
            public IntPtr hwndFocus;
            public IntPtr hwndCapture;
            public IntPtr hwndMenuOwner;
            public IntPtr hwndMoveSize;
            public IntPtr hwndCaret;
            public RECT rcCaret;
        }

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool GetGUIThreadInfo(uint threadId, ref GUITHREADINFO info);

        [DllImport("user32.dll")]
        public static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc callback, IntPtr lParam);

        // Pause on the person's input (S-16567): low-level input hooks.
        public const int WH_KEYBOARD_LL = 13;
        public const int WH_MOUSE_LL = 14;
        public const uint LLMHF_INJECTED = 0x00000001;
        public const uint LLMHF_LOWER_IL_INJECTED = 0x00000002;
        public const uint LLKHF_LOWER_IL_INJECTED = 0x00000002;
        public const uint LLKHF_INJECTED = 0x00000010;

        [StructLayout(LayoutKind.Sequential)]
        public struct MSLLHOOKSTRUCT
        {
            public POINT pt;
            public uint mouseData;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct KBDLLHOOKSTRUCT
        {
            public uint vkCode;
            public uint scanCode;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        public delegate IntPtr LowLevelHookProc(int code, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr SetWindowsHookExW(int hookId, LowLevelHookProc proc, IntPtr module, uint threadId);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool UnhookWindowsHookEx(IntPtr hook);

        [DllImport("user32.dll")]
        public static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr GetModuleHandleW(string name);

        // Native recording, click-swallowing pick_point, and password classification (BOFF-19528).
        public const int WM_KEYDOWN = 0x0100;
        public const int WM_SYSKEYDOWN = 0x0104;
        public const int WM_LBUTTONDOWN = 0x0201;
        public const int WM_LBUTTONUP = 0x0202;
        public const int WM_RBUTTONDOWN = 0x0204;
        public const int WM_RBUTTONUP = 0x0205;
        public const int WM_MBUTTONDOWN = 0x0207;
        public const int WM_MBUTTONUP = 0x0208;
        public const uint EVENT_SYSTEM_FOREGROUND = 0x0003;
        public const uint EVENT_OBJECT_FOCUS = 0x8005;
        public const long ES_PASSWORD = 0x0020L;

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetProcessTimes(
            IntPtr hProcess,
            out System.Runtime.InteropServices.ComTypes.FILETIME creationTime,
            out System.Runtime.InteropServices.ComTypes.FILETIME exitTime,
            out System.Runtime.InteropServices.ComTypes.FILETIME kernelTime,
            out System.Runtime.InteropServices.ComTypes.FILETIME userTime);

        [DllImport("user32.dll")]
        public static extern short GetKeyState(int nVirtKey);

        [DllImport("user32.dll")]
        public static extern IntPtr GetKeyboardLayout(uint idThread);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int ToUnicodeEx(
            uint wVirtKey, uint wScanCode, byte[] lpKeyState,
            [Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pwszBuff,
            int cchBuff, uint wFlags, IntPtr dwhkl);

        [DllImport("user32.dll")]
        public static extern uint GetDoubleClickTime();

        // Desk contract v3 (BOFF-18560).
        public const uint WM_CLOSE = 0x0010;
        public const int SW_MAXIMIZE = 3;
        public const int SW_MINIMIZE = 6;
        public const uint GW_ENABLEDPOPUP = 6;
        public const int WTSConnectState = 8;
        public const int WTSSessionInfoEx = 25;
        public const int WTS_SESSIONSTATE_LOCK = 0;
        public const int WTS_SESSIONSTATE_UNLOCK = 1;
        public const int WTSActive = 0;

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetClassNameW(IntPtr hWnd, StringBuilder name, int maxCount);

        [DllImport("user32.dll")]
        public static extern bool IsZoomed(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindowEnabled(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern IntPtr GetWindow(IntPtr hWnd, uint command);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool PostMessageW(IntPtr hWnd, uint message, IntPtr wParam, IntPtr lParam);

        // Foreground window message-queue drain during chunked typing (BOFF-18657).
        public const uint WM_NULL = 0x0000;
        public const uint WM_GETTEXTLENGTH = 0x000E;
        public const uint SMTO_ABORTIFHUNG = 0x0002;
        public const int ERROR_ACCESS_DENIED = 5;
        public const int ERROR_INVALID_WINDOW_HANDLE = 1400;
        public const int ERROR_TIMEOUT = 1460;

        [DllImport("kernel32.dll")]
        public static extern void SetLastError(uint dwErrCode);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr SendMessageTimeoutW(
            IntPtr hWnd,
            uint msg,
            IntPtr wParam,
            IntPtr lParam,
            uint flags,
            uint timeoutMs,
            out IntPtr result);

        [DllImport("wtsapi32.dll", SetLastError = true)]
        public static extern bool WTSQuerySessionInformationW(IntPtr server, int sessionId, int infoClass, out IntPtr buffer, out int bytes);

        [DllImport("wtsapi32.dll")]
        public static extern void WTSFreeMemory(IntPtr memory);

        public const int STD_INPUT_HANDLE = -10;
        public const int STD_OUTPUT_HANDLE = -11;
        public const int STD_ERROR_HANDLE = -12;
        public const uint HANDLE_FLAG_INHERIT = 0x00000001;

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr GetStdHandle(int which);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

        [DllImport("kernel32.dll")]
        public static extern ulong GetTickCount64();

        public const long WS_EX_LAYERED = 0x00080000L;

        [DllImport("gdi32.dll")]
        public static extern IntPtr CreateRectRgn(int left, int top, int right, int bottom);

        [DllImport("gdi32.dll")]
        public static extern bool DeleteObject(IntPtr obj);

        [DllImport("user32.dll")]
        public static extern int GetWindowRgn(IntPtr hWnd, IntPtr hRgn);

        [DllImport("dwmapi.dll")]
        public static extern int DwmIsCompositionEnabled(out bool enabled);

        public const int GWL_STYLE = -16;
        public const long WS_CHILD = 0x40000000L;
        public const uint EVENT_OBJECT_CREATE = 0x8000;
        public const uint EVENT_OBJECT_DESTROY = 0x8001;
        public const uint EVENT_OBJECT_SHOW = 0x8002;
        public const uint EVENT_OBJECT_HIDE = 0x8003;
        public const uint EVENT_OBJECT_LOCATIONCHANGE = 0x800B;
        public const uint EVENT_OBJECT_PARENTCHANGE = 0x800F;
        public const uint WINEVENT_OUTOFCONTEXT = 0x0000;
        public const uint WINEVENT_SKIPOWNPROCESS = 0x0002;

        public delegate void WinEventDelegate(
            IntPtr hWinEventHook, uint eventType, IntPtr hwnd,
            int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);

        [DllImport("user32.dll")]
        public static extern IntPtr SetWinEventHook(
            uint eventMin, uint eventMax, IntPtr hmodWinEventProc,
            WinEventDelegate lpfnWinEventProc, uint idProcess, uint idThread, uint dwFlags);

        [DllImport("user32.dll")]
        public static extern bool UnhookWinEvent(IntPtr hWinEventHook);

        public static long Style(IntPtr hWnd)
        {
            if (IntPtr.Size == 8)
            {
                return GetWindowLongPtr64(hWnd, GWL_STYLE).ToInt64();
            }
            return GetWindowLong32(hWnd, GWL_STYLE);
        }

        public static long ExStyle(IntPtr hWnd)
        {
            if (IntPtr.Size == 8)
            {
                return GetWindowLongPtr64(hWnd, GWL_EXSTYLE).ToInt64();
            }
            return GetWindowLong32(hWnd, GWL_EXSTYLE);
        }
    }

    /// <summary>A top-level window as the snapshot and the window targets see it.</summary>
    internal class WindowInfo
    {
        public IntPtr Handle;
        public string App;
        public string Title;
        public Rectangle Bounds;
        public bool Minimized;
        public bool Tool;
        public uint Pid;
    }

    /// <summary>A ref from the last snapshot: the element and its top-level window.</summary>
    internal class RefEntry
    {
        public AutomationElement Element;
        public IntPtr Window;
    }

    /// <summary>A resolved target: a screen point and, for refs and windows, the window to bring forward.</summary>
    internal class TargetPoint
    {
        public int X;
        public int Y;
        public IntPtr Window;
        public AutomationElement Element;
    }

    public static class Helper
    {
        private const int MaxElements = 500;
        private const int MaxText = 20000;
        private const int MaxName = 120;
        private const int MaxValue = 200;
        private const int MaxWindows = 50;
        /// <summary>Top-level windows walked for a snapshot, front to back. Masking walks them all.</summary>
        private const int MaxWalkedWindows = 40;
        /// <summary>UTF-16 code units per SendInput chunk (32 INPUT events), sized below Win32/RDP queue burst limits (BOFF-18657).</summary>
        private const int TypeChunk = 16;
        /// <summary>Brief yield after SendInput when draining non-edit windows via WM_NULL.</summary>
        private const int TypeChunkYieldMs = 10;
        /// <summary>Poll slice while waiting for an Edit/RichEdit control's WM_GETTEXTLENGTH to consume a chunk.</summary>
        private const int TypeDrainPollMs = 5;
        /// <summary>Quiet period after a partial length change (e.g. replaced selection or MaxLength) before moving on.</summary>
        private const int TypeDrainSettleMs = 45;
        /// <summary>Quiet period before disabling WM_GETTEXTLENGTH probing on a control that does not advance length.</summary>
        private const int TypeDrainNoChangeMs = 35;
        /// <summary>Fallback bounded sleep when no foreground window is available for WM_NULL message-queue draining.</summary>
        private const int TypeDrainFallbackMs = 15;
        /// <summary>Maximum time (ms) to wait for the target window's message loop to answer WM_NULL/WM_GETTEXTLENGTH between chunks.</summary>
        private const uint TypeDrainTimeoutMs = 3000;
        private const int MaxNotches = 100;

        private static readonly Regex SecretName = new Regex(
            @"pass(word|phrase|code)|secret|token|api.?key|otp|one.?time|card.?(number|no)|cvv|cvc|security.?code|pin\b",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

        private static readonly HashSet<string> InteractiveTypes = new HashSet<string>
        {
            "button", "check box", "combo box", "edit", "hyperlink", "list item", "menu item",
            "radio button", "slider", "spinner", "split button", "tab item", "tree item",
            "data item", "document", "header item", "scroll bar",
            // Containers, as scroll targets.
            "list", "tree", "data grid", "table"
        };

        private static readonly HashSet<string> ReadableTypes = new HashSet<string>
        {
            "text", "status bar", "tool tip", "header", "title bar"
        };

        private static readonly HashSet<string> ValueTypes = new HashSet<string>
        {
            "edit", "combo box", "spinner", "document"
        };

        private const int MaxStdinLineBytes = 16 * 1024 * 1024;
        private static JavaScriptSerializer json;
        private static JavaScriptSerializer stdinJson;
        private static StreamWriter output;
        private static Dictionary<string, RefEntry> refs = new Dictionary<string, RefEntry>();
        private static string uiaError;
        private static uint ownPid;
        private static int ownIntegrity = -1;

        public static int Run()
        {
            SetDpiAwareness();
            // The protocol pipes stay with this process: an application that
            // open_app starts must not inherit them (it could write into the
            // reply stream, or keep the pipes open after the helper exits).
            int[] standard = { Native.STD_INPUT_HANDLE, Native.STD_OUTPUT_HANDLE, Native.STD_ERROR_HANDLE };
            foreach (int which in standard)
            {
                IntPtr handle = Native.GetStdHandle(which);
                if (handle != IntPtr.Zero && handle != new IntPtr(-1))
                {
                    Native.SetHandleInformation(handle, Native.HANDLE_FLAG_INHERIT, 0);
                }
            }
            json = new JavaScriptSerializer();
            json.MaxJsonLength = int.MaxValue;
            json.RecursionLimit = 32;
            stdinJson = new JavaScriptSerializer();
            stdinJson.MaxJsonLength = MaxStdinLineBytes;
            stdinJson.RecursionLimit = 32;
            UTF8Encoding utf8 = new UTF8Encoding(false);
            output = new StreamWriter(Console.OpenStandardOutput(), utf8);
            output.NewLine = "\n";
            output.AutoFlush = true;
            BoundedLineReader input = new BoundedLineReader(Console.OpenStandardInput(), MaxStdinLineBytes);

            Rectangle screen = SystemInformation.VirtualScreen;
            if (screen.Width <= 0 || screen.Height <= 0)
            {
                Dictionary<string, object> fatal = new Dictionary<string, object>();
                fatal["fatal"] = "no interactive desktop: the agent is not running in a signed-in Windows session";
                Write(fatal);
                return 2;
            }
            try
            {
                string probe = AutomationElement.RootElement.Current.ClassName;
                GC.KeepAlive(probe);
            }
            catch (Exception ex)
            {
                uiaError = Clip(ex.Message, 200);
            }

            Dictionary<string, object> ready = new Dictionary<string, object>();
            ready["ready"] = true;
            ready["width"] = screen.Width;
            ready["height"] = screen.Height;
            ready["left"] = screen.Left;
            ready["top"] = screen.Top;
            ready["uia"] = uiaError == null;
            ready["monoNowMs"] = (long)Native.GetTickCount64();
            if (uiaError != null)
            {
                ready["uiaError"] = uiaError;
            }
            Write(ready);
            ownPid = Native.GetCurrentProcessId();
            ownIntegrity = IntegrityOf(ownPid);
            StewardControls.Start();
            InputHooks.Start();

            string line;
            bool oversized;
            while ((line = input.ReadLine(out oversized)) != null)
            {
                if (oversized)
                {
                    Emit("notice", "message", "the Windows desk helper received an oversized request frame and stopped");
                    break;
                }
                if (line.Trim().Length == 0)
                {
                    continue;
                }
                Dictionary<string, object> request;
                try
                {
                    request = stdinJson.Deserialize<Dictionary<string, object>>(line);
                }
                catch (Exception)
                {
                    continue; // not a request; there is no id to answer
                }
                if (request == null || !request.ContainsKey("id"))
                {
                    continue;
                }
                Dictionary<string, object> reply = Handle(request);
                if (reply != null)
                {
                    Write(reply);
                }
            }
            InputHooks.Stop();
            StewardControls.Stop();
            return 0;
        }

        private sealed class BoundedLineReader
        {
            private readonly Stream stream;
            private readonly int maxBytes;
            private readonly byte[] readBuf = new byte[4096];
            private int bufPos;
            private int bufLen;

            public BoundedLineReader(Stream stream, int maxBytes)
            {
                this.stream = stream;
                this.maxBytes = maxBytes;
            }

            public string ReadLine(out bool oversized)
            {
                oversized = false;
                MemoryStream line = new MemoryStream();
                bool sawAny = false;
                for (;;)
                {
                    if (bufPos >= bufLen)
                    {
                        bufPos = 0;
                        bufLen = stream.Read(readBuf, 0, readBuf.Length);
                        if (bufLen <= 0)
                        {
                            if (!sawAny)
                            {
                                return null;
                            }
                            return Encoding.UTF8.GetString(line.GetBuffer(), 0, (int)line.Length);
                        }
                    }
                    sawAny = true;
                    int nl = Array.IndexOf(readBuf, (byte)'\n', bufPos, bufLen - bufPos);
                    if (nl >= 0)
                    {
                        int segLen = nl - bufPos;
                        if (segLen > 0 && readBuf[nl - 1] == (byte)'\r')
                        {
                            segLen--;
                        }
                        if (line.Length + segLen > maxBytes)
                        {
                            oversized = true;
                            bufPos = nl + 1;
                            return "";
                        }
                        if (segLen > 0)
                        {
                            line.Write(readBuf, bufPos, segLen);
                        }
                        bufPos = nl + 1;
                        return Encoding.UTF8.GetString(line.GetBuffer(), 0, (int)line.Length);
                    }
                    int rem = bufLen - bufPos;
                    if (line.Length + rem > maxBytes)
                    {
                        oversized = true;
                        bufPos = bufLen;
                        return "";
                    }
                    line.Write(readBuf, bufPos, rem);
                    bufPos = bufLen;
                }
            }
        }

        private static readonly object writeLock = new object();

        private static void Write(Dictionary<string, object> message)
        {
            string line = json.Serialize(message);
            lock (writeLock)
            {
                output.WriteLine(line);
            }
        }

        /// <summary>Write an asynchronous reply or event safely from any thread.</summary>
        internal static void WriteSafe(Dictionary<string, object> message)
        {
            try
            {
                Write(message);
            }
            catch (Exception)
            {
                // stdout is gone: the agent stopped, and the helper is about to exit.
            }
        }

        /// <summary>Send an event line (no id). Called from the UI thread too.</summary>
        internal static void Emit(string name, string key, string value)
        {
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["event"] = name;
            message[key] = value;
            WriteSafe(message);
        }

        /// <summary>Send a structured record_input event line linearized with revocation epoch at write time (BOFF-19528).</summary>
        internal static void EmitRecordInput(int generation, int epoch, Dictionary<string, object> input)
        {
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["event"] = "record_input";
            message["generation"] = generation;
            message["input"] = input;
            string line;
            try
            {
                line = json.Serialize(message);
            }
            catch (Exception)
            {
                return;
            }
            try
            {
                lock (writeLock)
                {
                    if (InputHooks.RevocationEpoch != epoch || !VibeDeskWindows.RecordInput.IsActiveFor(generation, epoch))
                    {
                        return;
                    }
                    output.WriteLine(line);
                }
            }
            catch (Exception)
            {
                // stdout is gone
            }
        }

        internal static bool IsOwnPid(uint pid)
        {
            return pid != 0 && pid == ownPid;
        }

        internal static bool HasUia()
        {
            return uiaError == null;
        }

        internal static bool IsUserDesktopActive()
        {
            string unusedReason;
            return CheckBoundDesktopSafety(out unusedReason);
        }

        internal static bool IsElevatedPid(uint pid)
        {
            if (pid == 0 || pid == ownPid)
            {
                return false;
            }
            return IntegrityOf(pid) > ownIntegrity;
        }

        internal static string ProcessNameOfPid(uint pid)
        {
            if (pid == 0)
            {
                return "";
            }
            try
            {
                return Process.GetProcessById((int)pid).ProcessName;
            }
            catch (Exception)
            {
                return "";
            }
        }

        internal static string ExeNameOfPid(uint pid, string processName)
        {
            return ExeName(pid, processName);
        }

        internal static string TitleOfWindow(IntPtr hWnd)
        {
            return WindowTitle(hWnd);
        }

        internal static string ClassOfWindow(IntPtr hWnd)
        {
            return WindowClass(hWnd);
        }

        internal static string SanitizeDisplay(string value, int max)
        {
            if (string.IsNullOrEmpty(value))
            {
                return "";
            }
            StringBuilder clean = new StringBuilder(Math.Min(value.Length, max));
            for (int i = 0; i < value.Length && clean.Length < max; i++)
            {
                char ch = value[i];
                int c = ch;
                bool unsafeChar = c < 0x20
                    || (c >= 0x7F && c <= 0x9F)
                    || (c >= 0x200B && c <= 0x200F)
                    || (c >= 0x2028 && c <= 0x202E)
                    || (c >= 0x2060 && c <= 0x2069)
                    || c == 0xFEFF;
                if (!unsafeChar)
                {
                    clean.Append(ch);
                }
            }
            return clean.ToString().Trim();
        }

        private static Dictionary<string, object> Handle(Dictionary<string, object> request)
        {
            Dictionary<string, object> reply;
            object v3Flag;
            v3 = request.TryGetValue("v3", out v3Flag) && v3Flag is bool && (bool)v3Flag;
            try
            {
                string op = GetString(request, "op");
                // The app scope holds for this request only (BOFF-18648).
                object scopeValue;
                appScope = request.TryGetValue("appScope", out scopeValue) ? ParseScope(scopeValue) : null;
                scopeNames = appScope == null ? null : new Dictionary<uint, string[]>();
                bool boundType = op == "type" && request.ContainsKey("expectedWindow");
                if (op != "active_app" && op != "indicator" && op != "viewing" && op != "recording"
                    && op != "sessions" && op != "watch_input"
                    && op != "record_start" && op != "record_stop"
                    && op != "pick_point" && op != "pick_cancel"
                    && op != "cred_write" && op != "cred_delete"
                    && !boundType)
                {
                    RequireUserDesktop();
                }
                switch (op)
                {
                    case "active_app": reply = OpActiveApp(); break;
                    case "indicator": reply = OpIndicator(request); break;
                    case "viewing": reply = OpViewing(request); break;
                    case "recording": reply = OpRecording(request); break;
                    case "watch_input": reply = OpWatchInput(request); break;
                    case "record_start": reply = OpRecordStart(request); break;
                    case "record_stop": reply = OpRecordStop(request); break;
                    case "pick_point": OpPickPoint(request); return null;
                    case "pick_cancel": reply = OpPickCancel(request); break;
                    case "cred_write": reply = OpCredWrite(request); break;
                    case "cred_delete": reply = OpCredDelete(request); break;
                    case "screenshot": reply = OpScreenshot(); break;
                    case "snapshot": reply = OpSnapshot(); break;
                    case "click": reply = OpClick(request); break;
                    case "type": reply = OpType(request); break;
                    case "key": reply = OpKey(request); break;
                    case "scroll": reply = OpScroll(request); break;
                    case "focus_window": reply = OpFocusWindow(request); break;
                    // Desk contract v3 (BOFF-18560); the backend sends these with "v3": true.
                    case "find": reply = OpFind(request); break;
                    case "get": reply = OpGet(request); break;
                    case "invoke": reply = OpInvoke(request); break;
                    case "set_value": reply = OpSetValue(request); break;
                    case "toggle": reply = OpToggle(request); break;
                    case "select": reply = OpSelect(request); break;
                    case "expand": reply = OpExpand(request); break;
                    case "list_windows": reply = OpListWindows(request); break;
                    case "open_app": reply = OpOpenApp(request); break;
                    case "launch_windows": reply = OpLaunchWindows(request); break;
                    case "close_app": reply = OpCloseApp(request); break;
                    case "window_state": reply = OpWindowState(request); break;
                    case "highlight": reply = OpHighlight(request); break;
                    case "tree": reply = OpTree(request); break;
                    case "sessions": reply = OpSessions(); break;
                    default: throw new OpException("DESK_OFFLINE", "unknown operation " + Clip(op, 40));
                }
                reply["ok"] = true;
            }
            catch (OpException ex)
            {
                reply = Failure(ex.Code, ex.Message, ex.Detail);
            }
            catch (ElementNotAvailableException)
            {
                reply = Failure("TARGET_NOT_FOUND", "the element is gone; take a new snapshot", null);
            }
            catch (Exception ex)
            {
                reply = Failure("DESK_OFFLINE", Clip(ex.GetType().Name + ": " + ex.Message, 300), null);
            }
            finally
            {
                appScope = null;
                scopeNames = null;
            }
            reply["id"] = request["id"];
            return reply;
        }

        /// <summary>
        /// A refusal. A version 2 request gets only `code` and `message`, as
        /// before contract v3; a v3 request also gets `detail`, and every
        /// TARGET_NOT_FOUND carries at least `matches`.
        /// </summary>
        private static Dictionary<string, object> Failure(string code, string message, Dictionary<string, object> detail)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["ok"] = false;
            reply["code"] = code;
            reply["message"] = message;
            if (v3)
            {
                if (detail == null && code == "TARGET_NOT_FOUND")
                {
                    detail = new Dictionary<string, object>();
                    detail["matches"] = 0;
                }
                if (detail != null)
                {
                    reply["detail"] = detail;
                }
            }
            return reply;
        }

        // ------------------------------------------------------------------
        // Request fields

        private static string GetString(Dictionary<string, object> map, string key)
        {
            object value;
            if (map.TryGetValue(key, out value) && value is string)
            {
                return (string)value;
            }
            return null;
        }

        private static int GetInt(Dictionary<string, object> map, string key, int fallback)
        {
            object value;
            if (!map.TryGetValue(key, out value) || value == null || value is string || value is bool)
            {
                return fallback;
            }
            try
            {
                double number = Convert.ToDouble(value, System.Globalization.CultureInfo.InvariantCulture);
                if (double.IsNaN(number) || double.IsInfinity(number))
                {
                    return fallback;
                }
                return (int)Math.Round(Math.Max(int.MinValue, Math.Min(int.MaxValue, number)));
            }
            catch (Exception)
            {
                return fallback;
            }
        }

        private static Dictionary<string, object> GetMap(Dictionary<string, object> map, string key)
        {
            object value;
            if (map.TryGetValue(key, out value))
            {
                return value as Dictionary<string, object>;
            }
            return null;
        }

        private static IList GetList(Dictionary<string, object> map, string key)
        {
            object value;
            if (map.TryGetValue(key, out value))
            {
                return value as IList;
            }
            return null;
        }

        private static string Clip(string text, int limit)
        {
            string value = Regex.Replace(text ?? "", @"\s+", " ").Trim();
            return value.Length <= limit ? value : value.Substring(0, limit - 1) + "…";
        }

        // ------------------------------------------------------------------
        // Windows

        private static void SetDpiAwareness()
        {
            try
            {
                // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 (Windows 10 1703+).
                if (Native.SetProcessDpiAwarenessContext(new IntPtr(-4)))
                {
                    return;
                }
            }
            catch (EntryPointNotFoundException)
            {
                // Older Windows: fall back to system DPI awareness.
            }
            Native.SetProcessDPIAware();
        }

        private static string WindowTitle(IntPtr hWnd)
        {
            int length = Native.GetWindowTextLengthW(hWnd);
            if (length <= 0)
            {
                return "";
            }
            StringBuilder text = new StringBuilder(length + 1);
            Native.GetWindowTextW(hWnd, text, text.Capacity);
            return text.ToString();
        }

        private static bool IsCloaked(IntPtr hWnd)
        {
            try
            {
                int cloaked;
                return Native.DwmGetWindowAttribute(hWnd, Native.DWMWA_CLOAKED, out cloaked, sizeof(int)) == 0 && cloaked != 0;
            }
            catch (DllNotFoundException)
            {
                return false;
            }
        }

        /// <summary>Visible, uncloaked top-level windows, front to back.</summary>
        private static List<WindowInfo> TopLevelWindows()
        {
            List<WindowInfo> windows = new List<WindowInfo>();
            Dictionary<uint, string> apps = new Dictionary<uint, string>();
            Native.EnumWindows(delegate (IntPtr hWnd, IntPtr unused)
            {
                if (!Native.IsWindowVisible(hWnd) || IsCloaked(hWnd))
                {
                    return true;
                }
                Native.RECT rect;
                if (!Native.GetWindowRect(hWnd, out rect))
                {
                    return true;
                }
                bool minimized = Native.IsIconic(hWnd);
                if (!minimized && (rect.Right <= rect.Left || rect.Bottom <= rect.Top))
                {
                    return true;
                }
                uint pid;
                Native.GetWindowThreadProcessId(hWnd, out pid);
                if (pid == ownPid)
                {
                    return true; // the indicator and the tray window are not the person's apps
                }
                string app;
                if (!apps.TryGetValue(pid, out app))
                {
                    try
                    {
                        app = Process.GetProcessById((int)pid).ProcessName;
                    }
                    catch (Exception)
                    {
                        app = "";
                    }
                    apps[pid] = app;
                }
                WindowInfo info = new WindowInfo();
                info.Handle = hWnd;
                info.App = app;
                info.Title = WindowTitle(hWnd);
                info.Bounds = Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom);
                info.Minimized = minimized;
                info.Tool = (Native.ExStyle(hWnd) & Native.WS_EX_TOOLWINDOW) != 0;
                info.Pid = pid;
                windows.Add(info);
                return true;
            }, IntPtr.Zero);
            return windows;
        }

        private static string AppName(string app)
        {
            string name = (app ?? "").Trim();
            if (name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
            {
                name = name.Substring(0, name.Length - 4);
            }
            return name;
        }

        /// <summary>The front-most window of a process, whose title contains `title` when one is given.</summary>
        private static WindowInfo FindWindow(string app, string title)
        {
            string wanted = AppName(app);
            if (wanted.Length == 0)
            {
                throw new OpException("TARGET_NOT_FOUND", "no app was given");
            }
            foreach (WindowInfo window in TopLevelWindows())
            {
                if (window.Title.Length == 0 || window.Tool)
                {
                    continue;
                }
                if (!string.Equals(window.App, wanted, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (title != null && window.Title.IndexOf(title, StringComparison.OrdinalIgnoreCase) < 0)
                {
                    continue;
                }
                return window;
            }
            throw new OpException("TARGET_NOT_FOUND",
                "no window of " + Clip(wanted, 40) + (title != null ? " titled " + Clip(title, 60) : "") + " is open");
        }

        /// <summary>Bring a window to the front. Windows only allows this to the process that sent the last input.</summary>
        private static bool BringToFront(IntPtr hWnd)
        {
            if (Native.IsIconic(hWnd))
            {
                Native.ShowWindow(hWnd, Native.SW_RESTORE);
            }
            if (Native.GetForegroundWindow() == hWnd)
            {
                return true;
            }
            // A zero mouse move makes this process the last input source.
            Native.INPUT[] nudge = new Native.INPUT[1];
            nudge[0].type = Native.INPUT_MOUSE;
            nudge[0].u.mi.dwFlags = Native.MOUSEEVENTF_MOVE;
            Native.SendInput(1, nudge, Marshal.SizeOf(typeof(Native.INPUT)));
            Native.SetForegroundWindow(hWnd);
            if (Native.GetForegroundWindow() != hWnd)
            {
                uint unusedPid;
                uint foregroundThread = Native.GetWindowThreadProcessId(Native.GetForegroundWindow(), out unusedPid);
                uint thisThread = Native.GetCurrentThreadId();
                bool attached = foregroundThread != 0 && foregroundThread != thisThread
                    && Native.AttachThreadInput(thisThread, foregroundThread, true);
                try
                {
                    Native.BringWindowToTop(hWnd);
                    Native.SetForegroundWindow(hWnd);
                }
                finally
                {
                    if (attached)
                    {
                        Native.AttachThreadInput(thisThread, foregroundThread, false);
                    }
                }
            }
            Thread.Sleep(50);
            return Native.GetForegroundWindow() == hWnd;
        }

        private static string RoleOf(ControlType type)
        {
            if (type == null)
            {
                return "";
            }
            string name = type.ProgrammaticName ?? "";
            int dot = name.LastIndexOf('.');
            if (dot >= 0)
            {
                name = name.Substring(dot + 1);
            }
            return Regex.Replace(name, "(?<=[a-z])(?=[A-Z])", " ").ToLowerInvariant();
        }

        private static Rectangle ToRectangle(System.Windows.Rect rect)
        {
            if (rect.IsEmpty
                || double.IsNaN(rect.Left) || double.IsNaN(rect.Top)
                || double.IsNaN(rect.Width) || double.IsNaN(rect.Height)
                || double.IsInfinity(rect.Left) || double.IsInfinity(rect.Top)
                || double.IsInfinity(rect.Width) || double.IsInfinity(rect.Height))
            {
                return Rectangle.Empty;
            }
            return Rectangle.FromLTRB(
                (int)Math.Round(rect.Left), (int)Math.Round(rect.Top),
                (int)Math.Round(rect.Right), (int)Math.Round(rect.Bottom));
        }

        private static bool CachedBool(AutomationElement element, AutomationProperty property)
        {
            object value = element.GetCachedPropertyValue(property, true);
            return value is bool && (bool)value;
        }

        private static string CachedString(AutomationElement element, AutomationProperty property)
        {
            return element.GetCachedPropertyValue(property, true) as string ?? "";
        }

        private static Rectangle CachedBounds(AutomationElement element)
        {
            object value = element.GetCachedPropertyValue(AutomationElement.BoundingRectangleProperty, true);
            return value is System.Windows.Rect ? ToRectangle((System.Windows.Rect)value) : Rectangle.Empty;
        }

        private static void RequireUia(string what)
        {
            if (uiaError != null)
            {
                throw new OpException("DESK_OFFLINE", what + " needs UI Automation: " + uiaError);
            }
        }

        // ------------------------------------------------------------------
        // screenshot

        private static Dictionary<string, object> OpScreenshot()
        {
            Rectangle screen = SystemInformation.VirtualScreen;
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["width"] = screen.Width;
            reply["height"] = screen.Height;
            using (Bitmap image = new Bitmap(screen.Width, screen.Height, PixelFormat.Format24bppRgb))
            {
                using (Graphics graphics = Graphics.FromImage(image))
                {
                    if (appScope != null)
                    {
                        // With an app scope (BOFF-18783 / DR10) the desktop
                        // framebuffer is never read: the screenshot is
                        // composed strictly from per-window captures
                        // (PrintWindow PW_RENDERFULLCONTENT) of approved
                        // windows onto a black canvas, so unapproved pixels
                        // behind transparent non-layered windows or from
                        // transient windows flashing during capture cannot
                        // enter the image.
                        int masked = ComposeScopedScreenshot(graphics, screen);
                        reply["scoped"] = true;
                        reply["provenance"] = "window-composition";
                        if (uiaError == null)
                        {
                            reply["masked"] = masked;
                        }
                        else
                        {
                            reply["unmasked"] = uiaError;
                        }
                    }
                    else
                    {
                        try
                        {
                            graphics.CopyFromScreen(screen.Left, screen.Top, 0, 0, screen.Size, CopyPixelOperation.SourceCopy);
                        }
                        catch (Win32Exception ex)
                        {
                            throw new OpException("DESK_OFFLINE",
                                "the screen cannot be captured (it is locked, or the secure desktop is showing): " + Clip(ex.Message, 100));
                        }
                        if (uiaError == null)
                        {
                            List<Rectangle> secrets;
                            try
                            {
                                secrets = SecretRectangles();
                            }
                            catch (Exception ex)
                            {
                                // Never return an unmasked frame silently.
                                throw new OpException("DESK_OFFLINE", "secret fields could not be located: " + Clip(ex.Message, 120));
                            }
                            reply["masked"] = MaskRectangles(graphics, screen, secrets);
                        }
                        else
                        {
                            reply["unmasked"] = uiaError;
                        }
                    }
                }
                using (MemoryStream png = new MemoryStream())
                {
                    image.Save(png, ImageFormat.Png);
                    reply["png"] = Convert.ToBase64String(png.ToArray());
                }
            }
            return reply;
        }

        private static int MaskRectangles(Graphics graphics, Rectangle screen, List<Rectangle> secrets)
        {
            int masked = 0;
            foreach (Rectangle secret in secrets)
            {
                Rectangle local = new Rectangle(secret.X - screen.Left, secret.Y - screen.Top, secret.Width, secret.Height);
                local.Intersect(new Rectangle(0, 0, screen.Width, screen.Height));
                if (local.Width > 0 && local.Height > 0)
                {
                    graphics.FillRectangle(Brushes.Black, local);
                    masked++;
                }
            }
            return masked;
        }

        private enum CaptureOutcome
        {
            Captured,
            Skipped,
            Retry,
            Unstable
        }

        private class CapturedWindow
        {
            public IntPtr Handle;
            public uint Pid;
            public Rectangle Bounds;
        }

        /// <summary>
        /// Verify that the already-opened process handle belongs to an
        /// approved app, reading the image name directly from the handle
        /// rather than any PID-keyed cache (BOFF-18783 / DR10).
        /// </summary>
        private static bool ProcessHandleInScope(IntPtr process)
        {
            if (appScope == null)
            {
                return true;
            }
            if (process == IntPtr.Zero)
            {
                return false;
            }
            StringBuilder path = new StringBuilder(1024);
            int length = path.Capacity;
            if (!Native.QueryFullProcessImageNameW(process, 0, path, ref length) || length <= 0)
            {
                return false;
            }
            string exe = Path.GetFileName(path.ToString(0, length)).Trim().ToLowerInvariant();
            if (exe.Length == 0)
            {
                return false;
            }
            string bare = exe.EndsWith(".exe", StringComparison.Ordinal) ? exe.Substring(0, exe.Length - 4) : exe;
            return appScope.Contains(exe) || (bare.Length > 0 && appScope.Contains(bare));
        }

        private static void BlackOutLocalRects(Bitmap bmp, Rectangle winBounds, List<Rectangle> screenRects)
        {
            if (screenRects.Count == 0)
            {
                return;
            }
            using (Graphics wg = Graphics.FromImage(bmp))
            {
                Rectangle localBounds = new Rectangle(0, 0, winBounds.Width, winBounds.Height);
                foreach (Rectangle rect in screenRects)
                {
                    Rectangle local = new Rectangle(
                        rect.X - winBounds.Left, rect.Y - winBounds.Top,
                        rect.Width, rect.Height);
                    local.Intersect(localBounds);
                    if (local.Width > 0 && local.Height > 0)
                    {
                        wg.FillRectangle(Brushes.Black, local);
                    }
                }
            }
        }

        private static bool RenderWindowToBitmap(IntPtr hWnd, Bitmap bmp)
        {
            using (Graphics wg = Graphics.FromImage(bmp))
            {
                wg.Clear(Color.Black);
                IntPtr hdc = wg.GetHdc();
                try
                {
                    return Native.PrintWindow(hWnd, hdc, Native.PW_RENDERFULLCONTENT);
                }
                finally
                {
                    wg.ReleaseHdc(hdc);
                }
            }
        }

        /// <summary>
        /// Capture one approved top-level window into an isolated black-backed
        /// bitmap via PrintWindow(PW_RENDERFULLCONTENT) while pinning its
        /// process handle so PID/HWND recycling cannot substitute another app
        /// (BOFF-18783 / DR10). Takes a confirming second capture bracketing a
        /// foreign-child check and verifies pixel-exact RGB stability across
        /// both frames so a transient foreign child window flashing during
        /// PrintWindow cannot escape undetected. Never falls back to CopyFromScreen.
        /// </summary>
        private static CaptureOutcome CaptureApprovedWindow(
            Layer layer, Rectangle screen,
            out Rectangle capturedBounds, out Rectangle capturedFrame,
            out Bitmap bitmap, out int maskedSecrets)
        {
            capturedBounds = Rectangle.Empty;
            capturedFrame = Rectangle.Empty;
            bitmap = null;
            maskedSecrets = 0;

            IntPtr proc = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, layer.Pid);
            if (proc == IntPtr.Zero)
            {
                if (!Native.IsWindow(layer.Handle) || !Native.IsWindowVisible(layer.Handle)
                    || Native.IsIconic(layer.Handle) || IsCloaked(layer.Handle))
                {
                    return CaptureOutcome.Skipped;
                }
                throw new OpException("DESK_OFFLINE",
                    "approved window process could not be verified for pixel provenance");
            }
            try
            {
                if (!Native.IsWindow(layer.Handle) || !Native.IsWindowVisible(layer.Handle)
                    || Native.IsIconic(layer.Handle) || IsCloaked(layer.Handle))
                {
                    return CaptureOutcome.Skipped;
                }
                // Verify the executable directly on the pinned process handle
                // (never trusting any PID-keyed cache across retries).
                if (!ProcessHandleInScope(proc))
                {
                    return CaptureOutcome.Retry;
                }
                uint pidBefore;
                Native.GetWindowThreadProcessId(layer.Handle, out pidBefore);
                if (pidBefore != layer.Pid)
                {
                    return Native.IsWindow(layer.Handle) ? CaptureOutcome.Retry : CaptureOutcome.Skipped;
                }
                Native.RECT rectBefore;
                if (!Native.GetWindowRect(layer.Handle, out rectBefore)
                    || rectBefore.Right <= rectBefore.Left || rectBefore.Bottom <= rectBefore.Top)
                {
                    return CaptureOutcome.Skipped;
                }
                Rectangle winBefore = Rectangle.FromLTRB(rectBefore.Left, rectBefore.Top, rectBefore.Right, rectBefore.Bottom);
                Rectangle frameBefore = FrameOfHandle(layer.Handle, winBefore);
                Rectangle visibleClip = Rectangle.Intersect(Rectangle.Intersect(frameBefore, winBefore), screen);
                if (visibleClip.Width <= 0 || visibleClip.Height <= 0)
                {
                    return CaptureOutcome.Skipped;
                }
                if (winBefore.Width > 16384 || winBefore.Height > 16384)
                {
                    throw new OpException("DESK_OFFLINE",
                        "approved window is too large to capture with pixel provenance");
                }

                // Monitor child-window creation, visibility, location,
                // destruction and reparenting continuously across the
                // PrintWindow(PW_RENDERFULLCONTENT) DWM surface capture so a
                // transient or moving foreign child window cannot escape
                // redaction, without penalizing ordinary animations in the
                // approved window itself.
                StewardControls.StartChildWatch(layer.Handle, layer.Pid);
                bool childWatchStopped = false;
                try
                {
                    bool unmaskableBefore;
                    string foreignStateBefore;
                    List<Rectangle> foreignBefore = ForeignChildrenOf(
                        layer.Handle, layer.Pid, out foreignStateBefore, out unmaskableBefore);
                    if (unmaskableBefore)
                    {
                        capturedBounds = winBefore;
                        capturedFrame = frameBefore;
                        return CaptureOutcome.Unstable;
                    }

                    bool secChangedBefore;
                    bool unmaskableSecretBefore;
                    List<Rectangle> secretsBefore = SecretRectanglesForWindow(
                        layer.Handle, winBefore, out secChangedBefore, out unmaskableSecretBefore);
                    if (secChangedBefore)
                    {
                        return CaptureOutcome.Retry;
                    }
                    string secretsKeyBefore = ChildrenKey(secretsBefore);

                    Bitmap bmp = new Bitmap(winBefore.Width, winBefore.Height, PixelFormat.Format32bppRgb);
                    bool kept = false;
                    try
                    {
                        if (!RenderWindowToBitmap(layer.Handle, bmp))
                        {
                            if (!Native.IsWindow(layer.Handle) || !Native.IsWindowVisible(layer.Handle)
                                || Native.IsIconic(layer.Handle) || IsCloaked(layer.Handle))
                            {
                                return CaptureOutcome.Skipped;
                            }
                            throw new OpException("DESK_OFFLINE",
                                "approved window could not be captured (PrintWindow failed)");
                        }

                        // Re-verify process ownership, bounds, foreign children
                        // and secret-field bounds while the process handle is
                        // still held open.
                        uint pidAfter;
                        Native.GetWindowThreadProcessId(layer.Handle, out pidAfter);
                        if (pidAfter != layer.Pid)
                        {
                            return Native.IsWindow(layer.Handle) ? CaptureOutcome.Retry : CaptureOutcome.Skipped;
                        }
                        Native.RECT rectAfter;
                        if (!Native.GetWindowRect(layer.Handle, out rectAfter))
                        {
                            return CaptureOutcome.Skipped;
                        }
                        Rectangle winAfter = Rectangle.FromLTRB(rectAfter.Left, rectAfter.Top, rectAfter.Right, rectAfter.Bottom);
                        if (winAfter != winBefore)
                        {
                            return CaptureOutcome.Retry;
                        }
                        bool unmaskableAfter;
                        string foreignStateAfter;
                        ForeignChildrenOf(layer.Handle, layer.Pid, out foreignStateAfter, out unmaskableAfter);
                        if (unmaskableAfter || foreignStateAfter != foreignStateBefore)
                        {
                            return CaptureOutcome.Retry;
                        }
                        bool secChangedAfter;
                        bool unmaskableSecretAfter;
                        List<Rectangle> secretsAfter = SecretRectanglesForWindow(
                            layer.Handle, winBefore, out secChangedAfter, out unmaskableSecretAfter);
                        if (secChangedAfter || unmaskableSecretAfter != unmaskableSecretBefore
                            || ChildrenKey(secretsAfter) != secretsKeyBefore)
                        {
                            return CaptureOutcome.Retry;
                        }

                        // Drain any WinEvent notifications queued during the
                        // render; any foreign child lifecycle, move, or
                        // reparent event forces a retry.
                        childWatchStopped = true;
                        if (StewardControls.StopChildWatch())
                        {
                            return CaptureOutcome.Retry;
                        }

                        if (unmaskableSecretBefore)
                        {
                            // Fail closed (M3 / BOFF-19434): UIA identified a visible password or
                            // secret-named field with empty or unusable bounds, so black out the
                            // entire affected window rather than dropping the field from the mask.
                            using (Graphics wg = Graphics.FromImage(bmp))
                            {
                                wg.Clear(Color.Black);
                            }
                        }
                        else
                        {
                            BlackOutLocalRects(bmp, winBefore, foreignBefore);
                            BlackOutLocalRects(bmp, winBefore, secretsBefore);
                        }

                        capturedBounds = winBefore;
                        capturedFrame = frameBefore;
                        bitmap = bmp;
                        maskedSecrets = unmaskableSecretBefore ? Math.Max(1, secretsBefore.Count) : secretsBefore.Count;
                        kept = true;
                        return CaptureOutcome.Captured;
                    }
                    finally
                    {
                        if (!kept)
                        {
                            bmp.Dispose();
                        }
                    }
                }
                finally
                {
                    if (!childWatchStopped)
                    {
                        StewardControls.StopChildWatch();
                    }
                }
            }
            finally
            {
                Native.CloseHandle(proc);
            }
        }

        /// <summary>
        /// Compute which layers in `layers` (front to back) have at least one
        /// uncovered pixel inside `screen`, so fully occluded approved windows
        /// are never passed to PrintWindow. Shaped approved windows (those with
        /// a custom `GetWindowRgn`) only occlude their actual painted region so
        /// approved windows visible through their cutouts are still captured.
        /// </summary>
        private static bool[] VisibleLayers(List<Layer> layers, Rectangle screen, Graphics graphics)
        {
            bool[] hasPixels = new bool[layers.Count];
            using (Region covered = new Region())
            {
                covered.MakeEmpty();
                for (int i = 0; i < layers.Count; i++)
                {
                    Rectangle box = Rectangle.Intersect(layers[i].Box, screen);
                    if (box.Width > 0 && box.Height > 0)
                    {
                        if (layers[i].InScope)
                        {
                            using (Region uncovered = new Region(box))
                            {
                                uncovered.Exclude(covered);
                                hasPixels[i] = !uncovered.IsEmpty(graphics);
                            }
                            if (layers[i].Shaped)
                            {
                                Region shape = WindowShapeRegion(layers[i].Handle, layers[i].Bounds);
                                if (shape != null)
                                {
                                    using (shape)
                                    {
                                        shape.Intersect(box);
                                        covered.Union(shape);
                                    }
                                }
                            }
                            else
                            {
                                covered.Union(box);
                            }
                        }
                        else
                        {
                            covered.Union(box);
                        }
                    }
                }
            }
            return hasPixels;
        }

        /// <summary>
        /// Return a managed Region describing `handle`'s window shape in screen
        /// coordinates when it has a custom window region (`GetWindowRgn`), or
        /// null for ordinary rectangular windows.
        /// </summary>
        private static Region WindowShapeRegion(IntPtr handle, Rectangle winBounds)
        {
            IntPtr hrgn = Native.CreateRectRgn(0, 0, 0, 0);
            if (hrgn == IntPtr.Zero)
            {
                return null;
            }
            try
            {
                int rgnType = Native.GetWindowRgn(handle, hrgn);
                if (rgnType == 0) // ERROR: no custom window region
                {
                    return null;
                }
                Region managed = Region.FromHrgn(hrgn);
                managed.Translate(winBounds.Left, winBounds.Top);
                return managed;
            }
            finally
            {
                Native.DeleteObject(hrgn);
            }
        }

        /// <summary>
        /// Compose a scoped screenshot strictly from approved windows drawn
        /// back-to-front onto a black canvas via `PrintWindow(PW_RENDERFULLCONTENT)`
        /// (with DWM composition required), painting unapproved windows' frames
        /// black without ever reading the desktop framebuffer (BOFF-18783 / DR10).
        /// Approved applications are already trusted by the user's allow list
        /// for their own window content (spec 13 section 3.1); per-window
        /// composition ensures unapproved windows, pixels behind transparent
        /// non-layered DWM glass windows, and transient unapproved windows
        /// flashing over the desktop never enter the image.
        /// </summary>
        private static int ComposeScopedScreenshot(Graphics graphics, Rectangle screen)
        {
            if (uiaError != null)
            {
                throw new OpException("DESK_OFFLINE",
                    "scoped screenshots require UI Automation to mask sensitive fields: " + uiaError);
            }
            bool dwmEnabled = false;
            if (Native.DwmIsCompositionEnabled(out dwmEnabled) != 0 || !dwmEnabled)
            {
                throw new OpException("DESK_OFFLINE",
                    "scoped screenshots require DWM composition for per-window capture");
            }
            for (int attempt = 0; ; attempt++)
            {
                if (scopeNames != null)
                {
                    // Drop any cached PID->name mapping before each attempt so
                    // recycled PIDs are always re-checked from scratch.
                    scopeNames.Clear();
                }
                graphics.Clear(Color.Black);
                graphics.CompositingMode = CompositingMode.SourceCopy;
                List<Layer> layers = Layers();
                bool[] visible = VisibleLayers(layers, screen, graphics);
                List<CapturedWindow> rendered = new List<CapturedWindow>();
                HashSet<IntPtr> skippedOccluded = new HashSet<IntPtr>();
                int totalMaskedSecrets = 0;
                bool needRetry = false;

                for (int i = layers.Count - 1; i >= 0; i--)
                {
                    Layer layer = layers[i];
                    if (!layer.InScope)
                    {
                        Rectangle cover = Rectangle.Intersect(layer.Box, screen);
                        if (cover.Width > 0 && cover.Height > 0)
                        {
                            graphics.FillRectangle(
                                Brushes.Black,
                                cover.Left - screen.Left,
                                cover.Top - screen.Top,
                                cover.Width,
                                cover.Height);
                        }
                        continue;
                    }
                    if (!visible[i])
                    {
                        skippedOccluded.Add(layer.Handle);
                        continue;
                    }

                    Rectangle bounds;
                    Rectangle frame;
                    Bitmap bmp;
                    int windowSecrets;
                    CaptureOutcome outcome = CaptureApprovedWindow(layer, screen, out bounds, out frame, out bmp, out windowSecrets);
                    if (outcome == CaptureOutcome.Retry)
                    {
                        needRetry = true;
                        break;
                    }
                    if (outcome == CaptureOutcome.Unstable)
                    {
                        if (attempt < 2)
                        {
                            needRetry = true;
                            break;
                        }
                        // On the final attempt, isolate a continuously animating
                        // or unmaskable approved window by painting its region
                        // black so other approved windows still render without
                        // exposing unverified pixels.
                        Rectangle unstableClip = Rectangle.Intersect(Rectangle.Intersect(frame, bounds), screen);
                        if (unstableClip.Width > 0 && unstableClip.Height > 0)
                        {
                            graphics.FillRectangle(
                                Brushes.Black,
                                unstableClip.Left - screen.Left,
                                unstableClip.Top - screen.Top,
                                unstableClip.Width,
                                unstableClip.Height);
                            CapturedWindow cw = new CapturedWindow();
                            cw.Handle = layer.Handle;
                            cw.Pid = layer.Pid;
                            cw.Bounds = bounds;
                            rendered.Add(cw);
                        }
                        continue;
                    }
                    if (outcome == CaptureOutcome.Skipped)
                    {
                        continue;
                    }
                    using (bmp)
                    {
                        Rectangle clip = Rectangle.Intersect(Rectangle.Intersect(frame, bounds), screen);
                        if (clip.Width > 0 && clip.Height > 0)
                        {
                            Rectangle src = new Rectangle(
                                clip.Left - bounds.Left, clip.Top - bounds.Top,
                                clip.Width, clip.Height);
                            Rectangle dst = new Rectangle(
                                clip.Left - screen.Left, clip.Top - screen.Top,
                                clip.Width, clip.Height);
                            Region shape = layer.Shaped ? WindowShapeRegion(layer.Handle, bounds) : null;
                            if (shape != null)
                            {
                                using (shape)
                                {
                                    GraphicsState saved = graphics.Save();
                                    try
                                    {
                                        shape.Translate(-screen.Left, -screen.Top);
                                        graphics.SetClip(shape, CombineMode.Intersect);
                                        graphics.DrawImage(bmp, dst, src, GraphicsUnit.Pixel);
                                    }
                                    finally
                                    {
                                        graphics.Restore(saved);
                                    }
                                }
                            }
                            else
                            {
                                graphics.DrawImage(bmp, dst, src, GraphicsUnit.Pixel);
                            }
                            CapturedWindow cw = new CapturedWindow();
                            cw.Handle = layer.Handle;
                            cw.Pid = layer.Pid;
                            cw.Bounds = bounds;
                            rendered.Add(cw);
                            totalMaskedSecrets += windowSecrets;
                        }
                    }
                }

                if (needRetry)
                {
                    if (attempt >= 2)
                    {
                        throw new OpException("DESK_OFFLINE",
                            "approved windows kept changing while the screenshot was composed; try again");
                    }
                    Thread.Sleep(100);
                    continue;
                }

                // Re-check Z-order and occlusion after capture: verify the
                // rendered approved windows kept the exact same front-to-back
                // Z-order they were painted in (retrying on any Z-order swap
                // or disappeared window), then paint black any unapproved
                // window covering a rendered approved window while preserving
                // pixels of higher approved windows.
                if (rendered.Count > 0 || skippedOccluded.Count > 0)
                {
                    if (scopeNames != null)
                    {
                        scopeNames.Clear();
                    }
                    List<Layer> layersAfter = Layers();
                    if (skippedOccluded.Count > 0)
                    {
                        bool[] visibleAfter = VisibleLayers(layersAfter, screen, graphics);
                        bool exposedSkipped = false;
                        for (int i = 0; i < layersAfter.Count; i++)
                        {
                            if (layersAfter[i].InScope && visibleAfter[i] && skippedOccluded.Contains(layersAfter[i].Handle))
                            {
                                exposedSkipped = true;
                                break;
                            }
                        }
                        if (exposedSkipped)
                        {
                            if (attempt >= 2)
                            {
                                throw new OpException("DESK_OFFLINE",
                                    "occluded approved windows kept shifting while the screenshot was composed; try again");
                            }
                            Thread.Sleep(100);
                            continue;
                        }
                    }
                    HashSet<IntPtr> renderedHandles = new HashSet<IntPtr>();
                    foreach (CapturedWindow cw in rendered)
                    {
                        renderedHandles.Add(cw.Handle);
                    }
                    // `rendered` was accumulated back-to-front; reverse for front-to-back order.
                    List<IntPtr> initialOrder = new List<IntPtr>(rendered.Count);
                    for (int i = rendered.Count - 1; i >= 0; i--)
                    {
                        initialOrder.Add(rendered[i].Handle);
                    }
                    List<IntPtr> finalOrder = new List<IntPtr>(rendered.Count);
                    int lowestRendered = -1;
                    for (int i = 0; i < layersAfter.Count; i++)
                    {
                        if (renderedHandles.Contains(layersAfter[i].Handle))
                        {
                            finalOrder.Add(layersAfter[i].Handle);
                            lowestRendered = i;
                        }
                    }
                    bool orderChanged = finalOrder.Count != initialOrder.Count;
                    if (!orderChanged)
                    {
                        for (int i = 0; i < initialOrder.Count; i++)
                        {
                            if (finalOrder[i] != initialOrder[i])
                            {
                                orderChanged = true;
                                break;
                            }
                        }
                    }
                    if (orderChanged)
                    {
                        if (attempt >= 2)
                        {
                            throw new OpException("DESK_OFFLINE",
                                "approved window order changed while the screenshot was composed; try again");
                        }
                        Thread.Sleep(100);
                        continue;
                    }
                    bool newlyCoveredApproved = false;
                    using (Region aboveApproved = new Region())
                    {
                        aboveApproved.MakeEmpty();
                        for (int i = 0; i < lowestRendered; i++)
                        {
                            Layer layerAfter = layersAfter[i];
                            Rectangle box = Rectangle.Intersect(layerAfter.Box, screen);
                            if (box.Width <= 0 || box.Height <= 0)
                            {
                                continue;
                            }
                            if (layerAfter.InScope)
                            {
                                if (renderedHandles.Contains(layerAfter.Handle))
                                {
                                    if (layerAfter.Shaped)
                                    {
                                        Region paintedShape = WindowShapeRegion(layerAfter.Handle, layerAfter.Bounds);
                                        if (paintedShape != null)
                                        {
                                            using (paintedShape)
                                            {
                                                paintedShape.Intersect(box);
                                                aboveApproved.Union(paintedShape);
                                            }
                                        }
                                    }
                                    else
                                    {
                                        aboveApproved.Union(box);
                                    }
                                }
                                else
                                {
                                    // A newly visible approved window opened
                                    // above a rendered window during capture.
                                    // Retry on early attempts; on the final
                                    // attempt mask its uncovered rectangle so
                                    // pixels from underneath are never leaked.
                                    if (attempt < 2)
                                    {
                                        newlyCoveredApproved = true;
                                        break;
                                    }
                                    using (Region cover = new Region(box))
                                    {
                                        cover.Exclude(aboveApproved);
                                        cover.Translate(-screen.Left, -screen.Top);
                                        graphics.FillRegion(Brushes.Black, cover);
                                    }
                                }
                            }
                            else
                            {
                                using (Region cover = new Region(box))
                                {
                                    cover.Exclude(aboveApproved);
                                    cover.Translate(-screen.Left, -screen.Top);
                                    graphics.FillRegion(Brushes.Black, cover);
                                }
                            }
                        }
                    }
                    if (newlyCoveredApproved)
                    {
                        Thread.Sleep(100);
                        continue;
                    }
                }

                // Re-check that the desktop did not lock or switch to the
                // secure desktop while composing, and that every rendered
                // window kept its ownership and bounds.
                RequireUserDesktop();

                bool windowChanged = false;
                foreach (CapturedWindow cw in rendered)
                {
                    uint pidNow;
                    Native.RECT rectNow;
                    if (!Native.IsWindow(cw.Handle)
                        || !Native.IsWindowVisible(cw.Handle)
                        || Native.IsIconic(cw.Handle)
                        || IsCloaked(cw.Handle)
                        || Native.GetWindowThreadProcessId(cw.Handle, out pidNow) == 0
                        || pidNow != cw.Pid
                        || !Native.GetWindowRect(cw.Handle, out rectNow)
                        || Rectangle.FromLTRB(rectNow.Left, rectNow.Top, rectNow.Right, rectNow.Bottom) != cw.Bounds)
                    {
                        windowChanged = true;
                        break;
                    }
                    IntPtr checkProc = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pidNow);
                    bool stillApproved = false;
                    if (checkProc != IntPtr.Zero)
                    {
                        try
                        {
                            stillApproved = ProcessHandleInScope(checkProc);
                        }
                        finally
                        {
                            Native.CloseHandle(checkProc);
                        }
                    }
                    if (!stillApproved)
                    {
                        windowChanged = true;
                        break;
                    }
                }

                if (windowChanged)
                {
                    if (attempt >= 2)
                    {
                        throw new OpException("DESK_OFFLINE",
                            "approved windows kept changing while composing the screenshot; try again");
                    }
                    Thread.Sleep(100);
                    continue;
                }

                return totalMaskedSecrets;
            }
        }

        /// <summary>
        /// Password fields, and edit fields whose name says they hold a secret,
        /// inside one approved top-level window. Called around each window's
        /// PrintWindow capture so redaction bounds are validated per window and
        /// applied directly to its bitmap before composition. Reports
        /// `windowChanged = true` if the window disappeared before its controls
        /// could be inspected, and `unmaskableSecret = true` if a recognized
        /// visible secret field reports empty or unusable bounds so the caller
        /// fails closed by blacking out the entire affected window (M3).
        /// </summary>
        private static List<Rectangle> SecretRectanglesForWindow(
            IntPtr handle, Rectangle winBounds, out bool windowChanged, out bool unmaskableSecret)
        {
            windowChanged = false;
            unmaskableSecret = false;
            List<Rectangle> rects = new List<Rectangle>();
            CacheRequest cache = new CacheRequest();
            cache.Add(AutomationElement.NameProperty);
            cache.Add(AutomationElement.ControlTypeProperty);
            cache.Add(AutomationElement.IsPasswordProperty);
            cache.Add(AutomationElement.BoundingRectangleProperty);
            Condition candidates = new AndCondition(
                new PropertyCondition(AutomationElement.IsOffscreenProperty, false),
                new OrCondition(
                    new PropertyCondition(AutomationElement.IsPasswordProperty, true),
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit)));

            AutomationElementCollection found;
            try
            {
                AutomationElement root = AutomationElement.FromHandle(handle);
                using (cache.Activate())
                {
                    found = root.FindAll(TreeScope.Subtree, candidates);
                }
            }
            catch (ElementNotAvailableException)
            {
                windowChanged = true;
                return rects;
            }
            catch (Exception ex)
            {
                throw new OpException("DESK_OFFLINE", "secret fields could not be located: " + Clip(ex.Message, 120));
            }
            foreach (AutomationElement element in found)
            {
                bool password = CachedBool(element, AutomationElement.IsPasswordProperty);
                string name = CachedString(element, AutomationElement.NameProperty);
                if (!password && !SecretName.IsMatch(name))
                {
                    continue;
                }
                Rectangle box = CachedBounds(element);
                Rectangle clipped = Rectangle.Intersect(box, winBounds);
                if (box.Width > 0 && box.Height > 0 && clipped.Width > 0 && clipped.Height > 0)
                {
                    rects.Add(box);
                }
                else
                {
                    unmaskableSecret = true;
                    rects.Add(winBounds);
                }
            }
            return rects;
        }

        /// <summary>Password fields, and edit fields whose name says they hold a secret, on screen.</summary>
        private static List<Rectangle> SecretRectangles()
        {
            List<Rectangle> rects = new List<Rectangle>();
            CacheRequest cache = new CacheRequest();
            cache.Add(AutomationElement.NameProperty);
            cache.Add(AutomationElement.ControlTypeProperty);
            cache.Add(AutomationElement.IsPasswordProperty);
            cache.Add(AutomationElement.BoundingRectangleProperty);
            Condition candidates = new AndCondition(
                new PropertyCondition(AutomationElement.IsOffscreenProperty, false),
                new OrCondition(
                    new PropertyCondition(AutomationElement.IsPasswordProperty, true),
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit)));
            // Every window that can be on screen is walked: there is no cap
            // here, because a secret field in a window past a cap would leave
            // the machine unmasked (spec 10 section 5.8). Only the snapshot
            // listing is capped.
            foreach (WindowInfo window in TopLevelWindows())
            {
                if (window.Minimized)
                {
                    continue;
                }
                AutomationElementCollection found;
                try
                {
                    AutomationElement root = AutomationElement.FromHandle(window.Handle);
                    using (cache.Activate())
                    {
                        found = root.FindAll(TreeScope.Subtree, candidates);
                    }
                }
                catch (ElementNotAvailableException)
                {
                    continue; // the window closed meanwhile
                }
                foreach (AutomationElement element in found)
                {
                    bool password = CachedBool(element, AutomationElement.IsPasswordProperty);
                    string name = CachedString(element, AutomationElement.NameProperty);
                    if (!password && !SecretName.IsMatch(name))
                    {
                        continue;
                    }
                    Rectangle box = CachedBounds(element);
                    Rectangle clipped = Rectangle.Intersect(box, window.Bounds);
                    if (box.Width > 0 && box.Height > 0 && clipped.Width > 0 && clipped.Height > 0)
                    {
                        rects.Add(box);
                    }
                    else if (window.Bounds.Width > 0 && window.Bounds.Height > 0)
                    {
                        rects.Add(window.Bounds);
                    }
                }
            }
            return rects;
        }

        // ------------------------------------------------------------------
        // snapshot

        private static Dictionary<string, object> OpSnapshot()
        {
            RequireUia("snapshot");
            Rectangle screen = SystemInformation.VirtualScreen;
            Dictionary<string, RefEntry> nextRefs = new Dictionary<string, RefEntry>();
            List<object> elements = new List<object>();
            List<object> windowList = new List<object>();
            StringBuilder text = new StringBuilder();
            bool truncated = false;
            IntPtr foreground = Native.GetForegroundWindow();

            CacheRequest cache = new CacheRequest();
            cache.Add(AutomationElement.NameProperty);
            cache.Add(AutomationElement.ControlTypeProperty);
            cache.Add(AutomationElement.BoundingRectangleProperty);
            cache.Add(AutomationElement.IsEnabledProperty);
            cache.Add(AutomationElement.HasKeyboardFocusProperty);
            cache.Add(AutomationElement.IsPasswordProperty);
            cache.Add(AutomationElement.IsTogglePatternAvailableProperty);
            cache.Add(AutomationElement.ProcessIdProperty);
            Condition shown = new AndCondition(
                new PropertyCondition(AutomationElement.IsControlElementProperty, true),
                new PropertyCondition(AutomationElement.IsOffscreenProperty, false));

            int walked = 0;
            // With an app scope, other apps' windows and covered elements are left out (BOFF-18648).
            List<Layer> layers = appScope != null ? Layers() : null;
            foreach (WindowInfo window in TopLevelWindows())
            {
                if (appScope != null && !PidInScope(window.Pid))
                {
                    continue;
                }
                if (window.Title.Length > 0 && !window.Tool && windowList.Count < MaxWindows)
                {
                    Dictionary<string, object> entry = new Dictionary<string, object>();
                    entry["app"] = window.App;
                    entry["title"] = Clip(window.Title, MaxName);
                    if (window.Handle == foreground)
                    {
                        entry["focused"] = true;
                    }
                    if (window.Minimized)
                    {
                        entry["minimized"] = true;
                    }
                    windowList.Add(entry);
                }
                if (window.Minimized || truncated)
                {
                    continue;
                }
                if (walked++ >= MaxWalkedWindows)
                {
                    truncated = true;
                    continue;
                }
                AutomationElementCollection found;
                try
                {
                    AutomationElement root = AutomationElement.FromHandle(window.Handle);
                    using (cache.Activate())
                    {
                        found = root.FindAll(TreeScope.Descendants, shown);
                    }
                }
                catch (ElementNotAvailableException)
                {
                    continue;
                }
                catch (TimeoutException)
                {
                    continue; // a hung application; the rest of the screen is still listed
                }
                foreach (AutomationElement element in found)
                {
                    string role = RoleOf(element.GetCachedPropertyValue(AutomationElement.ControlTypeProperty) as ControlType);
                    string name = Clip(CachedString(element, AutomationElement.NameProperty), MaxName);
                    bool interactive = InteractiveTypes.Contains(role);
                    bool readable = ReadableTypes.Contains(role) && name.Length > 0;
                    if (!interactive && !readable)
                    {
                        continue;
                    }
                    Rectangle box = CachedBounds(element);
                    box.Intersect(screen);
                    if (box.Width <= 0 || box.Height <= 0)
                    {
                        continue;
                    }
                    if (layers != null && !ShownInScope(layers, box, ElementPid(element)))
                    {
                        continue;
                    }
                    if (elements.Count >= MaxElements)
                    {
                        truncated = true;
                        break;
                    }
                    string reference = "e" + (elements.Count + 1).ToString(System.Globalization.CultureInfo.InvariantCulture);
                    Dictionary<string, object> item = new Dictionary<string, object>();
                    item["ref"] = reference;
                    item["role"] = role;
                    item["name"] = name;
                    Dictionary<string, object> bounds = new Dictionary<string, object>();
                    bounds["x"] = box.X - screen.Left;
                    bounds["y"] = box.Y - screen.Top;
                    bounds["width"] = box.Width;
                    bounds["height"] = box.Height;
                    item["bounds"] = bounds;
                    item["app"] = window.App;
                    item["window"] = Clip(window.Title, MaxName);
                    if (CachedBool(element, AutomationElement.IsPasswordProperty))
                    {
                        // Password values are never read.
                        item["password"] = true;
                    }
                    else if (ValueTypes.Contains(role))
                    {
                        string value = ReadValue(element);
                        if (value.Length > 0)
                        {
                            item["value"] = SecretName.IsMatch(name) ? "(hidden)" : Clip(value, MaxValue);
                        }
                    }
                    if (CachedBool(element, AutomationElement.IsTogglePatternAvailableProperty))
                    {
                        item["checked"] = ReadToggle(element);
                    }
                    if (!CachedBool(element, AutomationElement.IsEnabledProperty))
                    {
                        item["disabled"] = true;
                    }
                    if (CachedBool(element, AutomationElement.HasKeyboardFocusProperty))
                    {
                        item["focused"] = true;
                    }
                    elements.Add(item);
                    RefEntry refEntry = new RefEntry();
                    refEntry.Element = element;
                    refEntry.Window = window.Handle;
                    nextRefs[reference] = refEntry;
                    if (readable && text.Length < MaxText)
                    {
                        text.Append(name).Append('\n');
                    }
                }
            }
            refs = nextRefs;

            Dictionary<string, object> screenInfo = new Dictionary<string, object>();
            screenInfo["width"] = screen.Width;
            screenInfo["height"] = screen.Height;
            Dictionary<string, object> snapshot = new Dictionary<string, object>();
            snapshot["screen"] = screenInfo;
            snapshot["windows"] = windowList;
            snapshot["elements"] = elements;
            snapshot["truncated"] = truncated;
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["snapshot"] = snapshot;
            string joined = text.ToString().TrimEnd('\n');
            reply["text"] = joined.Length <= MaxText ? joined : joined.Substring(0, MaxText);
            return reply;
        }

        /// <summary>A field's value, "" when it has none or it cannot be read.</summary>
        private static string ReadValue(AutomationElement element)
        {
            try
            {
                object pattern;
                if (element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
                {
                    return ((ValuePattern)pattern).Current.Value ?? "";
                }
                // Rich edit and document controls (Notepad's "Text Editor",
                // WordPad, many editors) expose their text through the Text
                // pattern only. Read just enough for the snapshot's value.
                if (element.TryGetCurrentPattern(TextPattern.Pattern, out pattern))
                {
                    return ((TextPattern)pattern).DocumentRange.GetText(MaxValue + 1) ?? "";
                }
            }
            catch (ElementNotAvailableException)
            {
            }
            catch (InvalidOperationException)
            {
            }
            return "";
        }

        private static bool ReadToggle(AutomationElement element)
        {
            try
            {
                object pattern;
                if (element.TryGetCurrentPattern(TogglePattern.Pattern, out pattern))
                {
                    return ((TogglePattern)pattern).Current.ToggleState == ToggleState.On;
                }
            }
            catch (ElementNotAvailableException)
            {
            }
            catch (InvalidOperationException)
            {
            }
            return false;
        }

        // ------------------------------------------------------------------
        // targets

        private static TargetPoint Resolve(Dictionary<string, object> target)
        {
            return Resolve(target, null);
        }

        private static TargetPoint Resolve(Dictionary<string, object> target, ExpectedWindowBinding? expectedBinding)
        {
            if (target == null)
            {
                throw new OpException("TARGET_NOT_FOUND", "no target was given");
            }
            Rectangle screen = SystemInformation.VirtualScreen;
            string by = GetString(target, "by");
            TargetPoint point = new TargetPoint();
            if (by == "point")
            {
                int x = GetInt(target, "x", -1);
                int y = GetInt(target, "y", -1);
                if (x < 0 || y < 0 || x >= screen.Width || y >= screen.Height)
                {
                    throw new OpException("TARGET_NOT_FOUND", "the point is outside the screen");
                }
                point.X = x + screen.Left;
                point.Y = y + screen.Top;
                RequireScopeAt(point.X, point.Y);
                return point;
            }
            if (by == "window")
            {
                // Checked before the window is looked up or raised (BOFF-18648).
                RequireAppNameInScope(GetString(target, "app"));
                WindowInfo window = FindWindow(GetString(target, "app"), GetString(target, "title"));
                RequireWindowInScope(window.Handle);
                if (expectedBinding.HasValue)
                {
                    RequireExpectedWindow(expectedBinding.Value, window.Handle, false, 0, "target");
                }
                if (!BringToFront(window.Handle))
                {
                    throw new OpException("DESK_OFFLINE", "Windows did not let the window come to the front");
                }
                Native.RECT rect;
                if (!Native.GetWindowRect(window.Handle, out rect))
                {
                    throw new OpException("TARGET_NOT_FOUND", "the window closed");
                }
                point.X = (rect.Left + rect.Right) / 2;
                point.Y = (rect.Top + rect.Bottom) / 2;
                point.Window = window.Handle;
                return point;
            }
            if (by == "ref")
            {
                RequireUia("a ref target");
                string reference = GetString(target, "ref") ?? "";
                RefEntry entry;
                if (!refs.TryGetValue(reference, out entry))
                {
                    throw new OpException("TARGET_NOT_FOUND", "ref " + Clip(reference, 20) + " is unknown; take a new snapshot");
                }
                if (Native.IsWindow(entry.Window))
                {
                    RequireWindowInScope(entry.Window);
                    if (appScope != null)
                    {
                        uint provider = ElementPid(entry.Element);
                        if (!PidInScope(provider))
                        {
                            throw NotOnAllowList(ScopeLabel(provider));
                        }
                    }
                }
                return PointOf(entry, "ref " + reference, expectedBinding);
            }
            if (by == "selector" || by == "text")
            {
                RefEntry entry = ResolveOne(target);
                RequireNotBlocked(entry.Window);
                return PointOf(entry, "the target", expectedBinding);
            }
            throw new OpException("TARGET_NOT_FOUND", "unknown target kind");
        }

        /// <summary>The point to act on for an element, after bringing its window to the front.</summary>
        private static TargetPoint PointOf(RefEntry entry, string what, ExpectedWindowBinding? expectedBinding)
        {
            Rectangle screen = SystemInformation.VirtualScreen;
            TargetPoint point = new TargetPoint();
            if (!Native.IsWindow(entry.Window))
            {
                throw new OpException("TARGET_NOT_FOUND", "the window of " + what + " closed; take a new snapshot");
            }
            if (expectedBinding.HasValue)
            {
                // Verify the actual owning window BEFORE restoring or bringing it to the front.
                RequireExpectedWindow(expectedBinding.Value, entry.Window, false, 0, "target");
            }
            if (Native.IsIconic(entry.Window) || Native.GetForegroundWindow() != entry.Window)
            {
                BringToFront(entry.Window);
            }
            Rectangle box = ToRectangle(entry.Element.Current.BoundingRectangle);
            if (box.Width <= 0 || box.Height <= 0 || entry.Element.Current.IsOffscreen)
            {
                throw new OpException("TARGET_NOT_FOUND", what + " is no longer on screen; take a new snapshot");
            }
            System.Windows.Point clickable;
            if (entry.Element.TryGetClickablePoint(out clickable) && box.Contains((int)clickable.X, (int)clickable.Y))
            {
                point.X = (int)Math.Round(clickable.X);
                point.Y = (int)Math.Round(clickable.Y);
            }
            else
            {
                point.X = box.X + box.Width / 2;
                point.Y = box.Y + box.Height / 2;
            }
            if (!screen.Contains(point.X, point.Y))
            {
                throw new OpException("TARGET_NOT_FOUND", what + " is outside the screen");
            }
            point.Window = entry.Window;
            point.Element = entry.Element;
            return point;
        }

        // ------------------------------------------------------------------
        // UIPI and the secure desktop

        /// <summary>
        /// The mandatory integrity level (the RID of the token's integrity
        /// SID: 0x2000 medium, 0x3000 high, 0x4000 system) of a process, or
        /// int.MaxValue when it cannot be read, which is the case for
        /// processes of other users and of SYSTEM.
        /// </summary>
        private static int IntegrityOf(uint pid)
        {
            IntPtr process = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (process == IntPtr.Zero)
            {
                return int.MaxValue;
            }
            try
            {
                IntPtr token;
                if (!Native.OpenProcessToken(process, Native.TOKEN_QUERY, out token))
                {
                    return int.MaxValue;
                }
                try
                {
                    int length;
                    Native.GetTokenInformation(token, Native.TokenIntegrityLevel, IntPtr.Zero, 0, out length);
                    if (length <= 0)
                    {
                        return int.MaxValue;
                    }
                    IntPtr buffer = Marshal.AllocHGlobal(length);
                    try
                    {
                        if (!Native.GetTokenInformation(token, Native.TokenIntegrityLevel, buffer, length, out length))
                        {
                            return int.MaxValue;
                        }
                        IntPtr sid = Marshal.ReadIntPtr(buffer); // TOKEN_MANDATORY_LABEL.Label.Sid
                        int count = Marshal.ReadByte(Native.GetSidSubAuthorityCount(sid));
                        if (count <= 0)
                        {
                            return int.MaxValue;
                        }
                        return Marshal.ReadInt32(Native.GetSidSubAuthority(sid, (uint)(count - 1)));
                    }
                    finally
                    {
                        Marshal.FreeHGlobal(buffer);
                    }
                }
                finally
                {
                    Native.CloseHandle(token);
                }
            }
            finally
            {
                Native.CloseHandle(process);
            }
        }

        /// <summary>
        /// Refuses input to a window whose process runs at a higher integrity
        /// level than the helper (an administrator program, or another
        /// user's): Windows (UIPI) drops that input without an error.
        /// </summary>
        private static void RequireDrivable(IntPtr window)
        {
            if (window == IntPtr.Zero)
            {
                return;
            }
            IntPtr root = Native.GetAncestor(window, Native.GA_ROOT);
            uint pid;
            Native.GetWindowThreadProcessId(root == IntPtr.Zero ? window : root, out pid);
            if (pid == 0 || pid == ownPid)
            {
                return;
            }
            if (IntegrityOf(pid) > ownIntegrity)
            {
                throw new OpException("DESK_OFFLINE",
                    "the window belongs to a program running as administrator or as another user; Windows does not let this desk send it input");
            }
        }

        /// <summary>The window under a resolved target: its own window, or the one at its point.</summary>
        private static void RequireDrivableAt(TargetPoint point)
        {
            if (point.Window != IntPtr.Zero)
            {
                RequireDrivable(point.Window);
                return;
            }
            Native.POINT at;
            at.X = point.X;
            at.Y = point.Y;
            RequireDrivable(Native.WindowFromPoint(at));
        }

        /// <summary>
        /// Refuses every screen action while the input desktop is not the
        /// user's desktop: a UAC prompt or the lock screen (the secure
        /// desktop) is showing, and nothing can be seen or driven.
        /// </summary>
        private static void RequireUserDesktop()
        {
            if (!OnUserDesktop())
            {
                if (!v3)
                {
                    throw new OpException("DESK_OFFLINE",
                        "a UAC prompt or the lock screen is showing; the person must deal with it before the desk can continue");
                }
                // Contract v3 tells the two apart (DR14): an elevation prompt
                // on the secure desktop is UNEXPECTED_WINDOW, a locked screen
                // is DESK_UNAVAILABLE. Neither is ever acted on.
                if (ConsentRunning())
                {
                    throw new OpException("UNEXPECTED_WINDOW",
                        "a UAC prompt is showing on the secure desktop; the desk never acts on it",
                        Detail("reason", "secure_desktop"));
                }
                throw new OpException("DESK_UNAVAILABLE",
                    "the screen is locked; the person must unlock it before the desk can continue",
                    Detail("reason", "locked"));
            }
            if (SessionLocked())
            {
                // Windows 10 and Server 2016 onwards show the lock screen on
                // the user's desktop, so the input desktop alone does not
                // reveal it (seen on the Windows Server 2022 test desk). Input
                // sent now goes nowhere, so nothing is reported as done.
                if (!v3)
                {
                    throw new OpException("DESK_OFFLINE",
                        "a UAC prompt or the lock screen is showing; the person must deal with it before the desk can continue");
                }
                throw new OpException("DESK_UNAVAILABLE",
                    "the screen is locked; the person must unlock it before the desk can continue",
                    Detail("reason", "locked"));
            }
            if (v3 && ConsentWindowShown())
            {
                // UAC set not to dim the screen shows its prompt on the user's desktop.
                throw new OpException("UNEXPECTED_WINDOW",
                    "a UAC prompt is showing; the desk never acts on it",
                    Detail("reason", "uac_prompt"));
            }
        }

        /// <summary>
        /// True when this session is locked, from WTSSessionInfoEx
        /// (WTSINFOEX_LEVEL1.SessionFlags is WTS_SESSIONSTATE_LOCK, 0). False
        /// when Windows cannot tell; the input desktop check still applies.
        /// The flag is reversed on Windows 7 and Server 2008 R2, which this
        /// desk does not support (Windows PowerShell 5.1 and per-monitor DPI).
        /// </summary>
        private static bool TryQuerySessionLocked(out bool locked)
        {
            locked = false;
            IntPtr buffer;
            int bytes;
            if (!Native.WTSQuerySessionInformationW(IntPtr.Zero, -1, Native.WTSSessionInfoEx, out buffer, out bytes))
            {
                return false;
            }
            try
            {
                // WTSINFOEXW: DWORD Level, then the 8-byte aligned union whose
                // level 1 starts SessionId, SessionState, SessionFlags.
                if (bytes < 20 || Marshal.ReadInt32(buffer, 0) != 1)
                {
                    return false;
                }
                int flags = Marshal.ReadInt32(buffer, 16);
                // M2: Accept only explicit LOCK (0) or UNLOCK (1); treat WTS_SESSIONSTATE_UNKNOWN
                // and any other value as unverifiable so bound input fails closed.
                if (flags == Native.WTS_SESSIONSTATE_LOCK)
                {
                    locked = true;
                    return true;
                }
                if (flags == Native.WTS_SESSIONSTATE_UNLOCK)
                {
                    locked = false;
                    return true;
                }
                return false;
            }
            finally
            {
                Native.WTSFreeMemory(buffer);
            }
        }

        private static bool SessionLocked()
        {
            bool locked;
            return TryQuerySessionLocked(out locked) && locked;
        }

        /// <summary>False while the input desktop is not positively confirmed as the user's "Default" desktop (fails closed).</summary>
        private static bool OnUserDesktop()
        {
            IntPtr desktop = Native.OpenInputDesktop(0, false, Native.DESKTOP_READOBJECTS);
            if (desktop == IntPtr.Zero)
            {
                return false;
            }
            try
            {
                StringBuilder name = new StringBuilder(64);
                int needed;
                return Native.GetUserObjectInformationW(desktop, Native.UOI_NAME, name, name.Capacity * 2, out needed)
                    && string.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
            }
            finally
            {
                Native.CloseDesktop(desktop);
            }
        }

        /// <summary>Tri-state check for UAC consent.exe in this session; fails closed when process enumeration fails or an active consent process cannot be inspected.</summary>
        private static bool TryQueryConsentRunning(out bool running)
        {
            running = false;
            int session;
            Process[] found;
            try
            {
                session = Process.GetCurrentProcess().SessionId;
                found = Process.GetProcessesByName("consent");
            }
            catch (Exception)
            {
                return false;
            }
            foreach (Process process in found)
            {
                try
                {
                    if (process.SessionId == session)
                    {
                        running = true;
                    }
                }
                catch (Exception)
                {
                    // Elevated consent.exe can throw AccessDenied on SessionId; treat as running unless confirmed exited.
                    bool exited = false;
                    try { exited = process.HasExited; } catch (Exception) { exited = false; }
                    if (!exited)
                    {
                        running = true;
                    }
                }
                finally
                {
                    process.Dispose();
                }
            }
            return true;
        }

        /// <summary>True when the UAC prompt (consent.exe) runs in this session.</summary>
        private static bool ConsentRunning()
        {
            bool running;
            return !TryQueryConsentRunning(out running) || running;
        }

        /// <summary>Tri-state check for a visible UAC consent window on the user desktop; fails closed if EnumWindows fails or any visible window owner is unverifiable.</summary>
        private static bool TryQueryConsentWindowShown(out bool shown)
        {
            bool found = false;
            bool unresolved = false;
            bool ok = Native.EnumWindows(delegate (IntPtr hWnd, IntPtr unused)
            {
                if (!Native.IsWindowVisible(hWnd) || Native.IsIconic(hWnd))
                {
                    return true;
                }
                uint pid;
                Native.GetWindowThreadProcessId(hWnd, out pid);
                if (pid == 0)
                {
                    if (Native.IsWindow(hWnd) && Native.IsWindowVisible(hWnd))
                    {
                        unresolved = true;
                    }
                    return true;
                }
                if (pid == ownPid)
                {
                    return true;
                }
                string proc = ProcessNameOfPid(pid);
                string exe = VerifiedExeName(pid);
                if (proc.Length == 0 && exe == null)
                {
                    if (Native.IsWindow(hWnd) && Native.IsWindowVisible(hWnd))
                    {
                        unresolved = true;
                    }
                    return true;
                }
                if (string.Equals(proc, "consent", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(exe, "consent.exe", StringComparison.OrdinalIgnoreCase))
                {
                    found = true;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
            if ((!ok && !found) || (unresolved && !found))
            {
                shown = false;
                return false;
            }
            shown = found;
            return true;
        }

        /// <summary>True when a UAC prompt window is on the user's desktop.</summary>
        private static bool ConsentWindowShown()
        {
            bool shown;
            return !TryQueryConsentWindowShown(out shown) || shown;
        }

        /// <summary>Fail-closed tri-state safety check for bound input and DR10 classification (M2).</summary>
        private static bool CheckBoundDesktopSafety(out string failReason)
        {
            if (!OnUserDesktop())
            {
                failReason = "secure_desktop";
                return false;
            }
            bool consentRun;
            if (!TryQueryConsentRunning(out consentRun))
            {
                failReason = "consent_probe_failed";
                return false;
            }
            if (consentRun)
            {
                failReason = "secure_desktop";
                return false;
            }
            bool consentWin;
            if (!TryQueryConsentWindowShown(out consentWin))
            {
                failReason = "consent_probe_failed";
                return false;
            }
            if (consentWin)
            {
                failReason = "secure_desktop";
                return false;
            }
            bool locked;
            if (!TryQuerySessionLocked(out locked))
            {
                failReason = "lock_probe_failed";
                return false;
            }
            if (locked)
            {
                failReason = "locked";
                return false;
            }
            failReason = null;
            return true;
        }

        private static Dictionary<string, object> Detail(string key, object value)
        {
            Dictionary<string, object> detail = new Dictionary<string, object>();
            detail[key] = value;
            return detail;
        }

        // ------------------------------------------------------------------
        // App scope (BOFF-18648; the desk meta's `enforcesAppScope`, BOFF-18156)
        //
        // On a person's own machine the desk meta passes the apps the person
        // approved for a Steward with every screen request, as
        // "appScope": {"apps": [...]} (trimmed, lower-cased). An app is in
        // scope when its process name ("notepad") or its executable's file
        // name ("notepad.exe"), lower-cased, is in the list. With a scope:
        //
        // - a point, ref, window, selector or text target must lie in an
        //   approved app's window (for a point: the top-level window that
        //   receives input there), before anything moves or is raised;
        // - typing and key presses go only to an approved app in front, which
        //   must not change while they run;
        // - `key` refuses the combinations Windows handles instead of the app
        //   in front (the Windows key, Ctrl+Alt and AltGr chords, Alt+Tab,
        //   Ctrl+Esc, Print Screen, launcher keys);
        // - snapshots leave out other apps' windows and elements, and an
        //   approved app's elements that another app's window covers;
        // - screenshots black out every pixel that is not an approved app's
        //   window on top, the desktop included.
        //
        // Every refusal is LOCAL_CONSENT_OFF "app '<name>' is not on the allow
        // list" ("none" when no app's window is there), so the meta audits it.

        private const int MaxScopeApps = 64;
        private const int MaxScopeApp = 256;
        /// <summary>Keystrokes typed between two checks of the app in front, under a scope.</summary>
        private const int ScopedTypeChunk = 16;
        /// <summary>How long a targeted type waits for the focus to reach the clicked app.</summary>
        private const int ScopeFocusWaitMs = 500;

        /// <summary>The approved apps of the request being handled, or null without a scope.</summary>
        private static HashSet<string> appScope;
        /// <summary>Process name and executable file name per process id, for one request.</summary>
        private static Dictionary<uint, string[]> scopeNames;

        private static OpException ScopeMalformed()
        {
            return new OpException("LOCAL_CONSENT_OFF", "the app scope is malformed, so the app allow list cannot be held");
        }

        /// <summary>The request's "appScope" as a set of lower-cased names; throws when malformed.</summary>
        private static HashSet<string> ParseScope(object value)
        {
            Dictionary<string, object> map = value as Dictionary<string, object>;
            object appsValue;
            if (map == null || !map.TryGetValue("apps", out appsValue))
            {
                throw ScopeMalformed();
            }
            IList apps = appsValue as IList;
            if (apps == null || apps.Count > MaxScopeApps)
            {
                throw ScopeMalformed();
            }
            HashSet<string> names = new HashSet<string>(StringComparer.Ordinal);
            foreach (object item in apps)
            {
                string name = item as string;
                if (name == null || name.Length > MaxScopeApp)
                {
                    throw ScopeMalformed();
                }
                name = name.Trim().ToLowerInvariant();
                if (name.Length > 0)
                {
                    names.Add(name);
                }
            }
            return names;
        }

        /// <summary>A process's name and its executable's file name, "" when unknown.</summary>
        private static string[] NamesOf(uint pid)
        {
            string[] names;
            if (scopeNames != null && scopeNames.TryGetValue(pid, out names))
            {
                return names;
            }
            string process = "";
            if (pid != 0)
            {
                try
                {
                    process = Process.GetProcessById((int)pid).ProcessName;
                }
                catch (Exception)
                {
                    process = "";
                }
            }
            string exe = pid == 0 || process.Length == 0 ? "" : ExeName(pid, process);
            names = new string[] { process, exe };
            if (scopeNames != null)
            {
                scopeNames[pid] = names;
            }
            return names;
        }

        private static bool PidInScope(uint pid)
        {
            if (appScope == null)
            {
                return true;
            }
            if (pid == 0 || pid == ownPid)
            {
                return false;
            }
            foreach (string name in NamesOf(pid))
            {
                if (name.Length > 0 && appScope.Contains(name.Trim().ToLowerInvariant()))
                {
                    return true;
                }
            }
            return false;
        }

        private static uint RootPid(IntPtr window)
        {
            if (window == IntPtr.Zero)
            {
                return 0;
            }
            IntPtr root = Native.GetAncestor(window, Native.GA_ROOT);
            uint pid;
            Native.GetWindowThreadProcessId(root == IntPtr.Zero ? window : root, out pid);
            return pid;
        }

        /// <summary>The name a refusal shows for the app of a process: its process name, "none" without one.</summary>
        private static string ScopeLabel(uint pid)
        {
            if (pid == 0 || pid == ownPid)
            {
                return "none";
            }
            string name = NamesOf(pid)[0];
            return name.Length > 0 ? name : "unknown";
        }

        /// <summary>The refusal the desk meta audits (vibe-plugin-desk `notOnAllowList`).</summary>
        private static OpException NotOnAllowList(string app)
        {
            string name = (app ?? "").Replace("\r", " ").Replace("\n", " ");
            return new OpException("LOCAL_CONSENT_OFF",
                "app '" + Clip(name.Length > 0 ? name : "none", MaxScopeApp) + "' is not on the allow list");
        }

        /// <summary>With a scope, refuse unless the window belongs to an approved app.</summary>
        private static void RequireWindowInScope(IntPtr window)
        {
            if (appScope == null)
            {
                return;
            }
            uint pid = RootPid(window);
            if (!PidInScope(pid))
            {
                throw NotOnAllowList(ScopeLabel(pid));
            }
        }

        /// <summary>With a scope, refuse an app named in a request before any window is looked up.</summary>
        private static void RequireAppNameInScope(string app)
        {
            if (appScope == null)
            {
                return;
            }
            string name = (app ?? "").Trim().ToLowerInvariant();
            string bare = AppName(name).ToLowerInvariant();
            if (bare.Length == 0 || !(appScope.Contains(name) || appScope.Contains(bare) || appScope.Contains(bare + ".exe")))
            {
                throw NotOnAllowList(app ?? "");
            }
        }

        /// <summary>
        /// With a scope, refuse unless the top-level window that receives
        /// input at a screen point belongs to an approved app.
        /// </summary>
        private static void RequireScopeAt(int x, int y)
        {
            if (appScope == null)
            {
                return;
            }
            Native.POINT at;
            at.X = x;
            at.Y = y;
            IntPtr hit = Native.WindowFromPoint(at);
            uint pid = RootPid(hit);
            if (!PidInScope(pid))
            {
                throw NotOnAllowList(ScopeLabel(pid));
            }
            // A child window of another process inside an approved window
            // gets the input itself.
            uint child;
            Native.GetWindowThreadProcessId(hit, out child);
            if (!PidInScope(child))
            {
                throw NotOnAllowList(ScopeLabel(child));
            }
        }

        /// <summary>
        /// With a scope, right before mouse input: the pointer must really be
        /// at the checked point (a cursor clip can hold it elsewhere), the
        /// window there must be approved, and no other app may hold the
        /// mouse capture.
        /// </summary>
        private static void RequirePointerInScope(int x, int y)
        {
            if (appScope == null)
            {
                return;
            }
            Native.POINT cursor;
            if (!Native.GetCursorPos(out cursor) || cursor.X != x || cursor.Y != y)
            {
                throw new OpException("LOCAL_CONSENT_OFF",
                    "the pointer did not reach the target, so the app that would get the input is not known; nothing was done");
            }
            RequireScopeAt(x, y);
            RequireInputOwnersInScope(false);
        }

        /// <summary>The process of the window in front (its root), 0 when none.</summary>
        private static uint FrontPid()
        {
            return RootPid(Native.GetForegroundWindow());
        }

        /// <summary>
        /// With a scope, the approved app in front that the following
        /// keystrokes may go to, waiting up to `waitMs` for the focus to reach
        /// one (after a click). 0 without a scope.
        /// </summary>
        private static uint RequireFrontInScope(int waitMs)
        {
            return RequireFrontInScope(waitMs, 0);
        }

        /// <summary>
        /// As above, but when `wanted` is not 0 only that process counts as
        /// arrived: a targeted type never starts in the approved app that
        /// was in front before the target's app came forward.
        /// </summary>
        private static uint RequireFrontInScope(int waitMs, uint wanted)
        {
            if (appScope == null)
            {
                return 0;
            }
            Stopwatch clock = Stopwatch.StartNew();
            for (;;)
            {
                uint pid = FrontPid();
                if (PidInScope(pid) && (wanted == 0 || pid == wanted))
                {
                    return pid;
                }
                if (clock.ElapsedMilliseconds >= waitMs)
                {
                    if (PidInScope(pid))
                    {
                        // Another approved app is in front: not an allow-list refusal.
                        throw new OpException("LOCAL_CONSENT_OFF", "the target's app did not come to the front; nothing was typed");
                    }
                    throw NotOnAllowList(ScopeLabel(pid));
                }
                Thread.Sleep(25);
            }
        }

        /// <summary>With a scope, refuse when the app in front is no longer the one the keystrokes started in.</summary>
        private static void RequireSameFront(uint pid)
        {
            if (appScope == null)
            {
                return;
            }
            uint now = FrontPid();
            if (!PidInScope(now))
            {
                throw NotOnAllowList(ScopeLabel(now));
            }
            if (now != pid)
            {
                // Another approved app came to the front: not an allow-list refusal.
                throw new OpException("LOCAL_CONSENT_OFF", "the app in front changed; nothing more was sent");
            }
            RequireInputOwnersInScope(true);
        }

        /// <summary>
        /// With a scope, refuse when the keyboard focus (for keystrokes) or the mouse capture
        /// of the thread in front belongs to another app's process: a child
        /// window of another process inside an approved window gets the
        /// keystrokes, and a window holding the capture gets the mouse
        /// wherever the pointer is.
        /// </summary>
        private static void RequireInputOwnersInScope(bool keyboard)
        {
            if (appScope == null)
            {
                return;
            }
            Native.GUITHREADINFO info = new Native.GUITHREADINFO();
            info.cbSize = Marshal.SizeOf(typeof(Native.GUITHREADINFO));
            if (!Native.GetGUIThreadInfo(0, ref info))
            {
                return; // no thread in front: the foreground checks already refused
            }
            foreach (IntPtr window in new IntPtr[] { keyboard ? info.hwndFocus : IntPtr.Zero, info.hwndCapture })
            {
                if (window == IntPtr.Zero)
                {
                    continue;
                }
                uint pid;
                Native.GetWindowThreadProcessId(window, out pid);
                if (!PidInScope(pid))
                {
                    throw NotOnAllowList(ScopeLabel(pid));
                }
            }
        }

        /// <summary>A top-level window as the scope sees it: its visible frame, process and approval.</summary>
        private class Layer
        {
            public IntPtr Handle;
            public Rectangle Box;
            public Rectangle Bounds;
            public uint Pid;
            public bool InScope;
            public bool Shaped;
        }

        /// <summary>
        /// The window's visible frame: DWM's extended frame bounds, which
        /// leave out the invisible resize borders, else the fallback rectangle.
        /// </summary>
        private static Rectangle FrameOfHandle(IntPtr handle, Rectangle fallback)
        {
            try
            {
                Native.RECT frame;
                if (Native.DwmGetWindowRect(handle, Native.DWMWA_EXTENDED_FRAME_BOUNDS, out frame, Marshal.SizeOf(typeof(Native.RECT))) == 0
                    && frame.Right > frame.Left && frame.Bottom > frame.Top)
                {
                    return Rectangle.FromLTRB(frame.Left, frame.Top, frame.Right, frame.Bottom);
                }
            }
            catch (DllNotFoundException)
            {
            }
            return fallback;
        }

        private static Rectangle FrameOf(WindowInfo window)
        {
            return FrameOfHandle(window.Handle, window.Bounds);
        }

        /// <summary>The visible top-level windows, front to back (the helper's own left out).</summary>
        private static List<Layer> Layers()
        {
            List<Layer> layers = new List<Layer>();
            foreach (WindowInfo window in TopLevelWindows())
            {
                if (window.Minimized)
                {
                    continue;
                }
                Layer layer = new Layer();
                layer.Handle = window.Handle;
                layer.Box = FrameOf(window);
                layer.Bounds = window.Bounds;
                layer.Pid = window.Pid;
                layer.InScope = PidInScope(window.Pid);
                IntPtr hrgn = Native.CreateRectRgn(0, 0, 0, 0);
                if (hrgn != IntPtr.Zero)
                {
                    try
                    {
                        layer.Shaped = Native.GetWindowRgn(window.Handle, hrgn) != 0;
                    }
                    finally
                    {
                        Native.DeleteObject(hrgn);
                    }
                }
                layers.Add(layer);
            }
            return layers;
        }

        /// <summary>
        /// The screen rectangles of visible child windows that a process
        /// outside the scope owns, inside one approved top-level window.
        /// </summary>
        private static List<Rectangle> ForeignChildrenOf(
            IntPtr handle, uint ownerPid, out string stateKey, out bool hasUnmaskableForeign)
        {
            hasUnmaskableForeign = false;
            List<Rectangle> visibleFound = new List<Rectangle>();
            StringBuilder state = new StringBuilder("|");
            bool overflow = false;
            bool unmaskable = false;
            int totalForeign = 0;
            Native.EnumChildWindows(handle, delegate (IntPtr child, IntPtr unused)
            {
                uint pid;
                Native.GetWindowThreadProcessId(child, out pid);
                if (pid == ownerPid)
                {
                    return true;
                }
                bool approved = false;
                if (pid != 0)
                {
                    IntPtr childProc = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
                    if (childProc != IntPtr.Zero)
                    {
                        try
                        {
                            approved = ProcessHandleInScope(childProc);
                        }
                        finally
                        {
                            Native.CloseHandle(childProc);
                        }
                    }
                }
                if (approved)
                {
                    return true;
                }
                totalForeign++;
                if (totalForeign > 1000)
                {
                    overflow = true;
                    return false;
                }
                bool vis = Native.IsWindowVisible(child);
                Native.RECT rect;
                bool hasRect = Native.GetWindowRect(child, out rect) && rect.Right > rect.Left && rect.Bottom > rect.Top;
                state.Append(child.ToInt64()).Append(':')
                    .Append(vis ? 'V' : 'H').Append(':')
                    .Append(hasRect ? Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom).ToString() : "none")
                    .Append(';');
                if (vis)
                {
                    if (hasRect)
                    {
                        visibleFound.Add(Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom));
                    }
                    else if (Native.IsWindow(child))
                    {
                        unmaskable = true;
                    }
                }
                return true;
            }, IntPtr.Zero);
            if (overflow)
            {
                throw new OpException("DESK_OFFLINE",
                    "too many foreign child windows inside an approved window to mask safely");
            }
            stateKey = state.ToString();
            hasUnmaskableForeign = unmaskable;
            return visibleFound;
        }

        /// <summary>The foreign child windows' rectangles as text, for stability comparison.</summary>
        private static string ChildrenKey(List<Rectangle> children)
        {
            StringBuilder key = new StringBuilder("|");
            foreach (Rectangle child in children)
            {
                key.Append(child.ToString()).Append(';');
            }
            return key.ToString();
        }

        /// <summary>The window on top at a screen point, or null when only the desktop is there.</summary>
        private static Layer LayerAt(List<Layer> layers, int x, int y)
        {
            foreach (Layer layer in layers)
            {
                if (layer.Box.Contains(x, y))
                {
                    return layer;
                }
            }
            return null;
        }

        /// <summary>
        /// Whether an element of process `pid` with on-screen box `box` may
        /// show under the scope: its centre lies in a window of that same
        /// process that is on top there, and that process is approved. An
        /// element with no place on screen cannot be covered and counts as
        /// shown when its process is approved.
        /// </summary>
        private static bool ShownInScope(List<Layer> layers, Rectangle box, uint pid)
        {
            if (appScope == null)
            {
                return true;
            }
            if (!PidInScope(pid))
            {
                return false;
            }
            if (box.Width <= 0 || box.Height <= 0)
            {
                return true;
            }
            Layer top = LayerAt(layers, box.X + box.Width / 2, box.Y + box.Height / 2);
            return top != null && top.Pid == pid;
        }

        // ------------------------------------------------------------------
        // System shortcuts under a scope (BOFF-18641, BOFF-18648)

        private static bool IsCtrlVk(ushort vk)
        {
            return vk == 0x11 || vk == 0xA2 || vk == 0xA3;
        }

        private static bool IsAltVk(ushort vk)
        {
            return vk == 0x12 || vk == 0xA4 || vk == 0xA5;
        }

        private static bool IsShiftVk(ushort vk)
        {
            return vk == 0x10 || vk == 0xA0 || vk == 0xA1;
        }

        private static bool IsWinVk(ushort vk)
        {
            return vk == 0x5B || vk == 0x5C;
        }

        /// <summary>Browser, mail, media, volume, launcher and sleep keys.</summary>
        private static bool IsLauncherVk(ushort vk)
        {
            return (vk >= 0xA6 && vk <= 0xB7) || vk == 0x5F;
        }

        private static readonly ushort[] ModifierVks = { 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5, 0x5B, 0x5C };

        /// <summary>
        /// The modifier keys down right now, the person's included: an
        /// injected key combines with a key the person holds, so a held
        /// Windows key turns an app-local key into a system shortcut.
        /// </summary>
        private static List<ushort> HeldModifiers()
        {
            List<ushort> held = new List<ushort>();
            foreach (ushort vk in ModifierVks)
            {
                if ((Native.GetAsyncKeyState(vk) & 0x8000) != 0)
                {
                    held.Add(vk);
                }
            }
            return held;
        }

        /// <summary>
        /// Why Windows handles pressing `vk` while `held` is down instead of
        /// the app in front, or null. AltGr (right Alt, VK_RMENU) counts as
        /// Ctrl+Alt: on a layout with AltGr Windows adds a left Ctrl to it,
        /// so AltGr+T can fire a Ctrl+Alt+T shortcut-key hotkey.
        /// </summary>
        internal static string ChordReason(ICollection<ushort> held, ushort vk)
        {
            bool ctrl = false;
            bool alt = false;
            bool shift = false;
            bool win = false;
            List<ushort> keys = new List<ushort>(held);
            // The pressed key counts too: tapping the Windows key opens Start.
            keys.Add(vk);
            foreach (ushort key in keys)
            {
                if (IsCtrlVk(key) || key == 0xA5) ctrl = true;
                if (IsAltVk(key)) alt = true;
                if (IsShiftVk(key)) shift = true;
                if (IsWinVk(key)) win = true;
            }
            if (IsLauncherVk(vk))
            {
                return "a launcher or system key";
            }
            if (vk == 0x2C)
            {
                return "the screenshot key";
            }
            if (win)
            {
                return "a Windows key shortcut";
            }
            bool modifier = IsCtrlVk(vk) || IsAltVk(vk) || IsShiftVk(vk);
            if (ctrl && alt && !modifier)
            {
                return "a Ctrl+Alt shortcut";
            }
            if (alt && !ctrl && (vk == 0x09 || vk == 0x1B))
            {
                return "the window switcher";
            }
            if (ctrl && vk == 0x1B)
            {
                return shift ? "the task manager shortcut" : "the start menu shortcut";
            }
            return null;
        }

        /// <summary>
        /// With a scope, refuse typing while the person holds Ctrl, Alt or
        /// the Windows key: Enter, Tab or a character would combine with it
        /// into a shortcut.
        /// </summary>
        private static void RequireNoHeldModifier()
        {
            if (appScope == null)
            {
                return;
            }
            foreach (ushort vk in HeldModifiers())
            {
                if (!IsShiftVk(vk))
                {
                    throw new OpException("LOCAL_CONSENT_OFF",
                        "a Ctrl, Alt or Windows key is held down on this machine; nothing was typed");
                }
            }
        }

        /// <summary>
        /// With a scope, refuse a key sequence in which any key-down completes
        /// a system shortcut: every key held at that moment counts, including
        /// the Shift, Ctrl and Alt that the keyboard layout adds for a
        /// character (AltGr characters are Ctrl+Alt).
        /// </summary>
        private static void RequireNoSystemChord(List<Native.INPUT> inputs, string label)
        {
            if (appScope == null)
            {
                return;
            }
            List<ushort> down = HeldModifiers();
            foreach (Native.INPUT input in inputs)
            {
                if (input.type != Native.INPUT_KEYBOARD || (input.u.ki.dwFlags & Native.KEYEVENTF_UNICODE) != 0)
                {
                    continue;
                }
                ushort vk = input.u.ki.wVk;
                if ((input.u.ki.dwFlags & Native.KEYEVENTF_KEYUP) != 0)
                {
                    down.Remove(vk);
                    continue;
                }
                string reason = ChordReason(down, vk);
                if (reason != null)
                {
                    throw new OpException("LOCAL_CONSENT_OFF",
                        "key combination '" + Clip(label, 64) + "' is " + reason + " that the system handles, not the app in front");
                }
                down.Add(vk);
            }
        }

        // ------------------------------------------------------------------
        // own-machine safety (BOFF-16567): the app in front and the indicator

        private static Dictionary<string, object> OpActiveApp()
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["app"] = null;
            IntPtr front = Native.GetForegroundWindow();
            if (front == IntPtr.Zero)
            {
                return reply;
            }
            IntPtr root = Native.GetAncestor(front, Native.GA_ROOT);
            if (root != IntPtr.Zero)
            {
                front = root;
            }
            uint pid;
            Native.GetWindowThreadProcessId(front, out pid);
            if (pid == 0 || pid == ownPid)
            {
                return reply;
            }
            string name;
            try
            {
                name = Process.GetProcessById((int)pid).ProcessName;
            }
            catch (Exception)
            {
                return reply;
            }
            string exe = name + ".exe";
            IntPtr process = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (process != IntPtr.Zero)
            {
                try
                {
                    StringBuilder path = new StringBuilder(1024);
                    int size = path.Capacity;
                    if (Native.QueryFullProcessImageNameW(process, 0, path, ref size))
                    {
                        exe = Path.GetFileName(path.ToString());
                    }
                }
                finally
                {
                    Native.CloseHandle(process);
                }
            }
            Dictionary<string, object> app = new Dictionary<string, object>();
            app["name"] = Clip(name, MaxName);
            app["exe"] = Clip(exe, MaxName);
            app["title"] = Clip(WindowTitle(front), MaxName);
            reply["app"] = app;
            return reply;
        }

        private static Dictionary<string, object> OpIndicator(Dictionary<string, object> request)
        {
            Dictionary<string, object> state = GetMap(request, "state");
            if (state == null)
            {
                StewardControls.Hide();
            }
            else
            {
                string steward = (GetString(state, "stewardName") ?? "").Trim();
                string mode = (GetString(state, "mode") ?? "control").Trim();
                if (mode != "control" && mode != "viewing" && mode != "recording")
                {
                    mode = "control";
                }
                if (mode == "recording")
                {
                    StewardControls.Show(Clip(steward.Length > 0 ? steward : "FluidGrids recording", 80), "FluidGrids", "recording");
                }
                else if (GetString(state, "holderKind") == "workflow")
                {
                    StewardControls.Show(Clip(steward.Length > 0 ? steward : "FluidGrids", 80), "FluidGrids", mode);
                }
                else
                {
                    StewardControls.Show("Steward " + Clip(steward.Length > 0 ? steward : "A Steward", 60), "Steward", mode);
                }
            }
            return new Dictionary<string, object>();
        }

        private static Dictionary<string, object> OpRecording(Dictionary<string, object> request)
        {
            Dictionary<string, object> state = GetMap(request, "state");
            if (state == null)
            {
                StewardControls.SetRecording(null);
            }
            else
            {
                string label = SanitizeDisplay(GetString(state, "label") ?? "", 80);
                StewardControls.SetRecording(label.Length > 0 ? label : "FluidGrids recording");
            }
            return new Dictionary<string, object>();
        }

        private static bool TryGetStrictPositiveInt(Dictionary<string, object> map, string key, out int value)
        {
            value = 0;
            object raw;
            if (map == null || !map.TryGetValue(key, out raw) || raw == null)
            {
                return false;
            }
            if (raw is int)
            {
                int i = (int)raw;
                if (i <= 0) return false;
                value = i;
                return true;
            }
            if (raw is long)
            {
                long l = (long)raw;
                if (l <= 0 || l > int.MaxValue) return false;
                value = (int)l;
                return true;
            }
            return false;
        }

        private static bool TryGetStrictNonNegativeInt(Dictionary<string, object> map, string key, out int value)
        {
            value = 0;
            object raw;
            if (map == null || !map.TryGetValue(key, out raw) || raw == null)
            {
                return false;
            }
            if (raw is int)
            {
                int i = (int)raw;
                if (i < 0) return false;
                value = i;
                return true;
            }
            if (raw is long)
            {
                long l = (long)raw;
                if (l < 0 || l > int.MaxValue) return false;
                value = (int)l;
                return true;
            }
            return false;
        }

        private static bool TryGetStrictPositiveLong(Dictionary<string, object> map, string key, out long value)
        {
            value = 0;
            object raw;
            if (map == null || !map.TryGetValue(key, out raw) || raw == null)
            {
                return false;
            }
            if (raw is long)
            {
                long l = (long)raw;
                if (l <= 0) return false;
                value = l;
                return true;
            }
            if (raw is int)
            {
                int i = (int)raw;
                if (i <= 0) return false;
                value = i;
                return true;
            }
            return false;
        }

        private static Dictionary<string, object> OpRecordStart(Dictionary<string, object> request)
        {
            int generation;
            if (!TryGetStrictPositiveInt(request, "generation", out generation))
            {
                throw new OpException("DESK_OFFLINE", "record_start requires an exact positive integer generation");
            }
            int expectedEpoch;
            if (!TryGetStrictNonNegativeInt(request, "expectedKillEpoch", out expectedEpoch))
            {
                throw new OpException("DESK_OFFLINE", "record_start requires an exact non-negative integer expectedKillEpoch");
            }
            int epoch = InputHooks.RevocationEpoch;
            if (expectedEpoch != epoch)
            {
                throw new OpException("DESK_OFFLINE", "record_start was invalidated by a local Stop");
            }
            if (!VibeDeskWindows.RecordInput.CanAcceptGeneration(generation))
            {
                throw new OpException("DESK_OFFLINE", "stale or locally stopped recording generation");
            }
            // Confirm visible local recording banner AND Stop button BEFORE arming hooks,
            // with generation-scoped rollback so a rejected start never clears another generation's UI.
            try
            {
                StewardControls.SetInputRecording(generation);
                InputHooks.RecordInputStart(generation, epoch);
            }
            catch (Exception)
            {
                StewardControls.ClearInputRecordingIfGeneration(generation);
                throw;
            }
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["recording"] = true;
            reply["generation"] = generation;
            return reply;
        }

        private static Dictionary<string, object> OpRecordStop(Dictionary<string, object> request)
        {
            int generation;
            if (!TryGetStrictPositiveInt(request, "generation", out generation))
            {
                throw new OpException("DESK_OFFLINE", "record_stop requires an exact positive integer generation");
            }
            bool disarmed;
            bool stillRecording = InputHooks.RecordInputStop(generation, out disarmed);
            if (disarmed)
            {
                StewardControls.ClearInputRecordingIfGeneration(generation);
            }
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["recording"] = stillRecording;
            return reply;
        }

        private static void OpPickPoint(Dictionary<string, object> request)
        {
            int expectedEpoch;
            if (!TryGetStrictNonNegativeInt(request, "expectedKillEpoch", out expectedEpoch))
            {
                throw new OpException("INVALID_INPUT", "pick_point requires an exact non-negative integer expectedKillEpoch");
            }
            int timeoutMs;
            if (!TryGetStrictPositiveInt(request, "timeoutMs", out timeoutMs) || timeoutMs > 120000)
            {
                throw new OpException("INVALID_INPUT", "pick_point requires an exact integer timeoutMs in [1, 120000]");
            }
            int pickToken;
            if (!TryGetStrictPositiveInt(request, "pickToken", out pickToken))
            {
                throw new OpException("INVALID_INPUT", "pick_point requires an exact positive integer pickToken");
            }
            int epoch = InputHooks.RevocationEpoch;
            if (expectedEpoch != epoch)
            {
                Dictionary<string, object> revokedReply = new Dictionary<string, object>();
                revokedReply["id"] = request["id"];
                revokedReply["ok"] = true;
                revokedReply["point"] = null;
                WriteSafe(revokedReply);
                return;
            }
            long deadlineMonoMs;
            if (!TryGetStrictPositiveLong(request, "deadlineMonoMs", out deadlineMonoMs))
            {
                throw new OpException("INVALID_INPUT", "pick_point requires an exact positive integer deadlineMonoMs");
            }
            long effectiveMs = timeoutMs;
            long remainingByMono = deadlineMonoMs - (long)Native.GetTickCount64();
            if (remainingByMono < effectiveMs)
            {
                effectiveMs = remainingByMono;
            }
            if (effectiveMs <= 0)
            {
                Dictionary<string, object> expiredReply = new Dictionary<string, object>();
                expiredReply["id"] = request["id"];
                expiredReply["ok"] = true;
                expiredReply["point"] = null;
                WriteSafe(expiredReply);
                return;
            }
            long deadlineTick = Stopwatch.GetTimestamp() + (long)((effectiveMs * (double)Stopwatch.Frequency) / 1000.0);
            InputHooks.StartPick(request["id"], pickToken, (int)effectiveMs, deadlineTick, epoch);
        }

        private static Dictionary<string, object> OpPickCancel(Dictionary<string, object> request)
        {
            int pickToken;
            if (!TryGetStrictPositiveInt(request, "pickToken", out pickToken))
            {
                throw new OpException("INVALID_INPUT", "pick_cancel requires an exact positive integer pickToken");
            }
            InputHooks.CancelPick(pickToken);
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["cancelled"] = true;
            return reply;
        }

        private static Dictionary<string, object> OpViewing(Dictionary<string, object> request)
        {
            Dictionary<string, object> state = GetMap(request, "state");
            if (state == null)
            {
                StewardControls.SetViewing(null);
            }
            else
            {
                StewardControls.SetViewing(FormatViewingViewers(GetList(state, "viewers")));
            }
            return new Dictionary<string, object>();
        }

        /// <summary>Allowed live-view holder kinds as a comma-separated display string (BOFF-19327, DR12).</summary>
        private static string FormatViewingViewers(IList raw)
        {
            if (raw == null)
            {
                return "";
            }
            bool hasPerson = false;
            bool hasSteward = false;
            bool hasWorkflow = false;
            foreach (object item in raw)
            {
                string kind = item as string;
                if (kind == "person")
                {
                    hasPerson = true;
                }
                else if (kind == "steward")
                {
                    hasSteward = true;
                }
                else if (kind == "workflow")
                {
                    hasWorkflow = true;
                }
            }
            List<string> labels = new List<string>();
            if (hasPerson)
            {
                labels.Add("person");
            }
            if (hasSteward)
            {
                labels.Add("Steward");
            }
            if (hasWorkflow)
            {
                labels.Add("workflow");
            }
            return string.Join(", ", labels.ToArray());
        }

        /// <summary>Start or stop reporting the person's own input (S-16567).</summary>
        private static Dictionary<string, object> OpWatchInput(Dictionary<string, object> request)
        {
            object on;
            if (!request.TryGetValue("on", out on) || !(on is bool))
            {
                throw new OpException("DESK_OFFLINE", "watch_input needs on: true or false");
            }
            InputHooks.WatchInput((bool)on);
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["watching"] = (bool)on;
            return reply;
        }

        private static readonly Regex SafeCredTarget = new Regex(
            @"\ATERMSRV/[A-Za-z0-9][A-Za-z0-9.:-]{0,252}\z",
            RegexOptions.CultureInvariant);

        private static string ValidateCredTarget(Dictionary<string, object> request)
        {
            string target = GetString(request, "target");
            if (string.IsNullOrEmpty(target) || target.Contains("..")
                || target.IndexOf('\n') >= 0 || target.IndexOf('\r') >= 0 || target.IndexOf('\0') >= 0
                || !SafeCredTarget.IsMatch(target))
            {
                throw new OpException("INVALID_INPUT", "credential target must be a valid TERMSRV/<host> name");
            }
            return target;
        }

        /// <summary>
        /// Stage a temporary RDP credential directly via Win32 CredWriteW
        /// (advapi32.dll) over stdin JSON (H2 / BOFF-19434). Never passes
        /// secrets on any process command line or environment, and refuses to
        /// overwrite an already-existing entry (M4).
        /// </summary>
        private static Dictionary<string, object> OpCredWrite(Dictionary<string, object> request)
        {
            string target = ValidateCredTarget(request);
            string username = GetString(request, "username");
            string password = GetString(request, "password");
            if (string.IsNullOrEmpty(username) || username.Length > 512)
            {
                throw new OpException("INVALID_INPUT", "credential username is required");
            }
            if (string.IsNullOrEmpty(password) || password.Length > 1024
                || password.IndexOf('\0') >= 0 || password.IndexOf('\r') >= 0 || password.IndexOf('\n') >= 0)
            {
                throw new OpException("INVALID_INPUT", "credential password is invalid");
            }

            IntPtr existingPtr = IntPtr.Zero;
            if (Native.CredReadW(target, Native.CRED_TYPE_GENERIC, 0, out existingPtr))
            {
                if (existingPtr != IntPtr.Zero)
                {
                    Native.CredFree(existingPtr);
                }
                Dictionary<string, object> existsReply = new Dictionary<string, object>();
                existsReply["staged"] = false;
                existsReply["exists"] = true;
                return existsReply;
            }
            int readErr = Marshal.GetLastWin32Error();
            if (readErr != Native.ERROR_NOT_FOUND)
            {
                throw new OpException("CREDENTIAL_FAILED", "CredReadW failed (win32 error " + readErr + ")");
            }

            byte[] blobBytes = Encoding.Unicode.GetBytes(password);
            IntPtr blobPtr = IntPtr.Zero;
            try
            {
                blobPtr = Marshal.AllocCoTaskMem(blobBytes.Length);
                Marshal.Copy(blobBytes, 0, blobPtr, blobBytes.Length);

                string sessionTag = ValidateOptionalSessionTag(request);
                Native.CREDENTIAL cred = new Native.CREDENTIAL();
                cred.Flags = 0;
                cred.Type = Native.CRED_TYPE_GENERIC;
                cred.TargetName = target;
                cred.Comment = sessionTag != null
                    ? "Temporary VibeControls RDP session credential [" + sessionTag + "]"
                    : "Temporary VibeControls RDP session credential";
                cred.CredentialBlobSize = (uint)blobBytes.Length;
                cred.CredentialBlob = blobPtr;
                cred.Persist = Native.CRED_PERSIST_SESSION;
                cred.AttributeCount = 0;
                cred.Attributes = IntPtr.Zero;
                cred.TargetAlias = null;
                cred.UserName = username;

                if (!Native.CredWriteW(ref cred, 0))
                {
                    int err = Marshal.GetLastWin32Error();
                    throw new OpException("CREDENTIAL_FAILED", "CredWriteW failed (win32 error " + err + ")");
                }
            }
            finally
            {
                Array.Clear(blobBytes, 0, blobBytes.Length);
                if (blobPtr != IntPtr.Zero)
                {
                    Marshal.Copy(blobBytes, 0, blobPtr, blobBytes.Length);
                    Marshal.FreeCoTaskMem(blobPtr);
                }
            }

            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["staged"] = true;
            reply["exists"] = false;
            return reply;
        }

        private static string ValidateOptionalSessionTag(Dictionary<string, object> request)
        {
            if (request == null || !request.ContainsKey("sessionTag") || request["sessionTag"] == null)
            {
                return null;
            }
            string tag = request["sessionTag"] as string;
            if (string.IsNullOrEmpty(tag) || tag.Length > 64)
            {
                throw new OpException("INVALID_INPUT", "credential sessionTag is invalid");
            }
            for (int i = 0; i < tag.Length; i++)
            {
                char ch = tag[i];
                bool ok = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')
                    || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-';
                if (!ok)
                {
                    throw new OpException("INVALID_INPUT", "credential sessionTag contains invalid characters");
                }
            }
            return tag;
        }

        /// <summary>
        /// Delete a temporary RDP credential via Win32 CredDeleteW (advapi32.dll).
        /// Performs a best-effort ownership check via CredReadW Comment before
        /// deleting (note: Win32 CredDeleteW does not offer an atomic compare-and-delete)
        /// so retries and recovery sweeps avoid removing foreign user entries.
        /// Treats ERROR_NOT_FOUND as an idempotent success.
        /// </summary>
        private static Dictionary<string, object> OpCredDelete(Dictionary<string, object> request)
        {
            string target = ValidateCredTarget(request);
            string sessionTag = ValidateOptionalSessionTag(request);
            // M7: Best-effort ownership check via CredReadW before CredDeleteW so retries
            // and recovery sweeps avoid deleting foreign user entries (CredDeleteW is non-atomic).
            IntPtr existingPtr = IntPtr.Zero;
            if (!Native.CredReadW(target, Native.CRED_TYPE_GENERIC, 0, out existingPtr))
            {
                int readErr = Marshal.GetLastWin32Error();
                if (readErr == Native.ERROR_NOT_FOUND)
                {
                    Dictionary<string, object> goneReply = new Dictionary<string, object>();
                    goneReply["deleted"] = false;
                    goneReply["notFound"] = true;
                    return goneReply;
                }
                throw new OpException("CREDENTIAL_FAILED", "CredReadW failed (win32 error " + readErr + ")");
            }
            string comment = null;
            try
            {
                Native.CREDENTIAL existing = (Native.CREDENTIAL)Marshal.PtrToStructure(existingPtr, typeof(Native.CREDENTIAL));
                comment = existing.Comment;
            }
            finally
            {
                if (existingPtr != IntPtr.Zero)
                {
                    Native.CredFree(existingPtr);
                }
            }
            bool owned = !string.IsNullOrEmpty(comment)
                && comment.StartsWith("Temporary VibeControls RDP session credential", StringComparison.Ordinal)
                && (sessionTag == null || comment.IndexOf("[" + sessionTag + "]", StringComparison.Ordinal) >= 0);
            if (!owned)
            {
                Dictionary<string, object> skipReply = new Dictionary<string, object>();
                skipReply["deleted"] = false;
                skipReply["notFound"] = false;
                skipReply["skippedForeign"] = true;
                return skipReply;
            }
            bool deleted = Native.CredDeleteW(target, Native.CRED_TYPE_GENERIC, 0);
            bool notFound = false;
            if (!deleted)
            {
                int err = Marshal.GetLastWin32Error();
                if (err == Native.ERROR_NOT_FOUND)
                {
                    notFound = true;
                }
                else
                {
                    throw new OpException("CREDENTIAL_FAILED", "CredDeleteW failed (win32 error " + err + ")");
                }
            }
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["deleted"] = deleted;
            reply["notFound"] = notFound;
            return reply;
        }

        /// <summary>Refuses a ref or window target that another window covers at its point.</summary>
        private static void RequireUncovered(TargetPoint point)
        {
            if (point.Window == IntPtr.Zero)
            {
                return;
            }
            Native.POINT at;
            at.X = point.X;
            at.Y = point.Y;
            IntPtr hit = Native.WindowFromPoint(at);
            IntPtr top = hit == IntPtr.Zero ? IntPtr.Zero : Native.GetAncestor(hit, Native.GA_ROOT);
            if (top != point.Window)
            {
                // Under an app scope another app's window in the way is that
                // app's refusal, and its title stays on this machine (BOFF-18648).
                RequireWindowInScope(top);
                // v3: a window in the way is an unexpected window, not a missing element.
                throw new OpException(Code("UNEXPECTED_WINDOW", "TARGET_NOT_FOUND"),
                    "another window covers the target; take a new snapshot",
                    Detail("window", Clip(WindowTitle(top), MaxName)));
            }
        }

        // ------------------------------------------------------------------
        // input

        private static void Send(List<Native.INPUT> inputs)
        {
            Send(inputs, false);
        }

        private static void Send(List<Native.INPUT> inputs, bool unexpectedWindowOnBlock)
        {
            if (inputs.Count == 0)
            {
                return;
            }
            Native.INPUT[] batch = inputs.ToArray();
            uint sent = Native.SendInput((uint)batch.Length, batch, Marshal.SizeOf(typeof(Native.INPUT)));
            if (sent != (uint)batch.Length)
            {
                int err = Marshal.GetLastWin32Error();
                if (unexpectedWindowOnBlock)
                {
                    throw new OpException("UNEXPECTED_WINDOW",
                        "Windows blocked bound keystroke delivery (UIPI or secure desktop transition; inserted "
                        + sent + " of " + batch.Length + ", error " + err + ")",
                        Detail("reason", "input_blocked"));
                }
                throw new OpException("DESK_OFFLINE",
                    "Windows accepted only " + sent + " of " + batch.Length
                    + " input events (error " + err
                    + "): the target runs as administrator, the secure desktop is showing, or the input queue is full");
            }
        }

        private static Native.INPUT Mouse(uint flags, int data)
        {
            Native.INPUT input = new Native.INPUT();
            input.type = Native.INPUT_MOUSE;
            input.u.mi.dwFlags = flags;
            input.u.mi.mouseData = unchecked((uint)data);
            return input;
        }

        private static Native.INPUT Key(ushort vk, bool extended, bool up)
        {
            Native.INPUT input = new Native.INPUT();
            input.type = Native.INPUT_KEYBOARD;
            input.u.ki.wVk = vk;
            input.u.ki.wScan = (ushort)Native.MapVirtualKeyW(vk, 0);
            input.u.ki.dwFlags = (extended ? Native.KEYEVENTF_EXTENDEDKEY : 0) | (up ? Native.KEYEVENTF_KEYUP : 0);
            return input;
        }

        private static Native.INPUT Unicode(char unit, bool up)
        {
            Native.INPUT input = new Native.INPUT();
            input.type = Native.INPUT_KEYBOARD;
            input.u.ki.wScan = unit;
            input.u.ki.dwFlags = Native.KEYEVENTF_UNICODE | (up ? Native.KEYEVENTF_KEYUP : 0);
            return input;
        }

        private static void MovePointer(int x, int y)
        {
            if (!Native.SetCursorPos(x, y))
            {
                throw new OpException("DESK_OFFLINE",
                    "Windows did not let the pointer move: the secure desktop may be showing");
            }
        }

        // ------------------------------------------------------------------
        // UI Automation control patterns
        //
        // A ref target is acted on through UI Automation first: the control
        // pattern reaches the element itself, so it works when the window
        // cannot be brought to the front or another window covers it. Only
        // when the element has no pattern that fits, or the pattern refuses,
        // does the action fall back to SendInput at the element's point.

        /// <summary>How long a pattern call may block before the helper moves on.</summary>
        private const int PatternWaitMs = 3000;

        /// <summary>
        /// Runs one pattern call. Some providers do not return from Invoke
        /// until a modal dialog the call opened is closed, so the call runs on
        /// a background thread; when it has not returned in time it was
        /// delivered and the application is busy, which is not an error.
        /// Returns false when the pattern refused, so the caller falls back.
        /// </summary>
        private static bool RunPattern(ThreadStart call)
        {
            Exception failure = null;
            Thread worker = new Thread(delegate ()
            {
                try
                {
                    call();
                }
                catch (Exception ex)
                {
                    failure = ex;
                }
            });
            worker.IsBackground = true;
            worker.Start();
            if (!worker.Join(PatternWaitMs))
            {
                return true;
            }
            if (failure == null)
            {
                return true;
            }
            if (failure is ElementNotAvailableException)
            {
                throw new OpException("TARGET_NOT_FOUND", "the element went away; take a new snapshot");
            }
            if (failure is InvalidOperationException || failure is COMException
                || failure is UnauthorizedAccessException || failure is ArgumentException)
            {
                // Disabled, refused by the provider, or blocked by UIPI: the
                // SendInput fallback reports the real reason.
                return false;
            }
            throw new OpException("DESK_OFFLINE", "UI Automation failed: " + Clip(failure.Message, 120));
        }

        /// <summary>A pattern of the element, or null when it has none (or went away).</summary>
        private static object PatternOf(AutomationElement element, AutomationPattern which)
        {
            object pattern;
            try
            {
                return element.TryGetCurrentPattern(which, out pattern) ? pattern : null;
            }
            catch (ElementNotAvailableException)
            {
                throw new OpException("TARGET_NOT_FOUND", "the element went away; take a new snapshot");
            }
        }

        /// <summary>A left single click through Invoke, Toggle or SelectionItem. False: use SendInput.</summary>
        private static bool TryClickPattern(AutomationElement element)
        {
            InvokePattern invoke = PatternOf(element, InvokePattern.Pattern) as InvokePattern;
            if (invoke != null)
            {
                return RunPattern(delegate () { invoke.Invoke(); });
            }
            TogglePattern toggle = PatternOf(element, TogglePattern.Pattern) as TogglePattern;
            if (toggle != null)
            {
                return RunPattern(delegate () { toggle.Toggle(); });
            }
            SelectionItemPattern item = PatternOf(element, SelectionItemPattern.Pattern) as SelectionItemPattern;
            if (item != null)
            {
                return RunPattern(delegate () { item.Select(); });
            }
            return false;
        }

        /// <summary>
        /// Scrolls the element, or the nearest ancestor that can scroll the
        /// asked directions, through ScrollPattern: one wheel notch is the
        /// system's wheel lines as small increments, or a page. False: use
        /// the wheel.
        /// </summary>
        private static bool TryScrollPattern(AutomationElement element, int notchesX, int notchesY)
        {
            ScrollPattern scroll = null;
            AutomationElement current = element;
            for (int depth = 0; depth < 6 && current != null && scroll == null; depth++)
            {
                // Under an app scope an ancestor another process provides is never used.
                ScrollPattern candidate = ProviderInScope(current) ? PatternOf(current, ScrollPattern.Pattern) as ScrollPattern : null;
                if (candidate != null
                    && (notchesY == 0 || candidate.Current.VerticallyScrollable)
                    && (notchesX == 0 || candidate.Current.HorizontallyScrollable))
                {
                    scroll = candidate;
                    break;
                }
                try
                {
                    current = TreeWalker.ControlViewWalker.GetParent(current);
                }
                catch (ElementNotAvailableException)
                {
                    current = null;
                }
                if (current != null && current == AutomationElement.RootElement)
                {
                    current = null;
                }
            }
            if (scroll == null)
            {
                return false;
            }
            int lines = SystemInformation.MouseWheelScrollLines;
            bool page = lines < 0;
            int steps = page ? 1 : Math.Max(1, lines);
            ScrollAmount forward = page ? ScrollAmount.LargeIncrement : ScrollAmount.SmallIncrement;
            ScrollAmount back = page ? ScrollAmount.LargeDecrement : ScrollAmount.SmallDecrement;
            bool first = true;
            for (int axis = 0; axis < 2; axis++)
            {
                int notches = axis == 0 ? notchesY : notchesX;
                ScrollAmount amount = notches > 0 ? forward : back;
                for (int i = 0; i < Math.Abs(notches) * steps; i++)
                {
                    ScrollPattern target = scroll;
                    bool vertical = axis == 0;
                    bool done = RunPattern(delegate ()
                    {
                        if (vertical)
                        {
                            target.ScrollVertical(amount);
                        }
                        else
                        {
                            target.ScrollHorizontal(amount);
                        }
                    });
                    if (!done)
                    {
                        if (first)
                        {
                            return false; // refused outright: use the wheel
                        }
                        break; // reached the end of this axis
                    }
                    first = false;
                }
            }
            return true;
        }

        private static Dictionary<string, object> Via(string how)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["via"] = how;
            return reply;
        }

        private static Dictionary<string, object> OpClick(Dictionary<string, object> request)
        {
            TargetPoint point = Resolve(GetMap(request, "target"));
            RequireDrivableAt(point);
            bool right = GetString(request, "button") == "right";
            int count = GetInt(request, "count", 1) == 2 ? 2 : 1;
            // A right or double click has no control pattern: it is input.
            if (point.Element != null && !right && count == 1 && TryClickPattern(point.Element))
            {
                return Via("uia");
            }
            RequireUncovered(point);
            // Checked before the pointer moves into it, and again right before the click.
            RequireScopeAt(point.X, point.Y);
            MovePointer(point.X, point.Y);
            // The window that receives the click, checked right before it (BOFF-18648).
            RequirePointerInScope(point.X, point.Y);
            List<Native.INPUT> inputs = new List<Native.INPUT>();
            for (int i = 0; i < count; i++)
            {
                inputs.Add(Mouse(right ? Native.MOUSEEVENTF_RIGHTDOWN : Native.MOUSEEVENTF_LEFTDOWN, 0));
                inputs.Add(Mouse(right ? Native.MOUSEEVENTF_RIGHTUP : Native.MOUSEEVENTF_LEFTUP, 0));
            }
            Send(inputs);
            return Via("input");
        }

        private const int MaxBindingTitle = 1024;

        private struct ExpectedWindowBinding
        {
            public string App;
            public string ProcessName;
            public string WindowTitle;
        }

        private struct VerifiedBoundWindow
        {
            public IntPtr Root;
            public uint Pid;
            public long CreationTime;
        }

        private static bool HasUnsafeDisplayChars(string value)
        {
            if (value == null)
            {
                return false;
            }
            for (int i = 0; i < value.Length; i++)
            {
                int c = value[i];
                if (c < 0x20
                    || (c >= 0x7F && c <= 0x9F)
                    || (c >= 0x200B && c <= 0x200F)
                    || (c >= 0x2028 && c <= 0x202E)
                    || (c >= 0x2060 && c <= 0x2069)
                    || c == 0xFEFF)
                {
                    return true;
                }
            }
            return false;
        }

        private static ExpectedWindowBinding? ParseExpectedWindow(Dictionary<string, object> request)
        {
            if (!request.ContainsKey("expectedWindow"))
            {
                return null;
            }
            object raw = request["expectedWindow"];
            Dictionary<string, object> map = raw as Dictionary<string, object>;
            if (map == null)
            {
                throw new OpException("UNEXPECTED_WINDOW",
                    "expectedWindow must be an object",
                    Detail("reason", "invalid_binding"));
            }
            object rawApp;
            object rawProc;
            string app = (map.TryGetValue("app", out rawApp) && rawApp is string) ? ((string)rawApp).Trim() : "";
            string processName = (map.TryGetValue("processName", out rawProc) && rawProc is string) ? ((string)rawProc).Trim() : "";
            if (app.Length == 0 || app.Length > MaxBindingTitle || HasUnsafeDisplayChars(app)
                || processName.Length == 0 || processName.Length > MaxBindingTitle || HasUnsafeDisplayChars(processName))
            {
                throw new OpException("UNEXPECTED_WINDOW",
                    "expectedWindow requires valid non-empty app and processName",
                    Detail("reason", "invalid_binding"));
            }
            string title = null;
            if (map.ContainsKey("windowTitle"))
            {
                string s = map["windowTitle"] as string;
                if (s == null || s.Length == 0 || s.Length > MaxBindingTitle || HasUnsafeDisplayChars(s))
                {
                    throw new OpException("UNEXPECTED_WINDOW",
                        "expectedWindow.windowTitle is invalid or exceeds maximum length",
                        Detail("reason", "invalid_binding"));
                }
                title = s;
            }
            ExpectedWindowBinding binding;
            binding.App = app;
            binding.ProcessName = processName;
            binding.WindowTitle = title;
            return binding;
        }

        /// <summary>
        /// Reads the exact window title up to MaxBindingTitle without TOCTOU
        /// truncation: allocates space for MaxBindingTitle + 1 chars + NUL so
        /// any title exceeding MaxBindingTitle saturates the sentinel and fails closed.
        /// </summary>
        private static bool TryReadExactWindowTitle(IntPtr hWnd, out string title)
        {
            title = "";
            if (hWnd == IntPtr.Zero || !Native.IsWindow(hWnd))
            {
                return false;
            }
            StringBuilder buf = new StringBuilder(MaxBindingTitle + 2);
            int copied = Native.GetWindowTextW(hWnd, buf, buf.Capacity);
            if (copied >= MaxBindingTitle + 1)
            {
                return false;
            }
            if (copied == 0)
            {
                int len = Native.GetWindowTextLengthW(hWnd);
                if (len > 0)
                {
                    return false;
                }
                title = "";
                return true;
            }
            title = buf.ToString(0, copied);
            return true;
        }

        /// <summary>Verified executable basename from kernel image path, or null on query failure (never fabricated).</summary>
        private static string VerifiedExeFullPath(uint pid)
        {
            if (pid == 0 || pid == ownPid)
            {
                return null;
            }
            IntPtr process = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (process == IntPtr.Zero)
            {
                return null;
            }
            try
            {
                StringBuilder path = new StringBuilder(1024);
                int size = path.Capacity;
                if (!Native.QueryFullProcessImageNameW(process, 0, path, ref size))
                {
                    return null;
                }
                string full = path.ToString();
                return string.IsNullOrEmpty(full) ? null : full;
            }
            finally
            {
                Native.CloseHandle(process);
            }
        }

        private static string VerifiedExeName(uint pid)
        {
            string full = VerifiedExeFullPath(pid);
            if (full == null)
            {
                return null;
            }
            string file = Path.GetFileName(full);
            return string.IsNullOrEmpty(file) ? null : file;
        }

        /// <summary>Process creation timestamp (100ns ticks), or 0 when unavailable (detects PID reuse).</summary>
        private static long ProcessCreationTime(uint pid)
        {
            if (pid == 0 || pid == ownPid)
            {
                return 0;
            }
            IntPtr process = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (process == IntPtr.Zero)
            {
                return 0;
            }
            try
            {
                System.Runtime.InteropServices.ComTypes.FILETIME creation;
                System.Runtime.InteropServices.ComTypes.FILETIME exit;
                System.Runtime.InteropServices.ComTypes.FILETIME kernel;
                System.Runtime.InteropServices.ComTypes.FILETIME user;
                if (!Native.GetProcessTimes(process, out creation, out exit, out kernel, out user))
                {
                    return 0;
                }
                return ((long)creation.dwHighDateTime << 32) | (uint)creation.dwLowDateTime;
            }
            finally
            {
                Native.CloseHandle(process);
            }
        }

        /// <summary>Resolve a UIA element's live owning top-level root HWND via its native handle or raw-view UIA ancestry (M1).</summary>
        private static IntPtr LiveElementRootHwnd(AutomationElement element)
        {
            if (element == null)
            {
                return IntPtr.Zero;
            }
            try
            {
                AutomationElement cursor = element;
                for (int depth = 0; depth < 64 && cursor != null; depth++)
                {
                    int nativeHwnd = cursor.Current.NativeWindowHandle;
                    if (nativeHwnd != 0)
                    {
                        IntPtr h = new IntPtr(nativeHwnd);
                        if (Native.IsWindow(h))
                        {
                            IntPtr root = Native.GetAncestor(h, Native.GA_ROOT);
                            return root != IntPtr.Zero ? root : h;
                        }
                    }
                    cursor = TreeWalker.RawViewWalker.GetParent(cursor);
                }
            }
            catch (Exception)
            {
                return IntPtr.Zero;
            }
            return IntPtr.Zero;
        }

        /// <summary>Verify live UIA FocusedElement matches the targeted element or a descendant within the same verified PID (M1).</summary>
        private static bool FocusedElementMatchesTarget(AutomationElement targetElement, uint expectedPid)
        {
            if (targetElement == null)
            {
                return true;
            }
            try
            {
                AutomationElement focused = AutomationElement.FocusedElement;
                if (focused == null)
                {
                    return false;
                }
                int focusedPid = focused.Current.ProcessId;
                if (focusedPid <= 0 || (uint)focusedPid != expectedPid)
                {
                    return false;
                }
                if (Automation.Compare(focused, targetElement))
                {
                    return true;
                }
                AutomationElement cursor = focused;
                for (int depth = 0; depth < 8 && cursor != null; depth++)
                {
                    cursor = TreeWalker.RawViewWalker.GetParent(cursor);
                    if (cursor != null && Automation.Compare(cursor, targetElement))
                    {
                        return true;
                    }
                }
                return false;
            }
            catch (Exception)
            {
                return false;
            }
        }

        private static bool WindowMatchesExpected(
            ExpectedWindowBinding binding, IntPtr hwnd, bool checkFocusOwner, long expectedCreationTime,
            out VerifiedBoundWindow verified, out string actualApp, out string actualProc, out string actualTitle, out string failReason)
        {
            verified.Root = IntPtr.Zero;
            verified.Pid = 0;
            verified.CreationTime = 0;
            actualApp = "none";
            actualProc = "none";
            actualTitle = "";
            failReason = null;
            string safetyReason;
            if (!CheckBoundDesktopSafety(out safetyReason))
            {
                failReason = safetyReason;
                return false;
            }
            if (hwnd == IntPtr.Zero || !Native.IsWindow(hwnd))
            {
                failReason = "no_window";
                return false;
            }
            IntPtr root = Native.GetAncestor(hwnd, Native.GA_ROOT);
            if (root == IntPtr.Zero)
            {
                root = hwnd;
            }
            uint pid;
            uint threadId = Native.GetWindowThreadProcessId(root, out pid);
            if (pid == 0 || pid == ownPid || threadId == 0)
            {
                failReason = "no_process";
                return false;
            }
            string procName = ProcessNameOfPid(pid);
            string exeFullPath = VerifiedExeFullPath(pid);
            string exeName = exeFullPath != null ? Path.GetFileName(exeFullPath) : null;
            long creationTime = ProcessCreationTime(pid);
            if (procName.Length == 0 || string.IsNullOrEmpty(exeName) || creationTime == 0)
            {
                failReason = "unverifiable_process";
                return false;
            }
            if (expectedCreationTime != 0 && creationTime != expectedCreationTime)
            {
                failReason = "process_changed";
                return false;
            }
            // L1: Only disclose sampled window metadata if no appScope is active or this PID is positively in scope.
            bool inScopeForMeta = appScope == null || PidInScope(pid);
            string title;
            bool exactTitleOk = TryReadExactWindowTitle(root, out title);
            if (binding.WindowTitle != null && !exactTitleOk)
            {
                failReason = "title_unverifiable";
                return false;
            }
            if (inScopeForMeta)
            {
                actualApp = Clip(exeName, MaxName);
                actualProc = Clip(procName, MaxName);
                actualTitle = Clip(title, MaxName);
            }
            else
            {
                actualApp = "";
                actualProc = "";
                actualTitle = "";
            }
            if (string.Equals(procName, "consent", StringComparison.OrdinalIgnoreCase)
                || string.Equals(exeName, "consent.exe", StringComparison.OrdinalIgnoreCase))
            {
                failReason = "secure_desktop";
                return false;
            }
            if (!inScopeForMeta)
            {
                failReason = "out_of_scope";
                return false;
            }
            bool appOk = string.Equals(exeName, binding.App, StringComparison.OrdinalIgnoreCase)
                || (binding.App.IndexOf('.') < 0 && string.Equals(procName, binding.App, StringComparison.OrdinalIgnoreCase));
            bool procOk = string.Equals(procName, binding.ProcessName, StringComparison.OrdinalIgnoreCase)
                || string.Equals(AppName(procName), AppName(binding.ProcessName), StringComparison.OrdinalIgnoreCase);
            bool titleOk = binding.WindowTitle == null || string.Equals(title, binding.WindowTitle, StringComparison.Ordinal);
            if (!appOk || !procOk || !titleOk)
            {
                failReason = "window_mismatch";
                return false;
            }
            if (checkFocusOwner)
            {
                // Fail closed: query thread 0 (the LIVE foreground thread, not a previously
                // sampled threadId) and require coherent active window, focus HWND, ancestry
                // inside `root`, matching owning PID, and unchanged live foreground root.
                Native.GUITHREADINFO info = new Native.GUITHREADINFO();
                info.cbSize = Marshal.SizeOf(typeof(Native.GUITHREADINFO));
                if (!Native.GetGUIThreadInfo(0, ref info))
                {
                    failReason = "focus_unverifiable";
                    return false;
                }
                if (info.hwndActive == IntPtr.Zero || info.hwndFocus == IntPtr.Zero)
                {
                    failReason = "focus_missing";
                    return false;
                }
                IntPtr activeRoot = Native.GetAncestor(info.hwndActive, Native.GA_ROOT);
                if (activeRoot == IntPtr.Zero) activeRoot = info.hwndActive;
                IntPtr focusRoot = Native.GetAncestor(info.hwndFocus, Native.GA_ROOT);
                if (focusRoot == IntPtr.Zero) focusRoot = info.hwndFocus;
                if (activeRoot != root || focusRoot != root)
                {
                    failReason = "focus_ancestry_mismatch";
                    return false;
                }
                uint focusPid;
                Native.GetWindowThreadProcessId(info.hwndFocus, out focusPid);
                if (focusPid == 0 || focusPid != pid)
                {
                    failReason = "focus_process_mismatch";
                    return false;
                }
                if (ForegroundRoot() != root)
                {
                    failReason = "foreground_changed";
                    return false;
                }
            }
            verified.Root = root;
            verified.Pid = pid;
            verified.CreationTime = creationTime;
            return true;
        }

        private static VerifiedBoundWindow RequireExpectedWindow(
            ExpectedWindowBinding binding, IntPtr hwnd, bool checkFocusOwner, long expectedCreationTime, string label)
        {
            VerifiedBoundWindow verified;
            string actualApp;
            string actualProc;
            string actualTitle;
            string reason;
            if (WindowMatchesExpected(binding, hwnd, checkFocusOwner, expectedCreationTime,
                out verified, out actualApp, out actualProc, out actualTitle, out reason))
            {
                return verified;
            }
            Dictionary<string, object> detail = new Dictionary<string, object>();
            detail["reason"] = reason ?? "window_mismatch";
            detail["expectedApp"] = binding.App;
            detail["expectedProcessName"] = binding.ProcessName;
            if (binding.WindowTitle != null)
            {
                detail["expectedWindowTitle"] = Clip(binding.WindowTitle, MaxName);
            }
            if (reason != "out_of_scope" && actualApp.Length > 0)
            {
                detail["actualApp"] = actualApp;
                detail["actualProcessName"] = actualProc;
                detail["actualWindowTitle"] = actualTitle;
            }
            if (reason == "secure_desktop" || reason == "consent_probe_failed")
            {
                throw new OpException("UNEXPECTED_WINDOW",
                    "a UAC prompt or secure desktop is active or could not be ruled out; refusing to type", detail);
            }
            if (reason == "locked" || reason == "lock_probe_failed")
            {
                throw new OpException("DESK_UNAVAILABLE",
                    "the screen is locked or lock state could not be verified; refusing to type", detail);
            }
            if (reason == "out_of_scope")
            {
                throw new OpException("UNEXPECTED_WINDOW",
                    label + " window is outside the approved app scope; refusing to type", detail);
            }
            throw new OpException("UNEXPECTED_WINDOW",
                label + " window (" + Clip(actualApp, 80) + ") does not match expectedWindow (" + Clip(binding.App, 80) + ")",
                detail);
        }

        private static VerifiedBoundWindow WaitForExpectedForeground(
            ExpectedWindowBinding binding, int waitMs, IntPtr expectedRoot, long expectedCreationTime)
        {
            Stopwatch clock = Stopwatch.StartNew();
            for (;;)
            {
                IntPtr front = ForegroundRoot();
                VerifiedBoundWindow verified;
                string actualApp;
                string actualProc;
                string actualTitle;
                string reason;
                bool matched = WindowMatchesExpected(binding, front, true, expectedCreationTime,
                    out verified, out actualApp, out actualProc, out actualTitle, out reason);
                if (matched && (expectedRoot == IntPtr.Zero || verified.Root == expectedRoot))
                {
                    return verified;
                }
                if (reason == "secure_desktop" || reason == "locked" || clock.ElapsedMilliseconds >= waitMs)
                {
                    VerifiedBoundWindow checkedWin = RequireExpectedWindow(binding, front, true, expectedCreationTime, "foreground");
                    if (expectedRoot != IntPtr.Zero && checkedWin.Root != expectedRoot)
                    {
                        Dictionary<string, object> detail = new Dictionary<string, object>();
                        detail["reason"] = "target_window_not_foreground";
                        detail["expectedApp"] = binding.App;
                        detail["expectedProcessName"] = binding.ProcessName;
                        throw new OpException("UNEXPECTED_WINDOW",
                            "the target window did not come to the foreground before typing", detail);
                    }
                    return checkedWin;
                }
                Thread.Sleep(25);
            }
        }

        /// <summary>
        /// Returns the focused child window of the foreground thread when available,
        /// otherwise the foreground window itself (or preferredRoot if valid).
        /// </summary>
        private static IntPtr ActiveInputWindow(IntPtr preferredRoot)
        {
            IntPtr fg = Native.GetForegroundWindow();
            if (fg == IntPtr.Zero)
            {
                return preferredRoot != IntPtr.Zero && Native.IsWindow(preferredRoot) ? preferredRoot : IntPtr.Zero;
            }
            uint unusedPid;
            uint fgThread = Native.GetWindowThreadProcessId(fg, out unusedPid);
            if (fgThread != 0)
            {
                Native.GUITHREADINFO info = new Native.GUITHREADINFO();
                info.cbSize = Marshal.SizeOf(typeof(Native.GUITHREADINFO));
                if (Native.GetGUIThreadInfo(fgThread, ref info)
                    && info.hwndFocus != IntPtr.Zero
                    && Native.IsWindow(info.hwndFocus))
                {
                    return info.hwndFocus;
                }
            }
            return Native.IsWindow(fg) ? fg : IntPtr.Zero;
        }

        /// <summary>
        /// True when hwnd is a non-password child Win32 Edit or RichEdit control
        /// whose WM_GETTEXTLENGTH reflects consumed characters.
        /// </summary>
        private static bool IsTextEditWindow(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero || !Native.IsWindow(hwnd))
            {
                return false;
            }
            long style = Native.Style(hwnd);
            if ((style & Native.WS_CHILD) == 0 || (style & Native.ES_PASSWORD) != 0)
            {
                return false;
            }
            StringBuilder cls = new StringBuilder(128);
            int len = Native.GetClassNameW(hwnd, cls, cls.Capacity);
            if (len <= 0)
            {
                return false;
            }
            string name = cls.ToString();
            return string.Equals(name, "Edit", StringComparison.OrdinalIgnoreCase)
                || name.IndexOf("RichEdit", StringComparison.OrdinalIgnoreCase) >= 0
                || name.IndexOf(".EDIT.", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        /// <summary>
        /// Sends a synchronous Win32 message with SMTO_ABORTIFHUNG after clearing
        /// the thread last-error value so unspecified timeouts never inherit stale
        /// Win32 errors. Returns true on delivery, false when the window handle is
        /// unavailable or on the current thread, and throws on UIPI denial or timeout.
        /// </summary>
        private static bool SendWindowMessageTimeout(
            IntPtr hwnd,
            uint msg,
            bool unexpectedWindowOnBlock,
            out IntPtr result)
        {
            result = IntPtr.Zero;
            if (hwnd == IntPtr.Zero || !Native.IsWindow(hwnd))
            {
                return false;
            }
            uint unusedPid;
            uint targetThread = Native.GetWindowThreadProcessId(hwnd, out unusedPid);
            if (targetThread == 0 || targetThread == Native.GetCurrentThreadId())
            {
                return false;
            }
            // SendMessageTimeoutW does not always set last error on timeout/failure;
            // clear it immediately beforehand so stale errors cannot bypass timeout handling.
            Native.SetLastError(0);
            IntPtr ok = Native.SendMessageTimeoutW(
                hwnd,
                msg,
                IntPtr.Zero,
                IntPtr.Zero,
                Native.SMTO_ABORTIFHUNG,
                TypeDrainTimeoutMs,
                out result);
            if (ok != IntPtr.Zero)
            {
                return true;
            }
            int err = Marshal.GetLastWin32Error();
            if (err == Native.ERROR_ACCESS_DENIED)
            {
                if (unexpectedWindowOnBlock)
                {
                    throw new OpException("UNEXPECTED_WINDOW",
                        "target window rejected message-queue sync while typing (UIPI / elevated window)",
                        Detail("reason", "input_blocked"));
                }
                throw new OpException("DESK_OFFLINE",
                    "Windows blocked message-queue synchronization while typing: the target window may run as administrator");
            }
            if (err == Native.ERROR_INVALID_WINDOW_HANDLE || !Native.IsWindow(hwnd))
            {
                return false;
            }
            if (err == Native.ERROR_TIMEOUT || err == 0)
            {
                if (unexpectedWindowOnBlock)
                {
                    throw new OpException("UNEXPECTED_WINDOW",
                        "target window stopped responding while draining typed input (timed out after "
                        + TypeDrainTimeoutMs + "ms); remaining characters were not sent",
                        Detail("reason", "target_unresponsive"));
                }
                throw new OpException("DESK_OFFLINE",
                    "target window stopped responding while draining typed input (timed out after "
                    + TypeDrainTimeoutMs + "ms); remaining characters were not sent");
            }
            return false;
        }

        private static bool SyncWindowQueue(IntPtr hwnd, bool unexpectedWindowOnBlock)
        {
            IntPtr unused;
            return SendWindowMessageTimeout(hwnd, Native.WM_NULL, unexpectedWindowOnBlock, out unused);
        }

        private static bool TryGetEditTextLength(IntPtr hwnd, bool unexpectedWindowOnBlock, out int length)
        {
            length = -1;
            if (!IsTextEditWindow(hwnd))
            {
                return false;
            }
            IntPtr result;
            if (!SendWindowMessageTimeout(hwnd, Native.WM_GETTEXTLENGTH, unexpectedWindowOnBlock, out result))
            {
                return false;
            }
            long len64 = result.ToInt64();
            if (len64 < 0 || len64 > int.MaxValue)
            {
                return false;
            }
            length = (int)len64;
            return true;
        }

        /// <summary>
        /// Waits for the foreground target window to consume the just-submitted
        /// SendInput chunk so Win32/RDP input queues do not overflow and silently
        /// drop KEYEVENTF_UNICODE events (BOFF-18657). For Edit/RichEdit controls,
        /// observes WM_GETTEXTLENGTH as an explicit input-consumption barrier;
        /// otherwise synchronizes via WM_NULL with SMTO_ABORTIFHUNG and falls back
        /// to a bounded sleep when no foreground window is available.
        /// </summary>
        private static void DrainTypedInputQueue(
            IntPtr preferredRoot,
            IntPtr probeHwnd,
            bool hasBeforeLen,
            int beforeLen,
            int sentChars,
            ref bool lengthProbeSupported,
            bool unexpectedWindowOnBlock,
            int startEpoch)
        {
            if (hasBeforeLen && sentChars > 0 && probeHwnd != IntPtr.Zero)
            {
                int expectedMinLen = beforeLen <= int.MaxValue - sentChars ? beforeLen + sentChars : int.MaxValue;
                int lastLen = beforeLen;
                bool sawChange = false;
                Stopwatch clock = Stopwatch.StartNew();
                long lastProgressMs = 0;
                long hardCapMs = (long)TypeDrainTimeoutMs * 3;
                for (;;)
                {
                    if (InputHooks.RevocationEpoch != startEpoch)
                    {
                        throw new OpException("DESK_OFFLINE", "typing stopped: the kill switch was triggered");
                    }
                    Thread.Sleep(TypeDrainPollMs);
                    int curLen;
                    if (!TryGetEditTextLength(probeHwnd, unexpectedWindowOnBlock, out curLen))
                    {
                        break;
                    }
                    long elapsedMs = clock.ElapsedMilliseconds;
                    if (curLen >= expectedMinLen)
                    {
                        SyncWindowQueue(probeHwnd, unexpectedWindowOnBlock);
                        return;
                    }
                    if (curLen != lastLen)
                    {
                        lastLen = curLen;
                        sawChange = true;
                        lastProgressMs = elapsedMs;
                    }
                    else if (sawChange && elapsedMs - lastProgressMs >= TypeDrainSettleMs)
                    {
                        // Text length changed (e.g. replaced a selection, hit MaxLength, or
                        // single-line edit ignored newline) and has stabilized.
                        SyncWindowQueue(probeHwnd, unexpectedWindowOnBlock);
                        return;
                    }
                    else if (!sawChange && elapsedMs >= TypeDrainNoChangeMs)
                    {
                        // Control did not advance WM_GETTEXTLENGTH (read-only, custom control,
                        // or identical-length replacement); stop polling length for this op.
                        lengthProbeSupported = false;
                        break;
                    }
                    if (elapsedMs - lastProgressMs >= TypeDrainTimeoutMs || elapsedMs >= hardCapMs)
                    {
                        if (unexpectedWindowOnBlock)
                        {
                            throw new OpException("UNEXPECTED_WINDOW",
                                "target window stopped consuming typed input (timed out after "
                                + TypeDrainTimeoutMs + "ms); remaining characters were not sent",
                                Detail("reason", "target_unresponsive"));
                        }
                        throw new OpException("DESK_OFFLINE",
                            "target window stopped consuming typed input (timed out after "
                            + TypeDrainTimeoutMs + "ms); remaining characters were not sent");
                    }
                }
            }

            IntPtr targetHwnd = ActiveInputWindow(preferredRoot);
            if (targetHwnd == IntPtr.Zero)
            {
                Thread.Sleep(TypeDrainFallbackMs);
                return;
            }
            bool syncedBefore = SyncWindowQueue(targetHwnd, unexpectedWindowOnBlock);
            Thread.Sleep(TypeChunkYieldMs);
            IntPtr postHwnd = ActiveInputWindow(preferredRoot);
            bool syncedAfter = postHwnd != IntPtr.Zero && SyncWindowQueue(postHwnd, unexpectedWindowOnBlock);
            if (!syncedBefore && !syncedAfter)
            {
                Thread.Sleep(TypeDrainFallbackMs);
            }
        }

        private static void VerifyTypingGuards(
            uint typingPid,
            ExpectedWindowBinding? expectedBinding,
            VerifiedBoundWindow boundWin,
            AutomationElement targetedElement,
            int startEpoch,
            string phase)
        {
            if (InputHooks.RevocationEpoch != startEpoch)
            {
                throw new OpException("DESK_OFFLINE", "typing stopped: the kill switch was triggered");
            }
            RequireSameFront(typingPid);
            if (expectedBinding.HasValue)
            {
                VerifiedBoundWindow live = RequireExpectedWindow(
                    expectedBinding.Value, ForegroundRoot(), true, boundWin.CreationTime, "foreground");
                if (live.Root != boundWin.Root || live.Pid != boundWin.Pid)
                {
                    throw new OpException("UNEXPECTED_WINDOW",
                        "foreground window changed " + phase + "; stopped",
                        Detail("expectedApp", expectedBinding.Value.App));
                }
                if (targetedElement != null && !FocusedElementMatchesTarget(targetedElement, boundWin.Pid))
                {
                    throw new OpException("UNEXPECTED_WINDOW",
                        "focused control changed " + phase + "; stopped",
                        Detail("reason", "focused_element_mismatch"));
                }
            }
            else
            {
                RequireDrivable(Native.GetForegroundWindow());
            }
            RequireNoHeldModifier();
        }

        private static Dictionary<string, object> OpType(Dictionary<string, object> request)
        {
            string text = GetString(request, "text") ?? "";
            if (request.ContainsKey("target") && !(request["target"] is Dictionary<string, object>))
            {
                throw new OpException("INVALID_INPUT", "type target must be an object");
            }
            Dictionary<string, object> target = GetMap(request, "target");
            ExpectedWindowBinding? expectedBinding = ParseExpectedWindow(request);
            if (expectedBinding.HasValue)
            {
                // Verify desktop/UAC/lock state BEFORE any target resolution or activation side effects (M2).
                string preSafetyReason;
                if (!CheckBoundDesktopSafety(out preSafetyReason))
                {
                    if (preSafetyReason == "locked" || preSafetyReason == "lock_probe_failed")
                    {
                        throw new OpException("DESK_UNAVAILABLE",
                            "the screen is locked or lock state could not be verified; refusing to type",
                            Detail("reason", preSafetyReason));
                    }
                    throw new OpException("UNEXPECTED_WINDOW",
                        "a UAC prompt or secure desktop is active or could not be ruled out; refusing to type",
                        Detail("reason", preSafetyReason));
                }
                // Never allow Resolve(window) to call BringToFront on an app that fails expectedWindow.
                if (target != null && GetString(target, "by") == "window")
                {
                    string targetApp = (GetString(target, "app") ?? "").Trim();
                    string bareTarget = AppName(targetApp);
                    string bareExpectedApp = AppName(expectedBinding.Value.App);
                    string bareExpectedProc = AppName(expectedBinding.Value.ProcessName);
                    if (bareTarget.Length == 0
                        || (!string.Equals(bareTarget, bareExpectedApp, StringComparison.OrdinalIgnoreCase)
                            && !string.Equals(bareTarget, bareExpectedProc, StringComparison.OrdinalIgnoreCase)))
                    {
                        throw new OpException("UNEXPECTED_WINDOW",
                            "window target (" + Clip(targetApp, 80) + ") does not match expectedWindow (" + Clip(expectedBinding.Value.App, 80) + ")",
                            Detail("reason", "target_app_mismatch"));
                    }
                }
            }
            uint targetPid = 0;
            IntPtr targetRoot = IntPtr.Zero;
            long targetCreationTime = 0;
            AutomationElement targetedElement = null;
            if (target != null)
            {
                TargetPoint point = Resolve(target, expectedBinding);
                RequireDrivableAt(point);
                targetedElement = point.Element;
                Native.POINT at;
                at.X = point.X;
                at.Y = point.Y;
                IntPtr resolvedHwnd = point.Window != IntPtr.Zero ? point.Window : Native.WindowFromPoint(at);
                if (resolvedHwnd != IntPtr.Zero)
                {
                    IntPtr root = Native.GetAncestor(resolvedHwnd, Native.GA_ROOT);
                    targetRoot = root != IntPtr.Zero ? root : resolvedHwnd;
                }
                if (expectedBinding.HasValue)
                {
                    VerifiedBoundWindow verifiedTarget = RequireExpectedWindow(expectedBinding.Value, targetRoot, false, 0, "target");
                    targetRoot = verifiedTarget.Root;
                    targetPid = verifiedTarget.Pid;
                    targetCreationTime = verifiedTarget.CreationTime;
                    if (point.Element != null)
                    {
                        try
                        {
                            int elemPid = point.Element.Current.ProcessId;
                            if (elemPid <= 0 || (uint)elemPid != verifiedTarget.Pid)
                            {
                                throw new OpException("UNEXPECTED_WINDOW",
                                    "target element process does not match expectedWindow",
                                    Detail("reason", "element_process_mismatch"));
                            }
                            // M1: Derive the UIA element's LIVE owning top-level HWND before SetFocus.
                            IntPtr liveElementRoot = LiveElementRootHwnd(point.Element);
                            if (liveElementRoot == IntPtr.Zero)
                            {
                                throw new OpException("UNEXPECTED_WINDOW",
                                    "target element live owning window could not be verified",
                                    Detail("reason", "element_window_unverifiable"));
                            }
                            VerifiedBoundWindow liveElemWin = RequireExpectedWindow(
                                expectedBinding.Value, liveElementRoot, false, targetCreationTime, "target");
                            if (liveElemWin.Root != targetRoot || liveElemWin.Pid != verifiedTarget.Pid)
                            {
                                throw new OpException("UNEXPECTED_WINDOW",
                                    "target element live owning window does not match verified expectedWindow",
                                    Detail("reason", "element_window_mismatch"));
                            }
                        }
                        catch (OpException)
                        {
                            throw;
                        }
                        catch (Exception)
                        {
                            throw new OpException("UNEXPECTED_WINDOW",
                                "target element identity could not be verified against expectedWindow",
                                Detail("reason", "element_unverifiable"));
                        }
                    }
                }
                else if (appScope != null)
                {
                    targetPid = targetRoot != IntPtr.Zero ? RootPid(targetRoot) : 0;
                }
                bool focused = false;
                if (point.Element != null)
                {
                    try
                    {
                        point.Element.SetFocus();
                        focused = true;
                    }
                    catch (InvalidOperationException)
                    {
                        // Not focusable through UI Automation: click it instead.
                    }
                }
                if (!focused)
                {
                    RequireUncovered(point);
                    RequireScopeAt(point.X, point.Y);
                    MovePointer(point.X, point.Y);
                    RequirePointerInScope(point.X, point.Y);
                    if (expectedBinding.HasValue)
                    {
                        // Verify live cursor position, recipient window/child PID, and absence of foreign capture.
                        Native.POINT cursor;
                        if (!Native.GetCursorPos(out cursor) || cursor.X != point.X || cursor.Y != point.Y)
                        {
                            throw new OpException("UNEXPECTED_WINDOW",
                                "pointer did not reach verified target before bound click",
                                Detail("reason", "cursor_mismatch"));
                        }
                        IntPtr hit = Native.WindowFromPoint(cursor);
                        uint hitPid;
                        Native.GetWindowThreadProcessId(hit, out hitPid);
                        VerifiedBoundWindow liveHit = RequireExpectedWindow(expectedBinding.Value, hit, false, targetCreationTime, "target");
                        if (liveHit.Root != targetRoot || hitPid != liveHit.Pid)
                        {
                            throw new OpException("UNEXPECTED_WINDOW",
                                "window under pointer does not match expectedWindow before bound click",
                                Detail("reason", "pointer_window_mismatch"));
                        }
                        Native.GUITHREADINFO capInfo = new Native.GUITHREADINFO();
                        capInfo.cbSize = Marshal.SizeOf(typeof(Native.GUITHREADINFO));
                        if (!Native.GetGUIThreadInfo(0, ref capInfo))
                        {
                            throw new OpException("UNEXPECTED_WINDOW",
                                "live mouse capture state could not be verified; refusing bound click",
                                Detail("reason", "capture_unverifiable"));
                        }
                        if (capInfo.hwndCapture != IntPtr.Zero)
                        {
                            IntPtr capRoot = Native.GetAncestor(capInfo.hwndCapture, Native.GA_ROOT);
                            uint capPid;
                            Native.GetWindowThreadProcessId(capInfo.hwndCapture, out capPid);
                            if (capRoot == IntPtr.Zero || capRoot != targetRoot || capPid == 0 || capPid != liveHit.Pid)
                            {
                                throw new OpException("UNEXPECTED_WINDOW",
                                    "another window holds mouse capture; refusing bound click",
                                    Detail("reason", "mouse_capture"));
                            }
                        }
                    }
                    List<Native.INPUT> click = new List<Native.INPUT>();
                    click.Add(Mouse(Native.MOUSEEVENTF_LEFTDOWN, 0));
                    click.Add(Mouse(Native.MOUSEEVENTF_LEFTUP, 0));
                    Send(click, expectedBinding.HasValue);
                }
            }
            // With an app scope the keystrokes go only to the approved app in
            // front, and stop when that app changes (BOFF-18648). After a
            // click the focus may take a moment to move.
            uint typingPid = RequireFrontInScope(target != null ? ScopeFocusWaitMs : 0, targetPid);
            VerifiedBoundWindow boundWin = new VerifiedBoundWindow();
            if (expectedBinding.HasValue)
            {
                boundWin = WaitForExpectedForeground(expectedBinding.Value, target != null ? ScopeFocusWaitMs : 0, targetRoot, targetCreationTime);
                // M1: Confirm the targeted UIA control itself (not a sibling control) received focus.
                if (targetedElement != null && !FocusedElementMatchesTarget(targetedElement, boundWin.Pid))
                {
                    throw new OpException("UNEXPECTED_WINDOW",
                        "targeted control did not receive focus before bound typing",
                        Detail("reason", "focused_element_mismatch"));
                }
            }
            RequireNoHeldModifier();
            int startEpoch = InputHooks.RevocationEpoch;
            // Never probe WM_GETTEXTLENGTH on password/secret controls.
            bool allowLengthProbe = true;
            if (targetedElement != null)
            {
                try
                {
                    if (targetedElement.Current.IsPassword || SecretName.IsMatch(targetedElement.Current.Name ?? ""))
                    {
                        allowLengthProbe = false;
                    }
                }
                catch (Exception)
                {
                    allowLengthProbe = false;
                }
            }
            bool lengthProbeSupported = allowLengthProbe;
            // For bound typing, verify foreground + focus + process identity before every single keystroke.
            int chunk = expectedBinding.HasValue ? 1 : (appScope != null ? ScopedTypeChunk : TypeChunk);
            // The keystrokes go to the window in front, whatever was focused.
            RequireDrivable(Native.GetForegroundWindow());
            IntPtr drainRoot = expectedBinding.HasValue ? boundWin.Root : targetRoot;
            List<Native.INPUT> inputs = new List<Native.INPUT>();
            int sentUnitsSinceDrain = 0;
            IntPtr windowProbeHwnd = IntPtr.Zero;
            int windowBeforeLen = -1;
            bool windowHasBeforeLen = false;
            for (int i = 0; i < text.Length; i++)
            {
                char unit = text[i];
                if (unit == '\n')
                {
                    inputs.Add(Key(0x0D, false, false));
                    inputs.Add(Key(0x0D, false, true));
                }
                else if (unit == '\t')
                {
                    inputs.Add(Key(0x09, false, false));
                    inputs.Add(Key(0x09, false, true));
                }
                else if (unit >= 0x20 && unit != 0x7F)
                {
                    inputs.Add(Unicode(unit, false));
                    inputs.Add(Unicode(unit, true));
                }
                bool splitSurrogate = char.IsHighSurrogate(unit)
                    && i + 1 < text.Length
                    && char.IsLowSurrogate(text[i + 1]);
                if (inputs.Count >= chunk * 2 && !splitSurrogate)
                {
                    VerifyTypingGuards(typingPid, expectedBinding, boundWin, targetedElement, startEpoch, "while typing");
                    if (sentUnitsSinceDrain == 0 && lengthProbeSupported)
                    {
                        windowProbeHwnd = ActiveInputWindow(drainRoot);
                        windowHasBeforeLen = TryGetEditTextLength(windowProbeHwnd, expectedBinding.HasValue, out windowBeforeLen);
                        // Recheck guards immediately before SendInput because SendMessageTimeoutW may block.
                        VerifyTypingGuards(typingPid, expectedBinding, boundWin, targetedElement, startEpoch, "while typing");
                    }
                    Send(inputs, expectedBinding.HasValue);
                    sentUnitsSinceDrain += inputs.Count / 2;
                    inputs.Clear();
                    if (!expectedBinding.HasValue || sentUnitsSinceDrain >= TypeChunk)
                    {
                        DrainTypedInputQueue(
                            drainRoot,
                            windowProbeHwnd,
                            windowHasBeforeLen,
                            windowBeforeLen,
                            sentUnitsSinceDrain,
                            ref lengthProbeSupported,
                            expectedBinding.HasValue,
                            startEpoch);
                        sentUnitsSinceDrain = 0;
                        windowProbeHwnd = IntPtr.Zero;
                        windowBeforeLen = -1;
                        windowHasBeforeLen = false;
                    }
                }
            }
            if (inputs.Count > 0)
            {
                VerifyTypingGuards(typingPid, expectedBinding, boundWin, targetedElement, startEpoch, "before typing completed");
                if (sentUnitsSinceDrain == 0 && lengthProbeSupported)
                {
                    windowProbeHwnd = ActiveInputWindow(drainRoot);
                    windowHasBeforeLen = TryGetEditTextLength(windowProbeHwnd, expectedBinding.HasValue, out windowBeforeLen);
                    // Recheck guards immediately before SendInput because SendMessageTimeoutW may block.
                    VerifyTypingGuards(typingPid, expectedBinding, boundWin, targetedElement, startEpoch, "before typing completed");
                }
                Send(inputs, expectedBinding.HasValue);
                sentUnitsSinceDrain += inputs.Count / 2;
                inputs.Clear();
            }
            if (sentUnitsSinceDrain > 0)
            {
                DrainTypedInputQueue(
                    drainRoot,
                    windowProbeHwnd,
                    windowHasBeforeLen,
                    windowBeforeLen,
                    sentUnitsSinceDrain,
                    ref lengthProbeSupported,
                    expectedBinding.HasValue,
                    startEpoch);
            }
            return new Dictionary<string, object>();
        }

        private static Dictionary<string, object> OpKey(Dictionary<string, object> request)
        {
            IList combos = GetList(request, "combos");
            if (combos == null || combos.Count == 0)
            {
                throw new OpException("TARGET_NOT_FOUND", "no keys were given");
            }
            IList labels = GetList(request, "labels");
            // Resolve every combo before anything is pressed. With an app
            // scope a system shortcut is refused here, so nothing of the
            // action is pressed (BOFF-18648).
            List<List<Native.INPUT>> presses = new List<List<Native.INPUT>>();
            for (int c = 0; c < combos.Count; c++)
            {
                IList combo = combos[c] as IList;
                if (combo == null || combo.Count == 0)
                {
                    throw new OpException("TARGET_NOT_FOUND", "an empty key combination was given");
                }
                List<Native.INPUT> press = ComboInputs(combo);
                string label = labels != null && c < labels.Count && labels[c] is string
                    ? (string)labels[c]
                    : "combination " + (c + 1).ToString(System.Globalization.CultureInfo.InvariantCulture);
                RequireNoSystemChord(press, label);
                presses.Add(press);
            }
            uint frontPid = RequireFrontInScope(0);
            RequireDrivable(Native.GetForegroundWindow());
            for (int c = 0; c < presses.Count; c++)
            {
                RequireSameFront(frontPid);
                // Again right before the keys go out, with the keys held now.
                RequireNoSystemChord(presses[c], labels != null && c < labels.Count && labels[c] is string
                    ? (string)labels[c]
                    : "combination " + (c + 1).ToString(System.Globalization.CultureInfo.InvariantCulture));
                Send(presses[c]);
            }
            return new Dictionary<string, object>();
        }

        /// <summary>Downs for the held keys, a down and up for the last key, ups in reverse.</summary>
        private static List<Native.INPUT> ComboInputs(IList combo)
        {
            List<KeyValuePair<ushort, bool>> held = new List<KeyValuePair<ushort, bool>>();
            List<Native.INPUT> inputs = new List<Native.INPUT>();
            for (int i = 0; i < combo.Count; i++)
            {
                Dictionary<string, object> stroke = combo[i] as Dictionary<string, object>;
                if (stroke == null)
                {
                    throw new OpException("TARGET_NOT_FOUND", "malformed key");
                }
                bool last = i == combo.Count - 1;
                string character = GetString(stroke, "char");
                List<KeyValuePair<ushort, bool>> keys = new List<KeyValuePair<ushort, bool>>();
                if (character != null)
                {
                    if (character.Length != 1)
                    {
                        // A character outside the Basic Multilingual Plane has no key.
                        if (combo.Count == 1 && character.Length == 2 && char.IsSurrogatePair(character, 0))
                        {
                            inputs.Add(Unicode(character[0], false));
                            inputs.Add(Unicode(character[1], false));
                            inputs.Add(Unicode(character[0], true));
                            inputs.Add(Unicode(character[1], true));
                            continue;
                        }
                        throw new OpException("TARGET_NOT_FOUND", "malformed key");
                    }
                    short scan = Native.VkKeyScanW(character[0]);
                    if (scan == -1)
                    {
                        if (combo.Count == 1)
                        {
                            inputs.Add(Unicode(character[0], false));
                            inputs.Add(Unicode(character[0], true));
                            continue;
                        }
                        throw new OpException("TARGET_NOT_FOUND",
                            "the key " + Clip(character, 4) + " is not on this keyboard layout");
                    }
                    int shiftState = (scan >> 8) & 0xFF;
                    if (appScope != null && combo.Count == 1 && (shiftState & 6) != 0)
                    {
                        // An AltGr (Ctrl+Alt) or Ctrl character on this layout:
                        // under an app scope it is typed as the character
                        // itself, so no Ctrl+Alt chord reaches Windows, where
                        // it could fire a shortcut-key hotkey (BOFF-18648).
                        inputs.Add(Unicode(character[0], false));
                        inputs.Add(Unicode(character[0], true));
                        continue;
                    }
                    if ((shiftState & 1) != 0) keys.Add(new KeyValuePair<ushort, bool>(0xA0, false));
                    if ((shiftState & 2) != 0) keys.Add(new KeyValuePair<ushort, bool>(0xA2, false));
                    if ((shiftState & 4) != 0) keys.Add(new KeyValuePair<ushort, bool>(0xA4, false));
                    keys.Add(new KeyValuePair<ushort, bool>((ushort)(scan & 0xFF), false));
                }
                else
                {
                    int vk = GetInt(stroke, "vk", -1);
                    if (vk <= 0 || vk > 0xFE)
                    {
                        throw new OpException("TARGET_NOT_FOUND", "malformed key");
                    }
                    object ext;
                    bool extended = stroke.TryGetValue("ext", out ext) && ext is bool && (bool)ext;
                    keys.Add(new KeyValuePair<ushort, bool>((ushort)vk, extended));
                }
                if (last)
                {
                    // Layout modifiers of the last key are held around it only.
                    for (int k = 0; k < keys.Count - 1; k++)
                    {
                        inputs.Add(Key(keys[k].Key, keys[k].Value, false));
                    }
                    KeyValuePair<ushort, bool> final = keys[keys.Count - 1];
                    inputs.Add(Key(final.Key, final.Value, false));
                    inputs.Add(Key(final.Key, final.Value, true));
                    for (int k = keys.Count - 2; k >= 0; k--)
                    {
                        inputs.Add(Key(keys[k].Key, keys[k].Value, true));
                    }
                }
                else
                {
                    foreach (KeyValuePair<ushort, bool> key in keys)
                    {
                        inputs.Add(Key(key.Key, key.Value, false));
                        held.Add(key);
                    }
                }
            }
            for (int k = held.Count - 1; k >= 0; k--)
            {
                inputs.Add(Key(held[k].Key, held[k].Value, true));
            }
            return inputs;
        }

        private static Dictionary<string, object> OpScroll(Dictionary<string, object> request)
        {
            Dictionary<string, object> target = GetMap(request, "target");
            int notchesX = Math.Max(-MaxNotches, Math.Min(MaxNotches, GetInt(request, "notchesX", 0)));
            int notchesY = Math.Max(-MaxNotches, Math.Min(MaxNotches, GetInt(request, "notchesY", 0)));
            // Windows can route the wheel to the focused window instead of
            // the one under the pointer, so under an app scope the app in
            // front must be approved too (BOFF-18648).
            RequireFrontInScope(0);
            if (target != null)
            {
                TargetPoint point = Resolve(target);
                RequireDrivableAt(point);
                if (point.Element != null && (notchesX != 0 || notchesY != 0)
                    && TryScrollPattern(point.Element, notchesX, notchesY))
                {
                    return Via("uia");
                }
                RequireUncovered(point);
                RequireScopeAt(point.X, point.Y);
                MovePointer(point.X, point.Y);
                RequirePointerInScope(point.X, point.Y);
            }
            else
            {
                Native.POINT cursor;
                if (Native.GetCursorPos(out cursor))
                {
                    RequirePointerInScope(cursor.X, cursor.Y);
                    RequireDrivable(Native.WindowFromPoint(cursor));
                }
                else if (appScope != null)
                {
                    throw NotOnAllowList("none");
                }
            }
            List<Native.INPUT> inputs = new List<Native.INPUT>();
            // A positive wheel delta scrolls up, so "down" is negative.
            for (int i = 0; i < Math.Abs(notchesY); i++)
            {
                inputs.Add(Mouse(Native.MOUSEEVENTF_WHEEL, notchesY > 0 ? -Native.WHEEL_DELTA : Native.WHEEL_DELTA));
            }
            for (int i = 0; i < Math.Abs(notchesX); i++)
            {
                inputs.Add(Mouse(Native.MOUSEEVENTF_HWHEEL, notchesX > 0 ? Native.WHEEL_DELTA : -Native.WHEEL_DELTA));
            }
            RequireFrontInScope(0);
            // Windows can send the wheel to the keyboard focus, so its owner counts too.
            RequireInputOwnersInScope(true);
            Send(inputs);
            return Via("input");
        }

        private static Dictionary<string, object> OpFocusWindow(Dictionary<string, object> request)
        {
            RequireAppNameInScope(GetString(request, "app"));
            WindowInfo window = FindWindow(GetString(request, "app"), GetString(request, "title"));
            RequireWindowInScope(window.Handle);
            if (!BringToFront(window.Handle))
            {
                throw new OpException("DESK_OFFLINE", "Windows did not let the window come to the front");
            }
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["title"] = Clip(WindowTitle(window.Handle), MaxName);
            return reply;
        }

        // ------------------------------------------------------------------
        // Desk contract v3 (BOFF-18560; fluidgrids-specs
        // product/specs/rpa/contracts/desk-contract-v3.md)
        //
        // Every operation below is sent with "v3": true. Targets add
        // `selector` (platform "uia") and `text` (source "accessibility") to
        // ref, point and window. A target resolves to exactly one element or
        // the request is refused TARGET_NOT_FOUND with detail.matches (and up
        // to five candidates); nothing is acted on. Bounds are pixels of the
        // screenshot, like every other coordinate on this desk.
        //
        // Selector semantics: `app` and `window` pick top-level windows; each
        // path node is a direct child, in the UI Automation control view, of
        // the element the previous node matched (the first node: of the
        // window), with exact matching on role (the ControlType name, such as
        // "Button"; spaces and case in the role are ignored), name,
        // automationId and className. `index` picks one of the siblings that
        // match the node's other conditions, in tree order.

        private const int MaxMatches = 50;
        private const int MaxCandidates = 5;
        private const int MaxSelectorPath = 32;
        private const int MaxSelectorString = 256;
        private const int MaxMatchName = 1024;
        private const int MaxMatchValue = 1000;
        private const int MaxChildren = 2000;
        /// <summary>Elements kept between path nodes while a selector resolves.</summary>
        private const int MaxFrontier = 1000;
        private const int MaxListWindows = 200;
        private const int MaxTreeNodes = 5000;
        private const int DefaultTreeNodes = 2000;
        private const int MaxTreeDepth = 64;
        /// <summary>
        /// Longest a tree snapshot walks before it answers `truncated`. Kept
        /// short: requests queue behind it, and the backend gives up on a
        /// helper that stops answering for a few seconds.
        /// </summary>
        private const int TreeBudgetMs = 3000;
        private const int MaxHighlightMs = 3000;
        private const int DefaultHighlightMs = 1000;
        private const int MaxArgs = 16;
        private const int MaxArgChars = 1024;
        private const int MaxSetValue = 10000;
        private const int CloseWaitMs = 1000;
        /// <summary>How long one open_app or launch_windows request looks for the new window.</summary>
        private const int LaunchLookMs = 750;
        private const int MaxLaunches = 8;

        /// <summary>True while a contract v3 request is handled: v3 codes and error.detail.</summary>
        private static bool v3;

        private static string Code(string v3Code, string v2Code)
        {
            return v3 ? v3Code : v2Code;
        }

        /// <summary>
        /// Programs that run commands or other programs from their arguments.
        /// `open_app` refuses them, so it can never stand in for the `shell`
        /// action, which needs allowShell (document 26 DR5b).
        /// </summary>
        private static readonly HashSet<string> CommandRunners = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "cmd", "powershell", "powershell_ise", "pwsh", "wt", "windowsterminal", "conhost", "openconsole",
            "bash", "sh", "wsl", "wslhost", "wscript", "cscript", "mshta", "rundll32", "regsvr32", "msiexec",
            "wmic", "certutil", "bitsadmin", "schtasks", "at", "reg", "regedit", "regedt32", "explorer",
            "control", "mmc", "msbuild", "installutil", "regasm", "regsvcs", "forfiles", "pcalua", "hh",
            "cmstp", "odbcconf", "msdt", "python", "pythonw", "py", "pyw", "node", "bun", "deno", "perl",
            "ruby", "java", "javaw", "runas", "sc", "net", "net1", "netsh", "taskkill", "curl", "ftp",
            "ssh", "scp", "sftp", "tar", "expand", "extrac32", "makecab", "winrm", "winrs", "psexec",
            "vibe", "vibecontrols", "presentationhost", "infdefaultinstall", "scriptrunner",
            "syncappvpublishingserver", "appvlp", "pcwrun", "mavinject", "dfsvc", "ieexec", "msxsl",
            "wsreset", "launch-vsdevshell", "devenv", "code", "cursor"
        };

        /// <summary>The desktop and taskbar windows of the shell: never closed or resized.</summary>
        private static readonly HashSet<string> ShellClasses = new HashSet<string>(StringComparer.Ordinal)
        {
            "Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd"
        };

        /// <summary>Properties `get` with what "attributes" (and snapshot `attributes`) may read.</summary>
        private static readonly Dictionary<string, AutomationProperty> AttributeProperties = new Dictionary<string, AutomationProperty>
        {
            { "name", AutomationElement.NameProperty },
            { "automationId", AutomationElement.AutomationIdProperty },
            { "className", AutomationElement.ClassNameProperty },
            { "frameworkId", AutomationElement.FrameworkIdProperty },
            { "helpText", AutomationElement.HelpTextProperty },
            { "localizedControlType", AutomationElement.LocalizedControlTypeProperty },
            { "itemStatus", AutomationElement.ItemStatusProperty },
            { "itemType", AutomationElement.ItemTypeProperty },
            { "acceleratorKey", AutomationElement.AcceleratorKeyProperty },
            { "accessKey", AutomationElement.AccessKeyProperty }
        };

        private static Dictionary<string, ControlType> controlTypes;

        /// <summary>"Button" for ControlType.Button.</summary>
        private static string ControlTypeName(ControlType type)
        {
            if (type == null)
            {
                return "";
            }
            string name = type.ProgrammaticName ?? "";
            int dot = name.LastIndexOf('.');
            return dot >= 0 ? name.Substring(dot + 1) : name;
        }

        private static string RoleKey(string role)
        {
            return Regex.Replace(role ?? "", @"[\s_-]", "").ToLowerInvariant();
        }

        /// <summary>The ControlType a selector role names, or null.</summary>
        private static ControlType ControlTypeFor(string role)
        {
            if (controlTypes == null)
            {
                Dictionary<string, ControlType> map = new Dictionary<string, ControlType>();
                foreach (System.Reflection.FieldInfo field in typeof(ControlType).GetFields(
                    System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Static))
                {
                    ControlType type = field.GetValue(null) as ControlType;
                    if (type != null)
                    {
                        map[RoleKey(ControlTypeName(type))] = type;
                    }
                }
                controlTypes = map;
            }
            ControlType found;
            return controlTypes.TryGetValue(RoleKey(role), out found) ? found : null;
        }

        private static string Cut(string value, int limit)
        {
            if (value == null)
            {
                return "";
            }
            return value.Length <= limit ? value : value.Substring(0, limit);
        }

        private static bool WildcardMatch(string pattern, string value)
        {
            string regex = "^" + Regex.Escape(pattern).Replace("\\*", ".*").Replace("\\?", ".") + "$";
            try
            {
                return Regex.IsMatch(value ?? "", regex, RegexOptions.Singleline | RegexOptions.CultureInvariant,
                    TimeSpan.FromMilliseconds(200));
            }
            catch (RegexMatchTimeoutException)
            {
                return false;
            }
        }

        private static string WindowClass(IntPtr hWnd)
        {
            StringBuilder name = new StringBuilder(257);
            int length = Native.GetClassNameW(hWnd, name, name.Capacity);
            return length > 0 ? name.ToString() : "";
        }

        /// <summary>The executable's file name ("notepad.exe"), or the process name with ".exe".</summary>
        private static string ExeName(uint pid, string processName)
        {
            IntPtr process = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (process != IntPtr.Zero)
            {
                try
                {
                    StringBuilder path = new StringBuilder(1024);
                    int size = path.Capacity;
                    if (Native.QueryFullProcessImageNameW(process, 0, path, ref size))
                    {
                        return Path.GetFileName(path.ToString());
                    }
                }
                finally
                {
                    Native.CloseHandle(process);
                }
            }
            return (processName ?? "") + ".exe";
        }

        private static bool AppMatches(string wanted, WindowInfo window)
        {
            string name = AppName(wanted);
            return name.Length > 0 && string.Equals(window.App, name, StringComparison.OrdinalIgnoreCase);
        }

        private static Dictionary<string, object> BoundsOf(Rectangle box)
        {
            Rectangle screen = SystemInformation.VirtualScreen;
            Dictionary<string, object> bounds = new Dictionary<string, object>();
            if (box.Width <= 0 || box.Height <= 0)
            {
                bounds["x"] = 0;
                bounds["y"] = 0;
                bounds["w"] = 0;
                bounds["h"] = 0;
                return bounds;
            }
            bounds["x"] = box.X - screen.Left;
            bounds["y"] = box.Y - screen.Top;
            bounds["w"] = box.Width;
            bounds["h"] = box.Height;
            return bounds;
        }

        /// <summary>A region in screenshot pixels as screen coordinates, or Rectangle.Empty.</summary>
        private static Rectangle RegionOf(Dictionary<string, object> region)
        {
            if (region == null)
            {
                return Rectangle.Empty;
            }
            Rectangle screen = SystemInformation.VirtualScreen;
            return new Rectangle(GetInt(region, "x", 0) + screen.Left, GetInt(region, "y", 0) + screen.Top,
                Math.Max(0, GetInt(region, "w", 0)), Math.Max(0, GetInt(region, "h", 0)));
        }

        private static Dictionary<string, object> WindowOf(WindowInfo window, IntPtr foreground)
        {
            Dictionary<string, object> entry = new Dictionary<string, object>();
            entry["app"] = Cut(ExeName(window.Pid, window.App), MaxMatchName);
            entry["title"] = Cut(window.Title, MaxMatchName);
            entry["processName"] = Cut(window.App, MaxMatchName);
            entry["pid"] = (long)window.Pid;
            Native.RECT rect;
            Rectangle box = Native.GetWindowRect(window.Handle, out rect)
                ? Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom)
                : window.Bounds;
            entry["bounds"] = BoundsOf(box);
            entry["state"] = Native.IsIconic(window.Handle) ? "minimized"
                : Native.IsZoomed(window.Handle) ? "maximized" : "normal";
            entry["focused"] = window.Handle == foreground;
            return entry;
        }

        private static IntPtr ForegroundRoot()
        {
            IntPtr front = Native.GetForegroundWindow();
            if (front == IntPtr.Zero)
            {
                return IntPtr.Zero;
            }
            IntPtr root = Native.GetAncestor(front, Native.GA_ROOT);
            return root == IntPtr.Zero ? front : root;
        }

        /// <summary>Titled, non-tool windows of an app (title: case-insensitive substring), front to back.</summary>
        private static List<WindowInfo> AppWindows(string app, string title, bool skipShell)
        {
            List<WindowInfo> found = new List<WindowInfo>();
            foreach (WindowInfo window in TopLevelWindows())
            {
                if (window.Title.Length == 0 || window.Tool || !AppMatches(app, window) || !PidInScope(window.Pid))
                {
                    continue;
                }
                if (title != null && window.Title.IndexOf(title, StringComparison.OrdinalIgnoreCase) < 0)
                {
                    continue;
                }
                if (skipShell && ShellClasses.Contains(WindowClass(window.Handle)))
                {
                    continue;
                }
                found.Add(window);
            }
            return found;
        }

        // ------------------------------------------------------------------
        // v3 targets

        private static CacheRequest MatchCache()
        {
            CacheRequest cache = new CacheRequest();
            cache.Add(AutomationElement.NameProperty);
            cache.Add(AutomationElement.ControlTypeProperty);
            cache.Add(AutomationElement.AutomationIdProperty);
            cache.Add(AutomationElement.ClassNameProperty);
            cache.Add(AutomationElement.BoundingRectangleProperty);
            cache.Add(AutomationElement.IsEnabledProperty);
            cache.Add(AutomationElement.IsOffscreenProperty);
            cache.Add(AutomationElement.IsPasswordProperty);
            cache.Add(AutomationElement.HasKeyboardFocusProperty);
            cache.Add(AutomationElement.ProcessIdProperty);
            return cache;
        }

        /// <summary>The process that provides an element (cached when the cache has it), 0 when unknown.</summary>
        private static uint ElementPid(AutomationElement element)
        {
            try
            {
                object value = element.GetCachedPropertyValue(AutomationElement.ProcessIdProperty, true);
                if (value is int)
                {
                    return (uint)(int)value;
                }
                return (uint)element.Current.ProcessId;
            }
            catch (InvalidOperationException)
            {
                return (uint)element.Current.ProcessId;
            }
        }

        /// <summary>The element with the match properties cached.</summary>
        private static AutomationElement Cached(AutomationElement element)
        {
            return element.GetUpdatedCache(MatchCache());
        }

        private static ControlType CachedControlType(AutomationElement element)
        {
            return element.GetCachedPropertyValue(AutomationElement.ControlTypeProperty, true) as ControlType;
        }

        /// <summary>The control-view children of an element, with the match properties cached.</summary>
        private static List<AutomationElement> ControlChildren(AutomationElement parent, CacheRequest cache)
        {
            List<AutomationElement> children = new List<AutomationElement>();
            TreeWalker walker = TreeWalker.ControlViewWalker;
            AutomationElement child = walker.GetFirstChild(parent, cache);
            while (child != null && children.Count < MaxChildren)
            {
                children.Add(child);
                child = walker.GetNextSibling(child, cache);
            }
            return children;
        }

        private static bool NodeMatches(AutomationElement element, Dictionary<string, object> node)
        {
            string role = GetString(node, "role");
            if (role == null || RoleKey(ControlTypeName(CachedControlType(element))) != RoleKey(role))
            {
                return false;
            }
            string name = GetString(node, "name");
            if (name != null && !string.Equals(CachedString(element, AutomationElement.NameProperty), name, StringComparison.Ordinal))
            {
                return false;
            }
            string id = GetString(node, "automationId");
            if (id != null && !string.Equals(CachedString(element, AutomationElement.AutomationIdProperty), id, StringComparison.Ordinal))
            {
                return false;
            }
            string className = GetString(node, "className");
            return className == null
                || string.Equals(CachedString(element, AutomationElement.ClassNameProperty), className, StringComparison.Ordinal);
        }

        private static RefEntry Entry(AutomationElement element, IntPtr window)
        {
            RefEntry entry = new RefEntry();
            entry.Element = element;
            entry.Window = window;
            return entry;
        }

        private static OpException MalformedTarget(string why)
        {
            return new OpException("UNSUPPORTED_ON_DESK", "malformed target: " + why);
        }

        /// <summary>The windows a selector's `app` and `window` pick, front to back.</summary>
        private static List<WindowInfo> SelectorWindows(Dictionary<string, object> selector)
        {
            string app = GetString(selector, "app");
            Dictionary<string, object> scope = GetMap(selector, "window");
            string title = scope == null ? null : GetString(scope, "title");
            bool wildcard = scope != null && GetString(scope, "titleMatch") == "wildcard";
            string windowClass = scope == null ? null : GetString(scope, "class");
            string processName = scope == null ? null : GetString(scope, "processName");
            // With an app scope a named app must be approved, and only
            // approved apps' windows are searched (BOFF-18648).
            if (app != null)
            {
                RequireAppNameInScope(app);
            }
            if (processName != null)
            {
                RequireAppNameInScope(processName);
            }
            List<WindowInfo> found = new List<WindowInfo>();
            foreach (WindowInfo window in TopLevelWindows())
            {
                if (!PidInScope(window.Pid))
                {
                    continue;
                }
                if (app != null && !AppMatches(app, window))
                {
                    continue;
                }
                if (processName != null && !AppMatches(processName, window))
                {
                    continue;
                }
                if (title != null && !(wildcard ? WildcardMatch(title, window.Title)
                    : string.Equals(window.Title, title, StringComparison.Ordinal)))
                {
                    continue;
                }
                if (windowClass != null && !string.Equals(WindowClass(window.Handle), windowClass, StringComparison.Ordinal))
                {
                    continue;
                }
                found.Add(window);
            }
            return found;
        }

        private static List<RefEntry> ResolveSelector(Dictionary<string, object> selector, int limit)
        {
            string platform = GetString(selector, "platform");
            if (platform != "uia")
            {
                throw new OpException("UNSUPPORTED_ON_DESK",
                    "this Windows desk resolves only uia selectors, not " + Clip(platform ?? "none", 20));
            }
            RequireUia("a selector target");
            IList path = GetList(selector, "path");
            if (path == null || path.Count == 0 || path.Count > MaxSelectorPath)
            {
                throw MalformedTarget("a selector path has 1 to " + MaxSelectorPath + " nodes");
            }
            CacheRequest cache = MatchCache();
            List<RefEntry> current = new List<RefEntry>();
            foreach (WindowInfo window in SelectorWindows(selector))
            {
                try
                {
                    current.Add(Entry(AutomationElement.FromHandle(window.Handle), window.Handle));
                }
                catch (ElementNotAvailableException)
                {
                    // the window closed meanwhile
                }
            }
            foreach (object nodeValue in path)
            {
                Dictionary<string, object> node = nodeValue as Dictionary<string, object>;
                if (node == null)
                {
                    throw MalformedTarget("a selector node is not an object");
                }
                int index = GetInt(node, "index", -1);
                List<RefEntry> next = new List<RefEntry>();
                foreach (RefEntry parent in current)
                {
                    List<AutomationElement> matching = new List<AutomationElement>();
                    try
                    {
                        foreach (AutomationElement child in ControlChildren(parent.Element, cache))
                        {
                            if (NodeMatches(child, node))
                            {
                                matching.Add(child);
                            }
                        }
                    }
                    catch (ElementNotAvailableException)
                    {
                        continue;
                    }
                    if (index >= 0)
                    {
                        if (index < matching.Count)
                        {
                            next.Add(Entry(matching[index], parent.Window));
                        }
                    }
                    else
                    {
                        foreach (AutomationElement element in matching)
                        {
                            next.Add(Entry(element, parent.Window));
                        }
                    }
                    if (next.Count >= MaxFrontier)
                    {
                        break;
                    }
                }
                current = next;
                if (current.Count == 0)
                {
                    break;
                }
            }
            if (appScope != null)
            {
                // Before the limit: another app's provider never takes the
                // place of an approved match (BOFF-18648).
                current = current.FindAll(delegate (RefEntry entry) { return ProviderInScope(entry.Element); });
            }
            return current.Count <= limit ? current : current.GetRange(0, limit);
        }

        /// <summary>Elements whose name is the text: in the window in front, or in every window inside `region`.</summary>
        private static List<RefEntry> ResolveText(Dictionary<string, object> target, int limit)
        {
            if (GetString(target, "source") == "ocr")
            {
                throw new OpException("UNSUPPORTED_ON_DESK",
                    "this Windows desk reads text from UI Automation only; OCR needs the desk-vision provider");
            }
            RequireUia("a text target");
            string text = GetString(target, "text") ?? "";
            if (text.Length == 0)
            {
                throw MalformedTarget("a text target needs text");
            }
            bool contains = GetString(target, "match") == "contains";
            int occurrence = GetInt(target, "occurrence", -1);
            Rectangle region = RegionOf(GetMap(target, "region"));
            List<IntPtr> windows = new List<IntPtr>();
            if (region.IsEmpty)
            {
                IntPtr front = ForegroundRoot();
                uint pid;
                Native.GetWindowThreadProcessId(front, out pid);
                if (front != IntPtr.Zero && pid != ownPid)
                {
                    RequireWindowInScope(front);
                    windows.Add(front);
                }
            }
            else
            {
                foreach (WindowInfo window in TopLevelWindows())
                {
                    if (!window.Minimized && window.Bounds.IntersectsWith(region) && PidInScope(window.Pid))
                    {
                        windows.Add(window.Handle);
                    }
                }
            }
            CacheRequest cache = MatchCache();
            List<Condition> parts = new List<Condition>();
            parts.Add(Automation.ControlViewCondition);
            parts.Add(new PropertyCondition(AutomationElement.IsOffscreenProperty, false));
            if (!contains)
            {
                parts.Add(new PropertyCondition(AutomationElement.NameProperty, text));
            }
            Condition condition = new AndCondition(parts.ToArray());
            List<RefEntry> found = new List<RefEntry>();
            int wanted = occurrence >= 0 ? occurrence + 1 : limit;
            foreach (IntPtr window in windows)
            {
                AutomationElementCollection elements;
                try
                {
                    AutomationElement root = AutomationElement.FromHandle(window);
                    using (cache.Activate())
                    {
                        elements = root.FindAll(TreeScope.Descendants, condition);
                    }
                }
                catch (ElementNotAvailableException)
                {
                    continue;
                }
                foreach (AutomationElement element in elements)
                {
                    string name = CachedString(element, AutomationElement.NameProperty);
                    if (contains ? name.IndexOf(text, StringComparison.Ordinal) < 0 : !string.Equals(name, text, StringComparison.Ordinal))
                    {
                        continue;
                    }
                    if (!region.IsEmpty && !CachedBounds(element).IntersectsWith(region))
                    {
                        continue;
                    }
                    if (!ProviderInScope(element))
                    {
                        continue;
                    }
                    found.Add(Entry(element, window));
                    if (found.Count >= wanted)
                    {
                        break;
                    }
                }
                if (found.Count >= wanted)
                {
                    break;
                }
            }
            if (occurrence >= 0)
            {
                return occurrence < found.Count ? found.GetRange(occurrence, 1) : new List<RefEntry>();
            }
            return found;
        }

        /// <summary>
        /// Every element a target names, at most `limit`, without acting or
        /// bringing anything forward. Under an app scope an element that
        /// another app's process provides (a cross-process UI Automation
        /// subtree hosted in an approved window) is refused for a ref or
        /// point target and left out of a selector, text or window target's
        /// matches (BOFF-18648).
        /// </summary>
        private static List<RefEntry> ResolveAll(Dictionary<string, object> target, int limit)
        {
            List<RefEntry> found = ResolveAllUnscoped(target, limit);
            if (appScope == null)
            {
                return found;
            }
            string by = GetString(target, "by");
            List<RefEntry> kept = new List<RefEntry>();
            foreach (RefEntry entry in found)
            {
                uint pid;
                try
                {
                    pid = ElementPid(entry.Element);
                }
                catch (ElementNotAvailableException)
                {
                    continue;
                }
                if (PidInScope(pid))
                {
                    kept.Add(entry);
                }
                else if (by == "ref" || by == "point")
                {
                    throw NotOnAllowList(ScopeLabel(pid));
                }
            }
            return kept;
        }

        /// <summary>Whether the process that provides an element is approved (always, without a scope).</summary>
        private static bool ProviderInScope(AutomationElement element)
        {
            if (appScope == null)
            {
                return true;
            }
            try
            {
                return PidInScope(ElementPid(element));
            }
            catch (ElementNotAvailableException)
            {
                return false;
            }
        }

        private static List<RefEntry> ResolveAllUnscoped(Dictionary<string, object> target, int limit)
        {
            if (target == null)
            {
                throw MalformedTarget("no target was given");
            }
            string by = GetString(target, "by");
            List<RefEntry> found = new List<RefEntry>();
            switch (by)
            {
                case "selector":
                    return ResolveSelector(target, limit);
                case "text":
                    return ResolveText(target, limit);
                case "ref":
                    {
                        RequireUia("a ref target");
                        RefEntry entry;
                        if (refs.TryGetValue(GetString(target, "ref") ?? "", out entry) && Native.IsWindow(entry.Window))
                        {
                            RequireWindowInScope(entry.Window);
                            found.Add(entry);
                        }
                        return found;
                    }
                case "point":
                    {
                        RequireUia("a point target");
                        Rectangle screen = SystemInformation.VirtualScreen;
                        int x = GetInt(target, "x", -1);
                        int y = GetInt(target, "y", -1);
                        if (x < 0 || y < 0 || x >= screen.Width || y >= screen.Height)
                        {
                            return found;
                        }
                        Native.POINT at;
                        at.X = x + screen.Left;
                        at.Y = y + screen.Top;
                        IntPtr hit = Native.WindowFromPoint(at);
                        IntPtr top = hit == IntPtr.Zero ? IntPtr.Zero : Native.GetAncestor(hit, Native.GA_ROOT);
                        uint pid;
                        Native.GetWindowThreadProcessId(top, out pid);
                        if (top == IntPtr.Zero || pid == ownPid)
                        {
                            if (appScope != null)
                            {
                                throw NotOnAllowList("none");
                            }
                            return found;
                        }
                        RequireWindowInScope(top);
                        AutomationElement element = AutomationElement.FromPoint(new System.Windows.Point(at.X, at.Y));
                        if (element != null)
                        {
                            found.Add(Entry(element, top));
                        }
                        return found;
                    }
                case "window":
                    {
                        RequireUia("a window target");
                        RequireAppNameInScope(GetString(target, "app"));
                        foreach (WindowInfo window in AppWindows(GetString(target, "app"), GetString(target, "title"), false))
                        {
                            try
                            {
                                found.Add(Entry(AutomationElement.FromHandle(window.Handle), window.Handle));
                            }
                            catch (ElementNotAvailableException)
                            {
                                continue;
                            }
                            if (found.Count >= limit)
                            {
                                break;
                            }
                        }
                        return found;
                    }
                case "image":
                    throw new OpException("UNSUPPORTED_ON_DESK", "image targets need the desk-vision provider");
                default:
                    throw MalformedTarget("unknown target kind");
            }
        }

        /// <summary>Exactly one element, or TARGET_NOT_FOUND with the match count and up to five candidates.</summary>
        private static RefEntry ResolveOne(Dictionary<string, object> target)
        {
            List<RefEntry> found = ResolveAll(target, MaxCandidates + 1);
            if (found.Count == 1)
            {
                return found[0];
            }
            Dictionary<string, object> detail = new Dictionary<string, object>();
            detail["matches"] = found.Count;
            if (found.Count > 1)
            {
                // The exact count is not known past the candidate limit; say "more than".
                List<object> candidates = new List<object>();
                for (int i = 0; i < found.Count && i < MaxCandidates; i++)
                {
                    candidates.Add(MatchOf(found[i], null, false));
                }
                detail["candidates"] = candidates;
                if (found.Count > MaxCandidates)
                {
                    detail["more"] = true;
                }
            }
            throw new OpException("TARGET_NOT_FOUND",
                found.Count == 0 ? "no element matches the target" : found.Count + (found.Count > MaxCandidates ? " or more" : "") + " elements match the target; nothing was done",
                detail);
        }

        /// <summary>A modal dialog of the target's own window blocks it: UNEXPECTED_WINDOW, never acted on.</summary>
        private static void RequireNotBlocked(IntPtr window)
        {
            if (!v3 || window == IntPtr.Zero || !Native.IsWindow(window) || Native.IsWindowEnabled(window))
            {
                return;
            }
            IntPtr popup = Native.GetWindow(window, Native.GW_ENABLEDPOPUP);
            string title = popup == IntPtr.Zero ? "" : WindowTitle(popup);
            throw new OpException("UNEXPECTED_WINDOW",
                "a dialog" + (title.Length > 0 ? " (" + Clip(title, 80) + ")" : "") + " blocks the window; nothing was done",
                Detail("window", Clip(title, MaxName)));
        }

        /// <summary>One element for an action: resolved, drivable and not behind a dialog.</summary>
        private static RefEntry ActionTarget(Dictionary<string, object> request)
        {
            RefEntry entry = ResolveOne(GetMap(request, "target"));
            RequireDrivable(entry.Window);
            RequireNotBlocked(entry.Window);
            return entry;
        }

        /// <summary>Owning top-level window metadata for DeskMatch.window (P2-17c / BOFF-19528).</summary>
        private static Dictionary<string, object> MatchWindowOf(IntPtr hwnd, AutomationElement element)
        {
            IntPtr root = hwnd;
            if (root == IntPtr.Zero && element != null)
            {
                try
                {
                    int native = element.Current.NativeWindowHandle;
                    if (native != 0)
                    {
                        root = new IntPtr(native);
                    }
                }
                catch (Exception)
                {
                    // Element handle unavailable; fall back to process id below.
                }
            }
            if (root != IntPtr.Zero)
            {
                IntPtr ancestor = Native.GetAncestor(root, Native.GA_ROOT);
                if (ancestor != IntPtr.Zero)
                {
                    root = ancestor;
                }
            }
            uint pid = 0;
            if (root != IntPtr.Zero)
            {
                Native.GetWindowThreadProcessId(root, out pid);
            }
            if (pid == 0 && element != null)
            {
                try
                {
                    int elementPid = element.Current.ProcessId;
                    if (elementPid > 0)
                    {
                        pid = (uint)elementPid;
                    }
                }
                catch (Exception)
                {
                    // Element gone
                }
            }
            if (pid == 0 || pid == ownPid)
            {
                return null;
            }
            string processName = SanitizeDisplay(ProcessNameOfPid(pid), MaxBindingTitle);
            string verifiedExe = VerifiedExeName(pid);
            string app = verifiedExe != null ? SanitizeDisplay(verifiedExe, MaxBindingTitle) : "";
            string exactTitle;
            string title = (root != IntPtr.Zero && TryReadExactWindowTitle(root, out exactTitle) && !HasUnsafeDisplayChars(exactTitle))
                ? exactTitle
                : "";
            string className = root != IntPtr.Zero ? SanitizeDisplay(WindowClass(root), MaxSelectorString) : "";
            Dictionary<string, object> win = new Dictionary<string, object>();
            if (app.Length > 0)
            {
                win["app"] = app;
            }
            if (title.Length > 0)
            {
                win["title"] = title;
            }
            if (processName.Length > 0)
            {
                win["processName"] = processName;
            }
            if (className.Length > 0)
            {
                win["className"] = className;
            }
            return win.Count > 0 ? win : null;
        }

        /// <summary>A DeskMatch for an element. `reference` null: no ref (a candidate).</summary>
        private static Dictionary<string, object> MatchOf(RefEntry entry, string reference, bool withSelector)
        {
            AutomationElement element = Cached(entry.Element);
            Dictionary<string, object> match = new Dictionary<string, object>();
            if (reference != null)
            {
                match["ref"] = reference;
            }
            FillMatch(match, element, CachedControlType(element));
            if (withSelector)
            {
                Dictionary<string, object> selector = SelectorOf(element);
                if (selector != null)
                {
                    match["selector"] = selector;
                }
            }
            Dictionary<string, object> win = MatchWindowOf(entry.Window, element);
            if (win != null)
            {
                match["window"] = win;
            }
            return match;
        }

        /// <summary>The DeskMatch fields of an element whose match properties are cached.</summary>
        private static void FillMatch(Dictionary<string, object> match, AutomationElement element, ControlType type)
        {
            string role = ControlTypeName(type);
            match["role"] = role;
            string name = Cut(CachedString(element, AutomationElement.NameProperty), MaxMatchName);
            if (name.Length > 0)
            {
                match["name"] = name;
            }
            string id = Cut(CachedString(element, AutomationElement.AutomationIdProperty), MaxMatchName);
            if (id.Length > 0)
            {
                match["automationId"] = id;
            }
            string className = Cut(CachedString(element, AutomationElement.ClassNameProperty), MaxMatchName);
            if (className.Length > 0)
            {
                match["className"] = className;
            }
            if (ValueTypes.Contains(RoleOf(type)) && !IsSecretField(element, name))
            {
                string value = ReadValue(element);
                if (value.Length > 0)
                {
                    match["value"] = Cut(value, MaxMatchValue);
                }
            }
            match["enabled"] = CachedBool(element, AutomationElement.IsEnabledProperty);
            match["visible"] = !CachedBool(element, AutomationElement.IsOffscreenProperty);
            match["bounds"] = BoundsOf(CachedBounds(element));
        }

        /// <summary>A password field, or a field whose label says it holds a secret: its value is never read.</summary>
        private static bool IsSecretField(AutomationElement element, string name)
        {
            return CachedBool(element, AutomationElement.IsPasswordProperty) || SecretName.IsMatch(name ?? "");
        }

        /// <summary>
        /// The selector that finds the element on its own: the control-view
        /// chain from below its top-level window down to it. Null when the
        /// element is a window itself, deeper than 32 levels, or gone.
        /// </summary>
        private static Dictionary<string, object> SelectorOf(AutomationElement element)
        {
            try
            {
                TreeWalker walker = TreeWalker.ControlViewWalker;
                AutomationElement root = AutomationElement.RootElement;
                List<AutomationElement> chain = new List<AutomationElement>();
                AutomationElement current = element;
                AutomationElement top = null;
                for (int depth = 0; depth <= MaxSelectorPath + 1 && current != null; depth++)
                {
                    AutomationElement parent = walker.GetParent(current);
                    if (parent == null)
                    {
                        return null;
                    }
                    if (Automation.Compare(parent, root))
                    {
                        top = current;
                        break;
                    }
                    chain.Insert(0, current);
                    current = parent;
                }
                if (top == null || chain.Count == 0 || chain.Count > MaxSelectorPath)
                {
                    return null;
                }
                CacheRequest cache = MatchCache();
                List<object> path = new List<object>();
                AutomationElement parentOfNode = top;
                if (appScope != null && !ProviderInScope(top))
                {
                    return null;
                }
                foreach (AutomationElement link in chain)
                {
                    AutomationElement node = link.GetUpdatedCache(cache);
                    // Under an app scope no other app's names travel in a
                    // generated selector (BOFF-18648).
                    if (!ProviderInScope(node))
                    {
                        return null;
                    }
                    string role = ControlTypeName(CachedControlType(node));
                    if (role.Length == 0)
                    {
                        return null;
                    }
                    Dictionary<string, object> conditions = new Dictionary<string, object>();
                    conditions["role"] = role;
                    AddCondition(conditions, "name", CachedString(node, AutomationElement.NameProperty));
                    AddCondition(conditions, "automationId", CachedString(node, AutomationElement.AutomationIdProperty));
                    AddCondition(conditions, "className", CachedString(node, AutomationElement.ClassNameProperty));
                    int position = -1;
                    int same = 0;
                    foreach (AutomationElement sibling in ControlChildren(parentOfNode, cache))
                    {
                        if (!NodeMatches(sibling, conditions))
                        {
                            continue;
                        }
                        if (position < 0 && Automation.Compare(sibling, link))
                        {
                            position = same;
                        }
                        same++;
                    }
                    if (position < 0)
                    {
                        return null;
                    }
                    if (same > 1)
                    {
                        conditions["index"] = position;
                    }
                    path.Add(conditions);
                    parentOfNode = link;
                }
                Dictionary<string, object> selector = new Dictionary<string, object>();
                selector["by"] = "selector";
                IntPtr hwnd = new IntPtr(top.Current.NativeWindowHandle);
                uint pid = (uint)top.Current.ProcessId;
                string processName = "";
                try
                {
                    processName = Process.GetProcessById((int)pid).ProcessName;
                }
                catch (Exception)
                {
                    // gone: the exe name below falls back to ".exe"
                }
                string app = ExeName(pid, processName);
                if (app.Length > 0 && app.Length <= MaxSelectorString)
                {
                    selector["app"] = app;
                }
                if (hwnd != IntPtr.Zero)
                {
                    Dictionary<string, object> window = new Dictionary<string, object>();
                    AddCondition(window, "title", WindowTitle(hwnd));
                    AddCondition(window, "class", WindowClass(hwnd));
                    if (window.Count > 0)
                    {
                        selector["window"] = window;
                    }
                }
                selector["path"] = path;
                selector["platform"] = "uia";
                return selector;
            }
            catch (ElementNotAvailableException)
            {
                return null;
            }
        }

        /// <summary>Adds a selector condition only when it is non-empty and short enough to match exactly.</summary>
        private static void AddCondition(Dictionary<string, object> conditions, string key, string value)
        {
            if (!string.IsNullOrEmpty(value) && value.Length <= MaxSelectorString)
            {
                conditions[key] = value;
            }
        }

        /// <summary>
        /// v3 refs carry the generation of the find or tree that made them
        /// ("g<instance>n7e3"), so a ref from an earlier snapshot or find never names a
        /// different element after the refs were replaced: it is unknown, and
        /// the action is refused TARGET_NOT_FOUND. (Version 2 snapshots keep
        /// their "e1", "e2", ... refs.)
        /// Each generation also names this helper instance (BOFF-18393): the
        /// counter restarts with the helper, and a ref the caller kept from a
        /// previous helper must never name an element of the new one; it is
        /// unknown and refused instead. Refs stay opaque to callers.
        /// </summary>
        private static int refGeneration;

        private static readonly string helperInstance = Guid.NewGuid().ToString("N");

        private static string NextGeneration()
        {
            refGeneration++;
            return "g" + helperInstance + "n" + refGeneration.ToString(System.Globalization.CultureInfo.InvariantCulture);
        }

        private static string RefName(string generation, int number)
        {
            return generation + "e" + number.ToString(System.Globalization.CultureInfo.InvariantCulture);
        }

        /// <summary>A fresh ref for an element, added to the current refs (highlight does not reset them).</summary>
        private static string AddRef(RefEntry entry)
        {
            string generation = NextGeneration();
            string reference = generation + "h1";
            refs[reference] = entry;
            return reference;
        }

        private static Dictionary<string, object> Reply(string key, object value)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply[key] = value;
            return reply;
        }

        // ------------------------------------------------------------------
        // find, get

        private static Dictionary<string, object> OpFind(Dictionary<string, object> request)
        {
            int max = Math.Max(1, Math.Min(MaxMatches, GetInt(request, "max", 10)));
            List<RefEntry> found = ResolveAll(GetMap(request, "target"), max + 1);
            Dictionary<string, RefEntry> nextRefs = new Dictionary<string, RefEntry>();
            List<object> matches = new List<object>();
            string generation = NextGeneration();
            for (int i = 0; i < found.Count && i < max; i++)
            {
                string reference = RefName(generation, i + 1);
                nextRefs[reference] = found[i];
                matches.Add(MatchOf(found[i], reference, true));
            }
            // A find replaces the refs, like a snapshot.
            refs = nextRefs;
            Dictionary<string, object> reply = Reply("matches", matches);
            reply["truncated"] = found.Count > max;
            return reply;
        }

        private static Dictionary<string, object> OpGet(Dictionary<string, object> request)
        {
            RefEntry entry = ResolveOne(GetMap(request, "target"));
            AutomationElement element = Cached(entry.Element);
            string what = GetString(request, "what") ?? "";
            string name = CachedString(element, AutomationElement.NameProperty);
            bool secret = ValueTypes.Contains(RoleOf(CachedControlType(element))) && IsSecretField(element, name);
            switch (what)
            {
                case "name":
                    return Reply("value", Cut(name, MaxText));
                case "text":
                    return Reply("value", secret || CachedBool(element, AutomationElement.IsPasswordProperty) ? null : Cut(ReadText(element), MaxText));
                case "value":
                    return Reply("value", secret || CachedBool(element, AutomationElement.IsPasswordProperty) ? null : ReadTypedValue(element));
                case "state":
                    return Reply("value", StateOf(element));
                case "bounds":
                    return Reply("value", BoundsOf(CachedBounds(element)));
                case "attributes":
                    return Reply("value", AttributesOf(element, GetList(request, "attributes")));
                default:
                    throw MalformedTarget("unknown get " + Clip(what, 20));
            }
        }

        /// <summary>A document's text, else the value, else the name.</summary>
        private static string ReadText(AutomationElement element)
        {
            object pattern;
            if (element.TryGetCurrentPattern(TextPattern.Pattern, out pattern))
            {
                return ((TextPattern)pattern).DocumentRange.GetText(MaxText) ?? "";
            }
            if (element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
            {
                return ((ValuePattern)pattern).Current.Value ?? "";
            }
            return CachedString(element, AutomationElement.NameProperty);
        }

        /// <summary>The value pattern's text, a range value's number, a toggle's state, or null.</summary>
        private static object ReadTypedValue(AutomationElement element)
        {
            object pattern;
            if (element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
            {
                return Cut(((ValuePattern)pattern).Current.Value ?? "", MaxText);
            }
            if (element.TryGetCurrentPattern(RangeValuePattern.Pattern, out pattern))
            {
                return ((RangeValuePattern)pattern).Current.Value;
            }
            if (element.TryGetCurrentPattern(TogglePattern.Pattern, out pattern))
            {
                return ToggleName(((TogglePattern)pattern).Current.ToggleState);
            }
            if (element.TryGetCurrentPattern(SelectionPattern.Pattern, out pattern))
            {
                List<string> names = new List<string>();
                foreach (AutomationElement item in ((SelectionPattern)pattern).Current.GetSelection())
                {
                    names.Add(item.Current.Name ?? "");
                }
                return Cut(string.Join(", ", names.ToArray()), MaxText);
            }
            return null;
        }

        private static string ToggleName(ToggleState state)
        {
            return state == ToggleState.On ? "on" : state == ToggleState.Off ? "off" : "indeterminate";
        }

        private static Dictionary<string, object> StateOf(AutomationElement element)
        {
            Dictionary<string, object> state = new Dictionary<string, object>();
            state["enabled"] = CachedBool(element, AutomationElement.IsEnabledProperty) ? "true" : "false";
            state["visible"] = CachedBool(element, AutomationElement.IsOffscreenProperty) ? "false" : "true";
            state["focused"] = CachedBool(element, AutomationElement.HasKeyboardFocusProperty) ? "true" : "false";
            object pattern;
            if (element.TryGetCurrentPattern(TogglePattern.Pattern, out pattern))
            {
                state["checked"] = ToggleName(((TogglePattern)pattern).Current.ToggleState);
            }
            if (element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern))
            {
                ExpandCollapseState expand = ((ExpandCollapsePattern)pattern).Current.ExpandCollapseState;
                state["expanded"] = expand == ExpandCollapseState.Expanded ? "expanded"
                    : expand == ExpandCollapseState.Collapsed ? "collapsed"
                    : expand == ExpandCollapseState.PartiallyExpanded ? "partial" : "leaf";
            }
            if (element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern))
            {
                state["selected"] = ((SelectionItemPattern)pattern).Current.IsSelected ? "true" : "false";
            }
            if (element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
            {
                state["readOnly"] = ((ValuePattern)pattern).Current.IsReadOnly ? "true" : "false";
            }
            return state;
        }

        private static Dictionary<string, object> AttributesOf(AutomationElement element, IList wanted)
        {
            Dictionary<string, object> attributes = new Dictionary<string, object>();
            List<string> names = new List<string>();
            if (wanted == null)
            {
                names.Add("role");
                names.AddRange(AttributeProperties.Keys);
            }
            else
            {
                foreach (object value in wanted)
                {
                    string key = value as string;
                    if (key != null && names.Count < 32)
                    {
                        names.Add(key);
                    }
                }
            }
            foreach (string key in names)
            {
                if (key == "role")
                {
                    attributes["role"] = ControlTypeName(CachedControlType(element));
                    continue;
                }
                AutomationProperty property;
                if (!AttributeProperties.TryGetValue(key, out property))
                {
                    continue; // unknown names are left out
                }
                object value = element.GetCurrentPropertyValue(property, true);
                if (value == AutomationElement.NotSupported || value == null)
                {
                    continue;
                }
                attributes[key] = Cut(Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture), MaxMatchName);
            }
            return attributes;
        }

        // ------------------------------------------------------------------
        // control patterns

        private static OpException NoPattern(string pattern)
        {
            Dictionary<string, object> detail = new Dictionary<string, object>();
            detail["reason"] = "no_pattern";
            detail["pattern"] = pattern;
            return new OpException("UNSUPPORTED_ON_DESK",
                "the element has no UI Automation " + pattern + " pattern; use click or type instead", detail);
        }

        private static OpException PatternRefused(string pattern)
        {
            Dictionary<string, object> detail = new Dictionary<string, object>();
            detail["reason"] = "pattern_refused";
            detail["pattern"] = pattern;
            return new OpException("UNSUPPORTED_ON_DESK", "the element refused UI Automation " + pattern, detail);
        }

        /// <summary>A disabled element is not found yet (document 05 section 3.1): the engine waits and retries.</summary>
        private static void RequireEnabled(RefEntry entry)
        {
            AutomationElement element = Cached(entry.Element);
            if (CachedBool(element, AutomationElement.IsEnabledProperty))
            {
                return;
            }
            Dictionary<string, object> detail = new Dictionary<string, object>();
            detail["matches"] = 0;
            detail["reason"] = "disabled";
            List<object> candidates = new List<object>();
            candidates.Add(MatchOf(entry, null, false));
            detail["candidates"] = candidates;
            throw new OpException("TARGET_NOT_FOUND", "the element is disabled; nothing was done", detail);
        }

        private static Dictionary<string, object> OpInvoke(Dictionary<string, object> request)
        {
            RefEntry entry = ActionTarget(request);
            RequireEnabled(entry);
            InvokePattern invoke = PatternOf(entry.Element, InvokePattern.Pattern) as InvokePattern;
            if (invoke == null)
            {
                throw NoPattern("Invoke");
            }
            if (!RunPattern(delegate () { invoke.Invoke(); }))
            {
                throw PatternRefused("Invoke");
            }
            return Via("uia");
        }

        private static Dictionary<string, object> OpSetValue(Dictionary<string, object> request)
        {
            string value = GetString(request, "value") ?? "";
            if (value.Length > MaxSetValue)
            {
                throw MalformedTarget("set_value takes at most " + MaxSetValue + " characters");
            }
            RefEntry entry = ActionTarget(request);
            RequireEnabled(entry);
            AutomationElement element = Cached(entry.Element);
            if (CachedBool(element, AutomationElement.IsPasswordProperty))
            {
                // Secrets go through secret_fill, never through set_value (contract section 5).
                throw new OpException("UNSUPPORTED_ON_DESK",
                    "set_value never fills a password field; secrets go through secret_fill",
                    Detail("reason", "password_field"));
            }
            ValuePattern pattern = PatternOf(entry.Element, ValuePattern.Pattern) as ValuePattern;
            if (pattern == null)
            {
                throw NoPattern("Value");
            }
            if (pattern.Current.IsReadOnly)
            {
                throw new OpException("UNSUPPORTED_ON_DESK", "the field is read-only", Detail("reason", "read_only"));
            }
            if (!RunPattern(delegate () { pattern.SetValue(value); }))
            {
                throw PatternRefused("Value");
            }
            return Via("uia");
        }

        private static Dictionary<string, object> OpToggle(Dictionary<string, object> request)
        {
            RefEntry entry = ActionTarget(request);
            RequireEnabled(entry);
            TogglePattern toggle = PatternOf(entry.Element, TogglePattern.Pattern) as TogglePattern;
            if (toggle == null)
            {
                throw NoPattern("Toggle");
            }
            string wanted = GetString(request, "state");
            if (wanted == null)
            {
                if (!RunPattern(delegate () { toggle.Toggle(); }))
                {
                    throw PatternRefused("Toggle");
                }
            }
            else
            {
                // A three-state box cycles on, off, indeterminate: toggle until it is there.
                for (int i = 0; i < 3 && ToggleName(toggle.Current.ToggleState) != wanted; i++)
                {
                    if (!RunPattern(delegate () { toggle.Toggle(); }))
                    {
                        throw PatternRefused("Toggle");
                    }
                }
            }
            return Reply("value", ToggleName(toggle.Current.ToggleState));
        }

        private static Dictionary<string, object> OpSelect(Dictionary<string, object> request)
        {
            RefEntry entry = ActionTarget(request);
            RequireEnabled(entry);
            string item = GetString(request, "item");
            if (item == null)
            {
                SelectionItemPattern own = PatternOf(entry.Element, SelectionItemPattern.Pattern) as SelectionItemPattern;
                if (own == null)
                {
                    throw NoPattern("SelectionItem");
                }
                if (!RunPattern(delegate () { own.Select(); }))
                {
                    throw PatternRefused("SelectionItem");
                }
                return Via("uia");
            }
            // A combo box shows its items only while it is open.
            ExpandCollapsePattern expander = PatternOf(entry.Element, ExpandCollapsePattern.Pattern) as ExpandCollapsePattern;
            bool opened = false;
            if (expander != null && expander.Current.ExpandCollapseState == ExpandCollapseState.Collapsed)
            {
                opened = RunPattern(delegate () { expander.Expand(); });
            }
            try
            {
                Condition condition = new AndCondition(
                    Automation.ControlViewCondition,
                    new PropertyCondition(AutomationElement.NameProperty, item),
                    new PropertyCondition(AutomationElement.IsSelectionItemPatternAvailableProperty, true));
                List<AutomationElement> items = new List<AutomationElement>();
                foreach (AutomationElement found in entry.Element.FindAll(TreeScope.Descendants, condition))
                {
                    // Under an app scope another process's items are never counted or used.
                    if (ProviderInScope(found))
                    {
                        items.Add(found);
                    }
                }
                if (items.Count != 1)
                {
                    Dictionary<string, object> detail = new Dictionary<string, object>();
                    detail["matches"] = items.Count;
                    detail["item"] = Clip(item, MaxName);
                    if (items.Count > 1)
                    {
                        List<object> candidates = new List<object>();
                        for (int i = 0; i < items.Count && i < MaxCandidates; i++)
                        {
                            candidates.Add(MatchOf(Entry(items[i], entry.Window), null, false));
                        }
                        detail["candidates"] = candidates;
                    }
                    throw new OpException("TARGET_NOT_FOUND",
                        items.Count == 0 ? "no item named " + Clip(item, 60) + " is in the list" : items.Count + " items are named " + Clip(item, 60),
                        detail);
                }
                SelectionItemPattern select = PatternOf(items[0], SelectionItemPattern.Pattern) as SelectionItemPattern;
                if (select == null || !RunPattern(delegate () { select.Select(); }))
                {
                    throw PatternRefused("SelectionItem");
                }
            }
            finally
            {
                if (opened)
                {
                    RunPattern(delegate () { expander.Collapse(); });
                }
            }
            return Via("uia");
        }

        private static Dictionary<string, object> OpExpand(Dictionary<string, object> request)
        {
            RefEntry entry = ActionTarget(request);
            RequireEnabled(entry);
            ExpandCollapsePattern pattern = PatternOf(entry.Element, ExpandCollapsePattern.Pattern) as ExpandCollapsePattern;
            if (pattern == null)
            {
                throw NoPattern("ExpandCollapse");
            }
            if (pattern.Current.ExpandCollapseState == ExpandCollapseState.LeafNode)
            {
                throw new OpException("UNSUPPORTED_ON_DESK", "the element has nothing to expand", Detail("reason", "leaf"));
            }
            bool collapse = GetString(request, "state") == "collapsed";
            if (!RunPattern(delegate () { if (collapse) { pattern.Collapse(); } else { pattern.Expand(); } }))
            {
                throw PatternRefused("ExpandCollapse");
            }
            return Via("uia");
        }

        // ------------------------------------------------------------------
        // windows

        private static Dictionary<string, object> OpListWindows(Dictionary<string, object> request)
        {
            string app = GetString(request, "app");
            if (app != null)
            {
                RequireAppNameInScope(app);
            }
            IntPtr foreground = ForegroundRoot();
            List<object> windows = new List<object>();
            foreach (WindowInfo window in TopLevelWindows())
            {
                if (window.Title.Length == 0 || window.Tool || (app != null && !AppMatches(app, window)) || !PidInScope(window.Pid))
                {
                    continue;
                }
                windows.Add(WindowOf(window, foreground));
                if (windows.Count >= MaxListWindows)
                {
                    break;
                }
            }
            return Reply("windows", windows);
        }

        private static Dictionary<string, object> OpWindowState(Dictionary<string, object> request)
        {
            RequireAppNameInScope(GetString(request, "app"));
            List<WindowInfo> found = AppWindows(GetString(request, "app"), GetString(request, "title"), true);
            if (found.Count == 0)
            {
                throw new OpException("TARGET_NOT_FOUND", "no window of " + Clip(GetString(request, "app") ?? "", 40) + " is open");
            }
            WindowInfo window = found[0];
            RequireDrivable(window.Handle);
            string state = GetString(request, "state");
            int command = state == "minimized" ? Native.SW_MINIMIZE : state == "maximized" ? Native.SW_MAXIMIZE : Native.SW_RESTORE;
            Native.ShowWindow(window.Handle, command);
            Thread.Sleep(200);
            List<object> windows = new List<object>();
            windows.Add(WindowOf(window, ForegroundRoot()));
            return Reply("windows", windows);
        }

        private static Dictionary<string, object> OpCloseApp(Dictionary<string, object> request)
        {
            string app = GetString(request, "app");
            RequireAppNameInScope(app);
            List<WindowInfo> found = AppWindows(app, GetString(request, "title"), true);
            if (found.Count == 0)
            {
                throw new OpException("TARGET_NOT_FOUND", "no window of " + Clip(app ?? "", 40) + " is open");
            }
            foreach (WindowInfo window in found)
            {
                RequireDrivable(window.Handle);
            }
            // A polite close only (contract section 5): the app may ask to save.
            foreach (WindowInfo window in found)
            {
                if (!Native.PostMessageW(window.Handle, Native.WM_CLOSE, IntPtr.Zero, IntPtr.Zero))
                {
                    throw new OpException("DESK_OFFLINE", "Windows refused to send the close request to " + Clip(window.Title, 60));
                }
            }
            int open = found.Count;
            Stopwatch clock = Stopwatch.StartNew();
            while (clock.ElapsedMilliseconds < CloseWaitMs)
            {
                open = 0;
                foreach (WindowInfo window in found)
                {
                    if (Native.IsWindow(window.Handle) && Native.IsWindowVisible(window.Handle))
                    {
                        open++;
                    }
                }
                if (open == 0)
                {
                    break;
                }
                Thread.Sleep(100);
            }
            return Reply("text", open == 0
                ? "closed " + found.Count + " window(s)"
                : "asked " + found.Count + " window(s) to close; " + open + " still open (the app may be asking to save)");
        }

        // ------------------------------------------------------------------
        // open_app

        /// <summary>
        /// An application registered on this machine, by name: App Paths
        /// (HKCU, then HKLM), a Start menu shortcut (the person's, then all
        /// users'), or a program in the Windows folder. Never a path.
        /// </summary>
        private class LaunchSpec
        {
            public string Exe;
            public string Arguments = "";
            public string WorkingDirectory;
        }

        private static readonly Regex AppNameShape = new Regex(@"^[^\\/:*?""<>|\x00-\x1f]{1,260}$", RegexOptions.CultureInvariant);

        private static LaunchSpec ResolveApp(string app)
        {
            if (app == null || !AppNameShape.IsMatch(app) || app.Trim().Length == 0 || app.StartsWith(".", StringComparison.Ordinal))
            {
                throw new OpException("UNSUPPORTED_ON_DESK",
                    "open_app takes the name of an installed application, never a path or a command line",
                    Detail("reason", "not_a_registered_app"));
            }
            string name = app.Trim();
            // With an app scope the name asked for must itself be approved,
            // before any lookup, so the answer never tells which other apps
            // are installed (BOFF-18648).
            RequireAppNameInScope(name);
            RefuseCommandRunner(name);
            string exeName = name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? name : name + ".exe";
            // With an app scope only registrations an administrator made
            // count: an approved app that can save files could otherwise put
            // a shortcut or an App Paths entry in the person's own profile
            // that starts any program (BOFF-18648).
            bool scoped = appScope != null;
            LaunchSpec spec = (scoped ? null : FromAppPaths(Microsoft.Win32.Registry.CurrentUser, exeName))
                ?? FromAppPaths(Microsoft.Win32.Registry.LocalMachine, exeName)
                ?? (scoped ? null : FromStartMenu(Environment.GetFolderPath(Environment.SpecialFolder.Programs), name))
                ?? FromStartMenu(Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms), name)
                ?? FromWindowsFolder(exeName);
            if (spec == null)
            {
                throw new OpException("TARGET_NOT_FOUND",
                    "no installed application is registered as " + Clip(name, 60) + " (App Paths, Start menu or the Windows folder)",
                    Detail("reason", "not_registered"));
            }
            if (!spec.Exe.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) || !File.Exists(spec.Exe))
            {
                throw new OpException("UNSUPPORTED_ON_DESK",
                    Clip(name, 60) + " does not start a program file (.exe), so it is not opened",
                    Detail("reason", "not_a_program"));
            }
            RefuseCommandRunner(Path.GetFileName(spec.Exe));
            if (scoped)
            {
                RequireScopedProgram(spec.Exe);
            }
            if (SubsystemOf(spec.Exe) != 2)
            {
                // Console programs (shutdown.exe, robocopy.exe, ...) act on
                // their arguments, which is what the shell action is for.
                throw new OpException("SHELL_NOT_ALLOWED",
                    Clip(Path.GetFileName(spec.Exe), 60) + " is a console program; use the shell action, which needs allowShell",
                    Detail("reason", "console_program"));
            }
            return spec;
        }

        /// <summary>
        /// Under an app scope: the program must be an approved app itself
        /// (by its file name) and must not live in a folder the person can
        /// write to without administrator rights (the profile, the temp
        /// folders), where an approved app could have saved it.
        /// </summary>
        private static void RequireScopedProgram(string exe)
        {
            string full;
            try
            {
                full = Path.GetFullPath(exe);
            }
            catch (Exception)
            {
                throw new OpException("LOCAL_CONSENT_OFF", "the program of this app cannot be checked against the app allow list");
            }
            string file = Path.GetFileName(full);
            if (!appScope.Contains(file.ToLowerInvariant()) && !appScope.Contains(AppName(file).ToLowerInvariant()))
            {
                throw NotOnAllowList(AppName(file));
            }
            string[] personal =
            {
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                Path.GetTempPath(),
                Environment.GetEnvironmentVariable("TEMP"),
                Environment.GetEnvironmentVariable("TMP"),
                Environment.GetEnvironmentVariable("PUBLIC")
            };
            bool writable = false;
            foreach (string folder in personal)
            {
                if (IsInside(full, folder))
                {
                    writable = true;
                }
            }
            if (!writable)
            {
                try
                {
                    writable = UserCanModify(full, false) || UserCanModify(Path.GetDirectoryName(full), true)
                        || PathReplaceable(full);
                }
                catch (Exception)
                {
                    // An access list that cannot be read cannot be trusted.
                    writable = true;
                }
            }
            if (writable)
            {
                throw new OpException("LOCAL_CONSENT_OFF",
                    Clip(file, 60) + " lives where the person's apps can change it, so a Steward may not start it; start it yourself",
                    Detail("reason", "user_writable_program"));
            }
        }

        /// <summary>
        /// Whether the person could swap a folder on the program's path for
        /// another one: a folder on the path is a link (junction or symbolic
        /// link), or the person may rename or delete one, or delete entries
        /// in its parent, or change its permissions or owner.
        /// </summary>
        private static bool PathReplaceable(string program)
        {
            FileSystemRights replace = FileSystemRights.Delete | FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership;
            FileSystemRights replaceChild = FileSystemRights.DeleteSubdirectoriesAndFiles | FileSystemRights.ChangePermissions
                | FileSystemRights.TakeOwnership;
            string current = program;
            for (int depth = 0; depth < 64; depth++)
            {
                string parent = Path.GetDirectoryName(current);
                if (string.IsNullOrEmpty(parent))
                {
                    return false;
                }
                if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0
                    || HasRights(current, current != program, replace)
                    || HasRights(parent, true, replaceChild))
                {
                    return true;
                }
                current = parent;
            }
            return true;
        }

        /// <summary>
        /// Whether this process's user (or a group enabled in its token) may
        /// change the file, or create files in the folder, by the object's
        /// access list or by owning it. Deny entries are ignored, so the
        /// answer errs towards "may".
        /// </summary>
        private static bool UserCanModify(string path, bool folder)
        {
            if (string.IsNullOrEmpty(path))
            {
                return true;
            }
            FileSystemRights change = FileSystemRights.WriteData | FileSystemRights.AppendData
                | FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership
                | (folder ? FileSystemRights.DeleteSubdirectoriesAndFiles : FileSystemRights.Delete);
            return HasRights(path, folder, change);
        }

        /// <summary>
        /// Whether this process's user, or a group enabled in its token, owns
        /// the object or has any of `rights` on it by an allow entry that
        /// applies to the object itself. Deny entries are ignored.
        /// </summary>
        private static bool HasRights(string path, bool folder, FileSystemRights rights)
        {
            WindowsIdentity me = WindowsIdentity.GetCurrent();
            HashSet<SecurityIdentifier> sids = new HashSet<SecurityIdentifier>();
            if (me.User != null)
            {
                sids.Add(me.User);
            }
            if (me.Groups != null)
            {
                foreach (IdentityReference group in me.Groups)
                {
                    SecurityIdentifier sid = group as SecurityIdentifier;
                    if (sid != null)
                    {
                        sids.Add(sid);
                    }
                }
            }
            FileSystemSecurity security = folder
                ? (FileSystemSecurity)Directory.GetAccessControl(path)
                : File.GetAccessControl(path);
            SecurityIdentifier owner = security.GetOwner(typeof(SecurityIdentifier)) as SecurityIdentifier;
            if (owner != null && sids.Contains(owner))
            {
                return true;
            }
            foreach (FileSystemAccessRule rule in security.GetAccessRules(true, true, typeof(SecurityIdentifier)))
            {
                if (rule.AccessControlType != AccessControlType.Allow
                    || (rule.PropagationFlags & PropagationFlags.InheritOnly) != 0)
                {
                    continue;
                }
                SecurityIdentifier sid = rule.IdentityReference as SecurityIdentifier;
                if (sid != null && sids.Contains(sid) && (rule.FileSystemRights & rights) != 0)
                {
                    return true;
                }
            }
            return false;
        }

        /// <summary>Whether `path` is `folder` or inside it, compared by whole path segments.</summary>
        private static bool IsInside(string path, string folder)
        {
            if (string.IsNullOrEmpty(folder))
            {
                return false;
            }
            string root;
            try
            {
                root = Path.GetFullPath(folder).TrimEnd('\\', '/');
            }
            catch (Exception)
            {
                return false;
            }
            if (root.Length == 0)
            {
                return false;
            }
            return string.Equals(path, root, StringComparison.OrdinalIgnoreCase)
                || path.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>The PE optional header's Subsystem (2: Windows GUI, 3: console), or 0 when unreadable.</summary>
        private static int SubsystemOf(string exe)
        {
            try
            {
                using (FileStream file = new FileStream(exe, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (BinaryReader reader = new BinaryReader(file))
                {
                    if (file.Length < 0x40 || reader.ReadUInt16() != 0x5A4D)
                    {
                        return 0;
                    }
                    file.Seek(0x3C, SeekOrigin.Begin);
                    int peOffset = reader.ReadInt32();
                    if (peOffset <= 0 || peOffset > file.Length - 4 - 20 - 70)
                    {
                        return 0;
                    }
                    file.Seek(peOffset, SeekOrigin.Begin);
                    if (reader.ReadUInt32() != 0x00004550)
                    {
                        return 0;
                    }
                    // COFF header (20 bytes), then the optional header: Subsystem at offset 68 for PE32 and PE32+.
                    file.Seek(peOffset + 4 + 20 + 68, SeekOrigin.Begin);
                    return reader.ReadUInt16();
                }
            }
            catch (Exception)
            {
                return 0;
            }
        }

        private static void RefuseCommandRunner(string name)
        {
            string bare = AppName(Path.GetFileName(name.Trim()));
            if (CommandRunners.Contains(bare))
            {
                throw new OpException("SHELL_NOT_ALLOWED",
                    Clip(bare, 40) + " runs commands from its arguments; use the shell action, which needs allowShell",
                    Detail("reason", "command_runner"));
            }
        }

        private static string Unquote(string value)
        {
            string trimmed = (value ?? "").Trim();
            if (trimmed.Length >= 2 && trimmed[0] == '"' && trimmed[trimmed.Length - 1] == '"')
            {
                trimmed = trimmed.Substring(1, trimmed.Length - 2);
            }
            return Environment.ExpandEnvironmentVariables(trimmed);
        }

        private static LaunchSpec FromAppPaths(Microsoft.Win32.RegistryKey hive, string exeName)
        {
            using (Microsoft.Win32.RegistryKey key = hive.OpenSubKey(
                @"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\" + exeName))
            {
                if (key == null)
                {
                    return null;
                }
                string path = Unquote(key.GetValue("") as string);
                if (path.Length == 0 || !Path.IsPathRooted(path))
                {
                    return null;
                }
                LaunchSpec spec = new LaunchSpec();
                spec.Exe = path;
                string folder = Unquote(key.GetValue("Path") as string);
                spec.WorkingDirectory = folder.Length > 0 ? folder.Split(';')[0] : Path.GetDirectoryName(path);
                return spec;
            }
        }

        private static LaunchSpec FromStartMenu(string programs, string name)
        {
            if (string.IsNullOrEmpty(programs) || !Directory.Exists(programs))
            {
                return null;
            }
            string bare = name.EndsWith(".lnk", StringComparison.OrdinalIgnoreCase) ? name.Substring(0, name.Length - 4) : name;
            string[] shortcuts;
            try
            {
                shortcuts = Directory.GetFiles(programs, "*.lnk", SearchOption.AllDirectories);
            }
            catch (Exception)
            {
                return null;
            }
            Array.Sort(shortcuts, StringComparer.OrdinalIgnoreCase);
            foreach (string shortcut in shortcuts)
            {
                if (!string.Equals(Path.GetFileNameWithoutExtension(shortcut), bare, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (appScope != null)
                {
                    // Under an app scope a shortcut the person could change
                    // (or reach through a link) is not trusted for its
                    // program, arguments or folder (BOFF-18648).
                    bool changeable;
                    try
                    {
                        changeable = UserCanModify(shortcut, false) || PathReplaceable(shortcut);
                    }
                    catch (Exception)
                    {
                        changeable = true;
                    }
                    if (changeable)
                    {
                        continue;
                    }
                }
                LaunchSpec spec = ReadShortcut(shortcut);
                if (spec != null)
                {
                    return spec;
                }
            }
            return null;
        }

        /// <summary>A shortcut's program, arguments and folder, read through WScript.Shell.</summary>
        private static LaunchSpec ReadShortcut(string file)
        {
            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null)
            {
                return null;
            }
            object shell = Activator.CreateInstance(shellType);
            try
            {
                object link = shellType.InvokeMember("CreateShortcut", System.Reflection.BindingFlags.InvokeMethod, null, shell, new object[] { file });
                try
                {
                    Type linkType = link.GetType();
                    string target = linkType.InvokeMember("TargetPath", System.Reflection.BindingFlags.GetProperty, null, link, null) as string;
                    if (string.IsNullOrEmpty(target))
                    {
                        // An advertised or store shortcut: its program cannot be checked, so it is not opened.
                        return null;
                    }
                    LaunchSpec spec = new LaunchSpec();
                    spec.Exe = Environment.ExpandEnvironmentVariables(target);
                    spec.Arguments = (linkType.InvokeMember("Arguments", System.Reflection.BindingFlags.GetProperty, null, link, null) as string) ?? "";
                    string folder = linkType.InvokeMember("WorkingDirectory", System.Reflection.BindingFlags.GetProperty, null, link, null) as string;
                    spec.WorkingDirectory = string.IsNullOrEmpty(folder) ? Path.GetDirectoryName(spec.Exe) : Environment.ExpandEnvironmentVariables(folder);
                    return spec;
                }
                finally
                {
                    Marshal.FinalReleaseComObject(link);
                }
            }
            finally
            {
                Marshal.FinalReleaseComObject(shell);
            }
        }

        private static LaunchSpec FromWindowsFolder(string exeName)
        {
            string windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            string[] folders = { Environment.SystemDirectory, windows };
            foreach (string folder in folders)
            {
                if (string.IsNullOrEmpty(folder))
                {
                    continue;
                }
                string path = Path.Combine(folder, exeName);
                if (File.Exists(path))
                {
                    LaunchSpec spec = new LaunchSpec();
                    spec.Exe = path;
                    spec.WorkingDirectory = folder;
                    return spec;
                }
            }
            return null;
        }

        /// <summary>One argument quoted the way CommandLineToArgvW and the C runtime split it back.</summary>
        private static string QuoteArgument(string arg)
        {
            if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0)
            {
                return arg;
            }
            StringBuilder quoted = new StringBuilder("\"");
            int backslashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\')
                {
                    backslashes++;
                    continue;
                }
                if (c == '"')
                {
                    quoted.Append('\\', backslashes * 2 + 1);
                }
                else
                {
                    quoted.Append('\\', backslashes);
                }
                backslashes = 0;
                quoted.Append(c);
            }
            quoted.Append('\\', backslashes * 2);
            quoted.Append('"');
            return quoted.ToString();
        }

        /// <summary>An application open_app started, for the window lookups that follow.</summary>
        private class Launch
        {
            public HashSet<IntPtr> Before;
            public uint Pid;
            public string ProcessName;
        }

        private static readonly Dictionary<string, Launch> launches = new Dictionary<string, Launch>();
        private static int launchSerial;

        /// <summary>
        /// Starts a registered application and looks for its window for a
        /// moment. The backend asks again with launch_windows (short calls),
        /// so the helper never blocks other requests while an app is slow.
        /// </summary>
        private static Dictionary<string, object> OpOpenApp(Dictionary<string, object> request)
        {
            string app = GetString(request, "app");
            IList argList = GetList(request, "args");
            List<string> args = new List<string>();
            if (argList != null)
            {
                if (argList.Count > MaxArgs)
                {
                    throw MalformedTarget("open_app takes at most " + MaxArgs + " arguments");
                }
                foreach (object value in argList)
                {
                    string arg = value as string;
                    if (arg == null || arg.Length > MaxArgChars || arg.IndexOfAny(new char[] { '\0', '\r', '\n' }) >= 0)
                    {
                        throw MalformedTarget("an open_app argument is a single line of at most " + MaxArgChars + " characters");
                    }
                    args.Add(arg);
                }
            }
            LaunchSpec spec = ResolveApp(app);
            object argsFlag;
            bool allowArgs = request.TryGetValue("allowArgs", out argsFlag) && argsFlag is bool && (bool)argsFlag;
            if (args.Count > 0 && !allowArgs)
            {
                // An argument can make an application run a program or a
                // script (a browser's command prefix switch, a script host
                // given a script file) or reach a remote share. Arguments
                // therefore pass only to an app the person listed in
                // desk-windows.open-apps.
                throw new OpException("SHELL_NOT_ALLOWED",
                    "open_app passes arguments only to apps listed in desk-windows.open-apps on this machine",
                    Detail("reason", "arguments_need_open_apps"));
            }

            Launch launch = new Launch();
            launch.Before = new HashSet<IntPtr>();
            foreach (WindowInfo window in TopLevelWindows())
            {
                launch.Before.Add(window.Handle);
            }
            StringBuilder line = new StringBuilder(spec.Arguments.Trim());
            foreach (string arg in args)
            {
                if (line.Length > 0)
                {
                    line.Append(' ');
                }
                line.Append(QuoteArgument(arg));
            }
            // CreateProcess with the resolved program and an argument vector:
            // no shell, no file associations, and a program that needs
            // elevation is refused instead of raising a UAC prompt.
            ProcessStartInfo info = new ProcessStartInfo(spec.Exe, line.ToString());
            info.UseShellExecute = false;
            if (appScope != null)
            {
                // Under an app scope the program starts in its own (checked)
                // folder, never a registered folder the person could change.
                info.WorkingDirectory = Path.GetDirectoryName(Path.GetFullPath(spec.Exe));
            }
            else if (!string.IsNullOrEmpty(spec.WorkingDirectory) && Directory.Exists(spec.WorkingDirectory))
            {
                info.WorkingDirectory = spec.WorkingDirectory;
            }
            Process started;
            try
            {
                started = Process.Start(info);
            }
            catch (Win32Exception ex)
            {
                if (ex.NativeErrorCode == 740)
                {
                    throw new OpException("UNEXPECTED_WINDOW",
                        Clip(Path.GetFileName(spec.Exe), 60) + " needs administrator rights; the desk never raises a UAC prompt",
                        Detail("reason", "elevation_required"));
                }
                throw new OpException("DESK_OFFLINE", "cannot start " + Clip(Path.GetFileName(spec.Exe), 60) + ": " + Clip(ex.Message, 120));
            }
            launch.Pid = started == null ? 0 : (uint)started.Id;
            launch.ProcessName = AppName(Path.GetFileName(spec.Exe));
            if (started != null)
            {
                started.Dispose();
            }
            launchSerial++;
            string launchId = "l" + launchSerial.ToString(System.Globalization.CultureInfo.InvariantCulture);
            if (launches.Count >= MaxLaunches)
            {
                launches.Clear();
            }
            launches[launchId] = launch;
            Dictionary<string, object> reply = Reply("windows", LaunchWindows(launch, GetString(request, "waitForTitle")));
            reply["launchId"] = launchId;
            return reply;
        }

        /// <summary>The new windows of an earlier open_app (one short look).</summary>
        private static Dictionary<string, object> OpLaunchWindows(Dictionary<string, object> request)
        {
            Launch launch;
            if (!launches.TryGetValue(GetString(request, "launchId") ?? "", out launch))
            {
                throw new OpException("TARGET_NOT_FOUND", "no such open_app launch");
            }
            return Reply("windows", LaunchWindows(launch, GetString(request, "waitForTitle")));
        }

        /// <summary>
        /// Windows that appeared since the launch: titled `waitForTitle`
        /// (case-insensitive part) when given, else of the started program.
        /// Looks for at most LaunchLookMs.
        /// </summary>
        private static List<object> LaunchWindows(Launch launch, string waitForTitle)
        {
            List<object> windows = new List<object>();
            Stopwatch clock = Stopwatch.StartNew();
            for (;;)
            {
                IntPtr foreground = ForegroundRoot();
                foreach (WindowInfo window in TopLevelWindows())
                {
                    if (launch.Before.Contains(window.Handle) || window.Title.Length == 0 || window.Tool || !PidInScope(window.Pid))
                    {
                        continue;
                    }
                    bool ours = window.Pid == launch.Pid
                        || string.Equals(window.App, launch.ProcessName, StringComparison.OrdinalIgnoreCase);
                    bool titled = waitForTitle != null && window.Title.IndexOf(waitForTitle, StringComparison.OrdinalIgnoreCase) >= 0;
                    if (waitForTitle != null ? titled : ours)
                    {
                        windows.Add(WindowOf(window, foreground));
                    }
                }
                if (windows.Count > 0 || clock.ElapsedMilliseconds >= LaunchLookMs)
                {
                    return windows;
                }
                Thread.Sleep(100);
            }
        }

        // ------------------------------------------------------------------
        // highlight

        private static Dictionary<string, object> OpHighlight(Dictionary<string, object> request)
        {
            RefEntry entry = ResolveOne(GetMap(request, "target"));
            int duration = GetInt(request, "durationMs", DefaultHighlightMs);
            duration = Math.Max(1, Math.Min(MaxHighlightMs, duration));
            Rectangle box = ToRectangle(entry.Element.Current.BoundingRectangle);
            if (box.Width <= 0 || box.Height <= 0)
            {
                throw new OpException("TARGET_NOT_FOUND", "the element has no place on the screen to outline");
            }
            StewardControls.Highlight(box, duration);
            string reference = AddRef(entry);
            List<object> matches = new List<object>();
            matches.Add(MatchOf(entry, reference, true));
            return Reply("matches", matches);
        }

        // ------------------------------------------------------------------
        // snapshot with options: desk-tree-v1

        /// <summary>Whether a tree node may show under the app scope (see ShownInScope).</summary>
        private static bool TreeNodeShown(List<Layer> layers, AutomationElement element)
        {
            try
            {
                return ShownInScope(layers, CachedBounds(element), ElementPid(element));
            }
            catch (ElementNotAvailableException)
            {
                return false;
            }
        }

        private static Dictionary<string, object> OpTree(Dictionary<string, object> request)
        {
            RequireUia("snapshot");
            int depthLimit = Math.Max(1, Math.Min(MaxTreeDepth, GetInt(request, "depth", MaxTreeDepth)));
            int maxNodes = Math.Max(1, Math.Min(MaxTreeNodes, GetInt(request, "maxNodes", DefaultTreeNodes)));
            IList wanted = GetList(request, "attributes");
            Dictionary<string, object> scope = GetMap(request, "scope");
            IntPtr foreground = ForegroundRoot();

            List<RefEntry> roots = new List<RefEntry>();
            Dictionary<string, object> windowInfo = null;
            bool truncated = false;
            if (scope != null && GetMap(scope, "target") != null)
            {
                roots.Add(ResolveOne(GetMap(scope, "target")));
            }
            else if (scope != null)
            {
                string app = GetString(scope, "app");
                string title = GetString(scope, "title");
                if (app != null)
                {
                    RequireAppNameInScope(app);
                }
                WindowInfo picked = null;
                foreach (WindowInfo window in TopLevelWindows())
                {
                    if (window.Title.Length == 0 || window.Tool || !PidInScope(window.Pid))
                    {
                        continue;
                    }
                    if ((app == null || AppMatches(app, window))
                        && (title == null || window.Title.IndexOf(title, StringComparison.OrdinalIgnoreCase) >= 0))
                    {
                        picked = window;
                        break;
                    }
                }
                if (picked == null)
                {
                    throw new OpException("TARGET_NOT_FOUND", "no window matches the snapshot scope");
                }
                roots.Add(Entry(AutomationElement.FromHandle(picked.Handle), picked.Handle));
                windowInfo = WindowOf(picked, foreground);
            }
            else
            {
                int walked = 0;
                foreach (WindowInfo window in TopLevelWindows())
                {
                    if (window.Minimized || window.Tool || !PidInScope(window.Pid))
                    {
                        continue;
                    }
                    if (walked++ >= MaxWalkedWindows)
                    {
                        truncated = true;
                        break;
                    }
                    try
                    {
                        roots.Add(Entry(AutomationElement.FromHandle(window.Handle), window.Handle));
                    }
                    catch (ElementNotAvailableException)
                    {
                        continue;
                    }
                }
            }

            CacheRequest cache = MatchCache();
            Dictionary<string, RefEntry> nextRefs = new Dictionary<string, RefEntry>();
            List<object> nodes = new List<object>();
            string generation = NextGeneration();
            Stopwatch clock = Stopwatch.StartNew();
            // With an app scope an element another app provides, or that
            // another app's window covers, is left out with its text and ref;
            // its children are still walked and hang off the nearest element
            // that is kept (BOFF-18648).
            List<Layer> layers = appScope != null ? Layers() : null;
            foreach (RefEntry root in roots)
            {
                if (truncated)
                {
                    break;
                }
                AutomationElement cachedRoot;
                try
                {
                    cachedRoot = root.Element.GetUpdatedCache(cache);
                }
                catch (ElementNotAvailableException)
                {
                    continue;
                }
                // Depth-first, in tree order, with an explicit stack.
                Dictionary<string, object> rootWindow = MatchWindowOf(root.Window, cachedRoot);
                Stack<KeyValuePair<AutomationElement, KeyValuePair<int, string>>> stack =
                    new Stack<KeyValuePair<AutomationElement, KeyValuePair<int, string>>>();
                stack.Push(new KeyValuePair<AutomationElement, KeyValuePair<int, string>>(cachedRoot, new KeyValuePair<int, string>(0, null)));
                while (stack.Count > 0)
                {
                    if (nodes.Count >= maxNodes || clock.ElapsedMilliseconds > TreeBudgetMs)
                    {
                        truncated = true;
                        break;
                    }
                    KeyValuePair<AutomationElement, KeyValuePair<int, string>> item = stack.Pop();
                    AutomationElement element = item.Key;
                    int depth = item.Value.Key;
                    if (layers != null && !TreeNodeShown(layers, element))
                    {
                        if (depth + 1 < depthLimit)
                        {
                            List<AutomationElement> hiddenChildren;
                            try
                            {
                                hiddenChildren = ControlChildren(element, cache);
                            }
                            catch (ElementNotAvailableException)
                            {
                                continue;
                            }
                            for (int i = hiddenChildren.Count - 1; i >= 0; i--)
                            {
                                stack.Push(new KeyValuePair<AutomationElement, KeyValuePair<int, string>>(
                                    hiddenChildren[i], new KeyValuePair<int, string>(depth + 1, item.Value.Value)));
                            }
                        }
                        continue;
                    }
                    string reference = RefName(generation, nodes.Count + 1);
                    Dictionary<string, object> node = new Dictionary<string, object>();
                    node["ref"] = reference;
                    try
                    {
                        FillMatch(node, element, CachedControlType(element));
                        if (rootWindow != null)
                        {
                            node["window"] = rootWindow;
                        }
                        if (wanted != null)
                        {
                            node["attributes"] = AttributesOf(element, wanted);
                        }
                    }
                    catch (ElementNotAvailableException)
                    {
                        continue;
                    }
                    node["depth"] = depth;
                    if (item.Value.Value != null)
                    {
                        node["parentRef"] = item.Value.Value;
                    }
                    nodes.Add(node);
                    nextRefs[reference] = Entry(element, root.Window);
                    if (depth + 1 >= depthLimit)
                    {
                        continue;
                    }
                    List<AutomationElement> children;
                    try
                    {
                        children = ControlChildren(element, cache);
                    }
                    catch (ElementNotAvailableException)
                    {
                        continue;
                    }
                    for (int i = children.Count - 1; i >= 0; i--)
                    {
                        stack.Push(new KeyValuePair<AutomationElement, KeyValuePair<int, string>>(
                            children[i], new KeyValuePair<int, string>(depth + 1, reference)));
                    }
                }
            }
            refs = nextRefs;
            Dictionary<string, object> tree = new Dictionary<string, object>();
            tree["format"] = "desk-tree-v1";
            tree["nodes"] = nodes;
            tree["truncated"] = truncated;
            if (windowInfo != null)
            {
                tree["window"] = windowInfo;
            }
            return Reply("snapshot", tree);
        }

        // ------------------------------------------------------------------
        // sessions (contract section 9): the one session this helper runs in

        private static Dictionary<string, object> OpSessions()
        {
            Rectangle screen = SystemInformation.VirtualScreen;
            Dictionary<string, object> session = new Dictionary<string, object>();
            session["kind"] = SystemInformation.TerminalServerSession ? "rdp" : "console";
            string user = Environment.UserName ?? "";
            if (user.Length > 0)
            {
                session["user"] = Clip(user, MaxName);
            }
            bool onUserDesktop = OnUserDesktop();
            bool consent = !onUserDesktop && ConsentRunning();
            session["interactive"] = Environment.UserInteractive && SessionActive();
            session["locked"] = (!onUserDesktop && !consent) || SessionLocked();
            session["secureDesktop"] = !onUserDesktop;
            session["width"] = screen.Width;
            session["height"] = screen.Height;
            double scale = 1.0;
            using (Graphics graphics = Graphics.FromHwnd(IntPtr.Zero))
            {
                scale = Math.Round(graphics.DpiX / 96.0, 2);
            }
            session["scale"] = scale;
            List<object> missing = new List<object>();
            if (uiaError != null)
            {
                missing.Add("ui-automation");
            }
            session["missingPermissions"] = missing;
            return Reply("session", session);
        }

        /// <summary>True when this Remote Desktop or console session is connected (not disconnected).</summary>
        private static bool SessionActive()
        {
            IntPtr buffer;
            int bytes;
            // WTS_CURRENT_SERVER_HANDLE is null; WTS_CURRENT_SESSION is -1.
            if (!Native.WTSQuerySessionInformationW(IntPtr.Zero, -1, Native.WTSConnectState, out buffer, out bytes))
            {
                return true; // cannot tell: the helper did start in a desktop session
            }
            try
            {
                return bytes < 4 || Marshal.ReadInt32(buffer) == Native.WTSActive;
            }
            finally
            {
                Native.WTSFreeMemory(buffer);
            }
        }
    }

    /// <summary>
    /// The person's controls while a Steward drives this PC (BOFF-16567,
    /// BOFF-16566): an orange border around every screen and a label naming
    /// the Steward (both click-through, never focused, never in a snapshot),
    /// a tray icon with "Stop Steward", and the kill hotkey Ctrl+Alt+Shift+K.
    /// The hotkey is registered for as long as the helper runs; the border,
    /// label and tray icon show only while a Steward is in control.
    ///
    /// Everything runs on one STA thread with its own message loop, so the
    /// hotkey and the tray menu answer while a request is running on the
    /// main thread. Pressing either sends {"event":"kill"} to the plugin,
    /// which presses the desk meta's kill switch.
    /// </summary>
    /// <summary>
    /// The person's own mouse and keyboard input (S-16567), seen through
    /// low-level hooks on the controls thread. Injected input is ignored:
    /// SendInput marks it LLMHF_INJECTED / LLKHF_INJECTED (LOWER_IL_INJECTED
    /// when it came from a lower integrity level), and every action of this
    /// helper, a live-view takeover included, goes through SendInput. Input
    /// over Remote Desktop arrives from the RDP input stack, not SendInput,
    /// and counts as the person's.
    /// </summary>
    internal static class UserInput
    {
        /// <summary>At most one event per kind in this many milliseconds.</summary>
        public const int ReportEveryMs = 100;

        // Kept in fields: the hooks call these delegates long after Watch returns,
        // so the garbage collector must not take them.
        private static readonly Native.LowLevelHookProc mouseProc = MouseProc;
        private static readonly Native.LowLevelHookProc keyProc = KeyProc;
        private static IntPtr mouseHook = IntPtr.Zero;
        private static IntPtr keyHook = IntPtr.Zero;
        private static int lastPointer;
        private static int lastKey;
        private static bool reportedPointer;
        private static bool reportedKey;

        public static bool MouseInjected(uint flags)
        {
            return (flags & (Native.LLMHF_INJECTED | Native.LLMHF_LOWER_IL_INJECTED)) != 0;
        }

        public static bool KeyInjected(uint flags)
        {
            return (flags & (Native.LLKHF_INJECTED | Native.LLKHF_LOWER_IL_INJECTED)) != 0;
        }

        /// <summary>Install (on) or remove (off) both hooks. Returns why it failed, or null.</summary>
        public static string Watch(bool on)
        {
            if (!on)
            {
                if (mouseHook != IntPtr.Zero)
                {
                    Native.UnhookWindowsHookEx(mouseHook);
                    mouseHook = IntPtr.Zero;
                }
                if (keyHook != IntPtr.Zero)
                {
                    Native.UnhookWindowsHookEx(keyHook);
                    keyHook = IntPtr.Zero;
                }
                return null;
            }
            IntPtr module = Native.GetModuleHandleW(null);
            if (mouseHook == IntPtr.Zero)
            {
                mouseHook = Native.SetWindowsHookExW(Native.WH_MOUSE_LL, mouseProc, module, 0);
                if (mouseHook == IntPtr.Zero)
                {
                    return "cannot watch the mouse (error " + Marshal.GetLastWin32Error() + ")";
                }
            }
            if (keyHook == IntPtr.Zero)
            {
                keyHook = Native.SetWindowsHookExW(Native.WH_KEYBOARD_LL, keyProc, module, 0);
                if (keyHook == IntPtr.Zero)
                {
                    int error = Marshal.GetLastWin32Error();
                    Watch(false);
                    return "cannot watch the keyboard (error " + error + ")";
                }
            }
            return null;
        }

        private static IntPtr MouseProc(int code, IntPtr wParam, IntPtr lParam)
        {
            if (code >= 0)
            {
                Native.MSLLHOOKSTRUCT info = (Native.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.MSLLHOOKSTRUCT));
                if (!MouseInjected(info.flags) && Due(ref lastPointer, ref reportedPointer))
                {
                    Report("pointer");
                }
            }
            return Native.CallNextHookEx(IntPtr.Zero, code, wParam, lParam);
        }

        private static IntPtr KeyProc(int code, IntPtr wParam, IntPtr lParam)
        {
            if (code >= 0)
            {
                Native.KBDLLHOOKSTRUCT info = (Native.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.KBDLLHOOKSTRUCT));
                if (!KeyInjected(info.flags) && Due(ref lastKey, ref reportedKey))
                {
                    Report("keyboard");
                }
            }
            return Native.CallNextHookEx(IntPtr.Zero, code, wParam, lParam);
        }

        private static bool Due(ref int last, ref bool reported)
        {
            int now = Environment.TickCount;
            if (reported && unchecked(now - last) < ReportEveryMs)
            {
                return false;
            }
            last = now;
            reported = true;
            return true;
        }

        private static void Report(string kind)
        {
            // Off the hook: Windows drops a low-level hook that takes too long,
            // and writing to stdout can wait on the agent.
            ThreadPool.QueueUserWorkItem(delegate { Helper.Emit("input", "kind", kind); });
        }
    }

    /// <summary>
    /// Dedicated STA message-pump thread for low-level input hooks (UserInput,
    /// RecordInput, PickPoint). Isolated from StewardControls overlay UI so
    /// WinForms painting or tray creation never stalls Windows low-level hook
    /// deadlines (BOFF-19528).
    /// </summary>
    internal static class InputHooks
    {
        private static Thread thread;
        private static HookWindow window;
        private static readonly ManualResetEvent started = new ManualResetEvent(false);
        private static readonly ManualResetEvent stopped = new ManualResetEvent(false);
        private static int revocationEpoch;

        /// <summary>Monotonic epoch bumped on every local EmergencyStop so pending starts cannot arm afterwards.</summary>
        public static int RevocationEpoch
        {
            get { return Volatile.Read(ref revocationEpoch); }
        }

        private sealed class HookWindow : Form
        {
            public HookWindow()
            {
                ShowInTaskbar = false;
                FormBorderStyle = FormBorderStyle.None;
                Opacity = 0;
            }

            protected override void SetVisibleCore(bool value)
            {
                base.SetVisibleCore(false);
            }
        }

        public static void Start()
        {
            thread = new Thread(Loop);
            thread.IsBackground = true;
            thread.Name = "desk-input-hooks";
            thread.SetApartmentState(ApartmentState.STA);
            thread.Start();
            started.WaitOne(5000);
        }

        public static void Stop()
        {
            VibeDeskWindows.RecordInput.RevokeNow();
            PickPoint.RevokeNow();
            HookWindow current = window;
            if (current != null && current.IsHandleCreated && !current.IsDisposed)
            {
                try
                {
                    current.BeginInvoke((MethodInvoker)delegate
                    {
                        PickPoint.ForceUnhookAll();
                        bool unused;
                        VibeDeskWindows.RecordInput.StopOnHookThread(0, out unused);
                        UserInput.Watch(false);
                        Application.ExitThread();
                    });
                    if (!stopped.WaitOne(500))
                    {
                        Helper.Emit("notice", "message", "input hook pump did not exit within 500ms; process termination will release hooks");
                    }
                }
                catch (Exception)
                {
                    // thread already exited
                }
            }
            VibeDeskWindows.RecordInput.Shutdown();
        }

        /// <summary>Local safety interlock: bump revocation epoch, synchronously revoke capture/picking, then unhook on hook STA. Returns the new epoch.</summary>
        public static int EmergencyStop()
        {
            int newEpoch = Interlocked.Increment(ref revocationEpoch);
            VibeDeskWindows.RecordInput.RevokeNow();
            PickPoint.RevokeNow();
            HookWindow current = window;
            if (current == null || !current.IsHandleCreated || current.IsDisposed)
            {
                return newEpoch;
            }
            try
            {
                current.BeginInvoke((MethodInvoker)delegate
                {
                    PickPoint.Cancel(0);
                    bool unused;
                    VibeDeskWindows.RecordInput.StopOnHookThread(0, out unused);
                });
            }
            catch (Exception)
            {
                // already exiting
            }
            return newEpoch;
        }

        public static void WatchInput(bool on)
        {
            HookWindow current = window;
            if (current == null || !current.IsHandleCreated || current.IsDisposed)
            {
                throw new OpException("DESK_OFFLINE", "the input hook pump is not running");
            }
            string failure = null;
            current.Invoke((MethodInvoker)delegate { failure = UserInput.Watch(on); });
            if (failure != null)
            {
                throw new OpException("DESK_OFFLINE", failure);
            }
        }

        public static void RecordInputStart(int generation, int expectedEpoch)
        {
            HookWindow current = window;
            if (current == null || !current.IsHandleCreated || current.IsDisposed)
            {
                throw new OpException("DESK_OFFLINE", "the input hook pump is not running");
            }
            string failure = null;
            current.Invoke((MethodInvoker)delegate { failure = VibeDeskWindows.RecordInput.StartOnHookThread(generation, expectedEpoch); });
            if (failure != null)
            {
                throw new OpException("DESK_OFFLINE", failure);
            }
        }

        public static bool RecordInputStop(int generation, out bool disarmed)
        {
            disarmed = false;
            HookWindow current = window;
            if (current == null || !current.IsHandleCreated || current.IsDisposed)
            {
                disarmed = VibeDeskWindows.RecordInput.RevokeGenerationIfMatching(generation);
                return VibeDeskWindows.RecordInput.IsRecordingActive;
            }
            bool localDisarmed = false;
            bool stillRecording = false;
            current.Invoke((MethodInvoker)delegate
            {
                stillRecording = VibeDeskWindows.RecordInput.StopOnHookThread(generation, out localDisarmed);
            });
            disarmed = localDisarmed;
            return stillRecording;
        }

        public static void StartPick(object requestId, int pickToken, int timeoutMs, long deadlineTick, int expectedEpoch)
        {
            HookWindow current = window;
            if (current == null || !current.IsHandleCreated || current.IsDisposed)
            {
                throw new OpException("DESK_OFFLINE", "the input hook pump is not running");
            }
            string failure = null;
            current.Invoke((MethodInvoker)delegate { failure = PickPoint.Start(requestId, pickToken, timeoutMs, deadlineTick, expectedEpoch); });
            if (failure != null)
            {
                throw new OpException("DESK_OFFLINE", failure);
            }
        }

        public static void CancelPick(int pickToken)
        {
            HookWindow current = window;
            if (current == null || !current.IsHandleCreated || current.IsDisposed)
            {
                PickPoint.RevokeNow();
                return;
            }
            try
            {
                current.Invoke((MethodInvoker)delegate { PickPoint.Cancel(pickToken); });
            }
            catch (Exception)
            {
                PickPoint.RevokeNow();
            }
        }

        private static void Loop()
        {
            try
            {
                window = new HookWindow();
                IntPtr handle = window.Handle;
                GC.KeepAlive(handle);
                started.Set();
                Application.Run();
            }
            catch (Exception ex)
            {
                started.Set();
                Helper.Emit("notice", "message", "the input hook pump could not start: " + ex.Message);
            }
            finally
            {
                if (window != null)
                {
                    try { window.Dispose(); } catch (Exception) { }
                    window = null;
                }
                stopped.Set();
            }
        }
    }

    /// <summary>
    /// Detailed local user input recorder (BOFF-19528): pointer clicks,
    /// logical keys/shortcuts, typed text with authoritative event-time
    /// corroborated UIA/Win32 password classification, and foreground window
    /// changes. Injected/synthetic input (LLMHF_INJECTED / LLKHF_INJECTED /
    /// LOWER_IL) is always ignored. Raw text never crosses IPC unless
    /// affirmatively classified "plain".
    /// </summary>
    internal static class RecordInput
    {
        private const int MaxQueueSize = 256;
        private const int UiaClassifyTimeoutMs = 150;
        private const int MaxUiaProbes = 2;
        private const int OverflowNoticeEveryMs = 5000;

        private sealed class WorkItem
        {
            public int Generation;
            public int Epoch;
            public string Kind;
            public int X;
            public int Y;
            public string Button;
            public string[] Keys;
            public bool IsStructuralKey;
            public string Text;
            public IntPtr WindowHandle;
            public IntPtr EventFrontRoot;
            public uint EventFrontPid;
            public IntPtr EventFocusHwnd;
            public uint EventFocusPid;
            public bool EventEsPassword;
            public bool EventIsStandardEdit;
            public int FocusGeneration;
            public string At;
        }

        private static readonly Native.LowLevelHookProc mouseProc = MouseProc;
        private static readonly Native.LowLevelHookProc keyProc = KeyProc;
        private static readonly Native.WinEventDelegate fgProc = OnForegroundEvent;
        private static readonly Native.WinEventDelegate focusProc = OnFocusEvent;

        private static IntPtr mouseHook = IntPtr.Zero;
        private static IntPtr keyHook = IntPtr.Zero;
        private static IntPtr fgHook = IntPtr.Zero;
        private static IntPtr focusHook = IntPtr.Zero;
        private static volatile bool active;
        private static volatile bool shutdown;
        private static volatile int currentGeneration;
        private static volatile int currentEpoch;
        private static int highestGeneration;
        private static int killedGeneration;
        private static int focusGeneration;
        private static int activeUiaProbes;
        private static int lastOverflowNoticeTick;
        private static bool reportedOverflow;

        private static readonly object stateLock = new object();
        private static readonly object queueLock = new object();
        private static readonly Queue<WorkItem> queue = new Queue<WorkItem>();
        private static readonly AutoResetEvent queueSignal = new AutoResetEvent(false);
        private static Thread workerThread;
        private static IntPtr lastFgHwnd = IntPtr.Zero;
        private static string lastFgTitle = "";

        /// <summary>Synchronously revoke active capture from any thread (local kill interlock).</summary>
        public static void RevokeNow()
        {
            lock (stateLock)
            {
                int floor = Math.Max(currentGeneration, highestGeneration);
                if (floor > killedGeneration)
                {
                    killedGeneration = floor;
                }
                active = false;
                currentGeneration = 0;
            }
            ClearQueue();
        }

        public static bool IsRecordingActive
        {
            get { return active && currentGeneration > 0; }
        }

        public static bool IsActiveFor(int generation, int epoch)
        {
            return active && !shutdown && generation > 0 && currentGeneration == generation && currentEpoch == epoch;
        }

        public static bool CanAcceptGeneration(int generation)
        {
            lock (stateLock)
            {
                return !shutdown && generation > 0 && generation > highestGeneration && generation > killedGeneration;
            }
        }

        public static bool RevokeGenerationIfMatching(int generation)
        {
            lock (stateLock)
            {
                if (!active || (generation > 0 && currentGeneration != generation))
                {
                    return false;
                }
                active = false;
                currentGeneration = 0;
            }
            ClearQueue();
            return true;
        }

        public static void Shutdown()
        {
            RevokeNow();
            shutdown = true;
            queueSignal.Set();
            Thread w;
            lock (queueLock)
            {
                w = workerThread;
            }
            if (w != null && w.IsAlive)
            {
                w.Join(300);
            }
        }

        private static void EnsureWorker()
        {
            lock (queueLock)
            {
                if (shutdown || (workerThread != null && workerThread.IsAlive))
                {
                    return;
                }
                workerThread = new Thread(WorkerLoop);
                workerThread.IsBackground = true;
                workerThread.Name = "record-input-worker";
                workerThread.SetApartmentState(ApartmentState.MTA);
                workerThread.Start();
            }
        }

        private static void Enqueue(WorkItem item)
        {
            if (!active || shutdown || item.Generation != currentGeneration)
            {
                return;
            }
            bool overflow = false;
            lock (queueLock)
            {
                if (queue.Count >= MaxQueueSize)
                {
                    queue.Dequeue();
                    overflow = true;
                }
                queue.Enqueue(item);
            }
            queueSignal.Set();
            if (overflow)
            {
                int now = Environment.TickCount;
                if (!reportedOverflow || unchecked(now - lastOverflowNoticeTick) >= OverflowNoticeEveryMs)
                {
                    reportedOverflow = true;
                    lastOverflowNoticeTick = now;
                    ThreadPool.QueueUserWorkItem(delegate
                    {
                        Helper.Emit("notice", "message", "recording input queue overflowed; some local input events were dropped");
                    });
                }
            }
        }

        private static void ClearQueue()
        {
            lock (queueLock)
            {
                queue.Clear();
            }
            lastFgHwnd = IntPtr.Zero;
            lastFgTitle = "";
        }

        private static void UnhookAllOnHookThread()
        {
            if (mouseHook != IntPtr.Zero)
            {
                if (!Native.UnhookWindowsHookEx(mouseHook))
                {
                    Helper.Emit("notice", "message", "failed to unhook recorder mouse hook (error " + Marshal.GetLastWin32Error() + ")");
                }
                mouseHook = IntPtr.Zero;
            }
            if (keyHook != IntPtr.Zero)
            {
                if (!Native.UnhookWindowsHookEx(keyHook))
                {
                    Helper.Emit("notice", "message", "failed to unhook recorder keyboard hook (error " + Marshal.GetLastWin32Error() + ")");
                }
                keyHook = IntPtr.Zero;
            }
            if (fgHook != IntPtr.Zero)
            {
                Native.UnhookWinEvent(fgHook);
                fgHook = IntPtr.Zero;
            }
            if (focusHook != IntPtr.Zero)
            {
                Native.UnhookWinEvent(focusHook);
                focusHook = IntPtr.Zero;
            }
            ClearQueue();
        }

        /// <summary>
        /// Stops recording when `generation == 0` (internal emergency teardown) or
        /// when `generation == currentGeneration` (exact match). Returns whether
        /// recording is STILL active (true only if a different generation remains armed).
        /// </summary>
        public static bool StopOnHookThread(int generation, out bool disarmed)
        {
            bool shouldStop;
            bool stillRecording;
            lock (stateLock)
            {
                if (generation > 0 && currentGeneration != generation)
                {
                    disarmed = false;
                    return active && currentGeneration > 0;
                }
                shouldStop = active || currentGeneration != 0 || mouseHook != IntPtr.Zero || keyHook != IntPtr.Zero
                    || fgHook != IntPtr.Zero || focusHook != IntPtr.Zero;
                active = false;
                currentGeneration = 0;
                stillRecording = false;
            }
            UnhookAllOnHookThread();
            disarmed = shouldStop;
            return stillRecording;
        }

        public static string StartOnHookThread(int generation, int expectedEpoch)
        {
            if (generation <= 0)
            {
                return "record_start requires a positive generation";
            }
            lock (stateLock)
            {
                if (shutdown)
                {
                    return "the Windows desk helper is shutting down";
                }
                if (InputHooks.RevocationEpoch != expectedEpoch)
                {
                    return "recording stopped by local kill before hooks armed";
                }
                if (generation <= highestGeneration || generation <= killedGeneration)
                {
                    return "stale or locally stopped recording generation";
                }
                highestGeneration = generation;
                currentGeneration = generation;
                currentEpoch = expectedEpoch;
                active = false;
            }
            EnsureWorker();
            ClearQueue();
            IntPtr module = Native.GetModuleHandleW(null);
            bool unusedDisarmed;
            if (mouseHook == IntPtr.Zero)
            {
                mouseHook = Native.SetWindowsHookExW(Native.WH_MOUSE_LL, mouseProc, module, 0);
                if (mouseHook == IntPtr.Zero)
                {
                    int err = Marshal.GetLastWin32Error();
                    StopOnHookThread(0, out unusedDisarmed);
                    return "cannot install recorder mouse hook (error " + err + ")";
                }
            }
            if (keyHook == IntPtr.Zero)
            {
                keyHook = Native.SetWindowsHookExW(Native.WH_KEYBOARD_LL, keyProc, module, 0);
                if (keyHook == IntPtr.Zero)
                {
                    int err = Marshal.GetLastWin32Error();
                    StopOnHookThread(0, out unusedDisarmed);
                    return "cannot install recorder keyboard hook (error " + err + ")";
                }
            }
            if (fgHook == IntPtr.Zero)
            {
                fgHook = Native.SetWinEventHook(
                    Native.EVENT_SYSTEM_FOREGROUND,
                    Native.EVENT_SYSTEM_FOREGROUND,
                    IntPtr.Zero,
                    fgProc,
                    0,
                    0,
                    Native.WINEVENT_OUTOFCONTEXT | Native.WINEVENT_SKIPOWNPROCESS);
                if (fgHook == IntPtr.Zero)
                {
                    int err = Marshal.GetLastWin32Error();
                    StopOnHookThread(0, out unusedDisarmed);
                    return "cannot install foreground window hook (error " + err + ")";
                }
            }
            if (focusHook == IntPtr.Zero)
            {
                focusHook = Native.SetWinEventHook(
                    Native.EVENT_OBJECT_FOCUS,
                    Native.EVENT_OBJECT_FOCUS,
                    IntPtr.Zero,
                    focusProc,
                    0,
                    0,
                    Native.WINEVENT_OUTOFCONTEXT | Native.WINEVENT_SKIPOWNPROCESS);
                if (focusHook == IntPtr.Zero)
                {
                    int err = Marshal.GetLastWin32Error();
                    StopOnHookThread(0, out unusedDisarmed);
                    return "cannot install focus change hook (error " + err + ")";
                }
            }
            lock (stateLock)
            {
                if (shutdown || !StewardControls.IsRunning || InputHooks.RevocationEpoch != expectedEpoch
                    || currentGeneration != generation || generation <= killedGeneration)
                {
                    StopOnHookThread(0, out unusedDisarmed);
                    return "recording stopped before hooks could arm";
                }
                active = true;
            }
            return null;
        }

        private static string NowIso()
        {
            return DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", System.Globalization.CultureInfo.InvariantCulture);
        }

        private static IntPtr MouseProc(int code, IntPtr wParam, IntPtr lParam)
        {
            if (code >= 0 && active && !PickPoint.IsActive)
            {
                int msg = wParam.ToInt32();
                string button = null;
                if (msg == Native.WM_LBUTTONDOWN)
                {
                    button = "left";
                }
                else if (msg == Native.WM_RBUTTONDOWN)
                {
                    button = "right";
                }
                else if (msg == Native.WM_MBUTTONDOWN)
                {
                    button = "middle";
                }
                if (button != null)
                {
                    Native.MSLLHOOKSTRUCT info = (Native.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.MSLLHOOKSTRUCT));
                    if (!UserInput.MouseInjected(info.flags))
                    {
                        IntPtr hit = Native.WindowFromPoint(info.pt);
                        uint hitPid = 0;
                        if (hit != IntPtr.Zero)
                        {
                            IntPtr root = Native.GetAncestor(hit, Native.GA_ROOT);
                            Native.GetWindowThreadProcessId(root == IntPtr.Zero ? hit : root, out hitPid);
                        }
                        if (!Helper.IsOwnPid(hitPid))
                        {
                            Rectangle screen = SystemInformation.VirtualScreen;
                            WorkItem item = new WorkItem();
                            item.Generation = currentGeneration;
                            item.Epoch = currentEpoch;
                            item.Kind = "pointer";
                            item.X = info.pt.X - screen.Left;
                            item.Y = info.pt.Y - screen.Top;
                            item.Button = button;
                            item.At = NowIso();
                            Enqueue(item);
                        }
                    }
                }
            }
            return Native.CallNextHookEx(IntPtr.Zero, code, wParam, lParam);
        }

        private static bool IsModifierVk(uint vk)
        {
            return vk == 0x10 || vk == 0x11 || vk == 0x12
                || vk == 0x5B || vk == 0x5C
                || (vk >= 0xA0 && vk <= 0xA5);
        }

        private static bool IsSafeStructuralKey(string special)
        {
            return special == "Enter" || special == "Tab" || special == "Escape"
                || special == "Backspace" || special == "Delete"
                || special == "ArrowUp" || special == "ArrowDown"
                || special == "ArrowLeft" || special == "ArrowRight"
                || special == "Home" || special == "End"
                || special == "PageUp" || special == "PageDown";
        }

        private static string SpecialKeyName(uint vk)
        {
            switch (vk)
            {
                case 0x08: return "Backspace";
                case 0x09: return "Tab";
                case 0x0D: return "Enter";
                case 0x13: return "Pause";
                case 0x1B: return "Escape";
                case 0x21: return "PageUp";
                case 0x22: return "PageDown";
                case 0x23: return "End";
                case 0x24: return "Home";
                case 0x25: return "ArrowLeft";
                case 0x26: return "ArrowUp";
                case 0x27: return "ArrowRight";
                case 0x28: return "ArrowDown";
                case 0x2C: return "PrintScreen";
                case 0x2D: return "Insert";
                case 0x2E: return "Delete";
                case 0x5D: return "ContextMenu";
                default:
                    if (vk >= 0x70 && vk <= 0x87)
                    {
                        return "F" + (vk - 0x6F).ToString(System.Globalization.CultureInfo.InvariantCulture);
                    }
                    return null;
            }
        }

        private static string LogicalKeyName(uint vk)
        {
            string special = SpecialKeyName(vk);
            if (special != null)
            {
                return special;
            }
            if (vk == 0x20)
            {
                return "Space";
            }
            if (vk >= 0x41 && vk <= 0x5A)
            {
                return ((char)(vk + 32)).ToString();
            }
            if (vk >= 0x30 && vk <= 0x39)
            {
                return ((char)vk).ToString();
            }
            uint mapped = Native.MapVirtualKeyW(vk, 2) & 0xFFFF;
            if (mapped >= 0x21 && mapped < 0x7F)
            {
                return ((char)mapped).ToString();
            }
            return null;
        }

        private static string TranslatePrintable(uint vk, uint scanCode, bool shift, bool altGr, uint frontThread)
        {
            byte[] keyState = new byte[256];
            if (shift)
            {
                keyState[0x10] = 0x80;
                keyState[0xA0] = 0x80;
            }
            if ((Native.GetKeyState(0x14) & 0x0001) != 0)
            {
                keyState[0x14] = 0x01;
            }
            if (altGr)
            {
                keyState[0x11] = 0x80;
                keyState[0x12] = 0x80;
                keyState[0xA5] = 0x80;
            }
            IntPtr hkl = Native.GetKeyboardLayout(frontThread);
            StringBuilder buf = new StringBuilder(8);
            // Bit 2 (0x4): do not mutate keyboard dead-key state (Win10 1607+).
            int rc = Native.ToUnicodeEx(vk, scanCode, keyState, buf, buf.Capacity, 4, hkl);
            if (rc <= 0)
            {
                return null;
            }
            string raw = buf.ToString(0, Math.Min(rc, buf.Length));
            StringBuilder printable = new StringBuilder(raw.Length);
            for (int i = 0; i < raw.Length; i++)
            {
                char ch = raw[i];
                if (ch >= 0x20 && ch != 0x7F)
                {
                    printable.Append(ch);
                }
            }
            return printable.Length > 0 ? printable.ToString() : null;
        }

        private static void CaptureEventFocus(WorkItem item, out uint frontThread)
        {
            frontThread = 0;
            item.FocusGeneration = Volatile.Read(ref focusGeneration);
            IntPtr front = Native.GetForegroundWindow();
            if (front == IntPtr.Zero)
            {
                return;
            }
            IntPtr root = Native.GetAncestor(front, Native.GA_ROOT);
            if (root == IntPtr.Zero)
            {
                root = front;
            }
            item.EventFrontRoot = root;
            uint pid;
            frontThread = Native.GetWindowThreadProcessId(root, out pid);
            item.EventFrontPid = pid;
            if (frontThread != 0)
            {
                Native.GUITHREADINFO gti = new Native.GUITHREADINFO();
                gti.cbSize = Marshal.SizeOf(typeof(Native.GUITHREADINFO));
                if (Native.GetGUIThreadInfo(frontThread, ref gti) && gti.hwndFocus != IntPtr.Zero)
                {
                    item.EventFocusHwnd = gti.hwndFocus;
                    uint focusPid;
                    Native.GetWindowThreadProcessId(gti.hwndFocus, out focusPid);
                    item.EventFocusPid = focusPid;
                    if ((Native.Style(gti.hwndFocus) & Native.ES_PASSWORD) != 0)
                    {
                        item.EventEsPassword = true;
                    }
                    string focusClass = Helper.ClassOfWindow(gti.hwndFocus);
                    item.EventIsStandardEdit = string.Equals(focusClass, "Edit", StringComparison.OrdinalIgnoreCase)
                        || focusClass.StartsWith("RichEdit", StringComparison.OrdinalIgnoreCase)
                        || focusClass.IndexOf(".EDIT.", StringComparison.OrdinalIgnoreCase) >= 0;
                }
            }
        }

        private static IntPtr KeyProc(int code, IntPtr wParam, IntPtr lParam)
        {
            if (code >= 0 && active)
            {
                int msg = wParam.ToInt32();
                if (msg == Native.WM_KEYDOWN || msg == Native.WM_SYSKEYDOWN)
                {
                    Native.KBDLLHOOKSTRUCT info = (Native.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.KBDLLHOOKSTRUCT));
                    if (!UserInput.KeyInjected(info.flags)
                        && !(PickPoint.IsActive && info.vkCode == 0x1B)
                        && !IsModifierVk(info.vkCode))
                    {
                        bool ctrl = (Native.GetAsyncKeyState(0x11) & 0x8000) != 0;
                        bool alt = (Native.GetAsyncKeyState(0x12) & 0x8000) != 0;
                        bool shift = (Native.GetAsyncKeyState(0x10) & 0x8000) != 0;
                        bool meta = (Native.GetAsyncKeyState(0x5B) & 0x8000) != 0
                            || (Native.GetAsyncKeyState(0x5C) & 0x8000) != 0;
                        bool lctrl = (Native.GetAsyncKeyState(0xA2) & 0x8000) != 0;
                        bool ralt = (Native.GetAsyncKeyState(0xA5) & 0x8000) != 0;
                        bool altGr = lctrl && ralt && !meta;
                        string special = SpecialKeyName(info.vkCode);
                        bool shortcut = (ctrl || alt || meta) && !altGr;

                        WorkItem item = new WorkItem();
                        item.Generation = currentGeneration;
                        item.Epoch = currentEpoch;
                        item.At = NowIso();
                        uint frontThread;
                        CaptureEventFocus(item, out frontThread);

                        if (special != null || shortcut)
                        {
                            string keyName = special ?? LogicalKeyName(info.vkCode);
                            if (keyName != null)
                            {
                                List<string> keys = new List<string>();
                                if (ctrl) keys.Add("ctrl");
                                if (alt) keys.Add("alt");
                                if (shift) keys.Add("shift");
                                if (meta) keys.Add("meta");
                                keys.Add(keyName);
                                item.Kind = "key";
                                item.Keys = keys.ToArray();
                                // M3: Exempt only an explicit set of UNMODIFIED structural keys from non-plain suppression
                                // so modified chords like Shift+Insert or Ctrl+Insert cannot leak across password fields.
                                item.IsStructuralKey = special != null && !ctrl && !alt && !shift && !meta && IsSafeStructuralKey(special);
                                Enqueue(item);
                            }
                        }
                        else
                        {
                            string text = TranslatePrintable(info.vkCode, info.scanCode, shift, altGr, frontThread);
                            if (text != null)
                            {
                                item.Kind = "text";
                                item.Text = text;
                                Enqueue(item);
                            }
                        }
                    }
                }
            }
            return Native.CallNextHookEx(IntPtr.Zero, code, wParam, lParam);
        }

        private static void OnForegroundEvent(
            IntPtr hWinEventHook, uint eventType, IntPtr hwnd,
            int idObject, int idChild, uint dwEventThread, uint dwmsEventTime)
        {
            Interlocked.Increment(ref focusGeneration);
            if (!active || idObject != 0 || idChild != 0 || hwnd == IntPtr.Zero)
            {
                return;
            }
            WorkItem item = new WorkItem();
            item.Generation = currentGeneration;
            item.Epoch = currentEpoch;
            item.Kind = "window";
            item.WindowHandle = hwnd;
            item.At = NowIso();
            Enqueue(item);
        }

        private static void OnFocusEvent(
            IntPtr hWinEventHook, uint eventType, IntPtr hwnd,
            int idObject, int idChild, uint dwEventThread, uint dwmsEventTime)
        {
            Interlocked.Increment(ref focusGeneration);
        }

        /// <summary>
        /// Authoritative Windows password-field classification for recorded
        /// text (BOFF-19528, DR10): ALWAYS returns "secret" when event-time
        /// ES_PASSWORD or corroborated UIA IsPassword is true; returns "plain"
        /// ONLY when event-time recipient identity (focus generation, root HWND,
        /// focus HWND, PID) matches the corroborated UIA Edit/Document/ComboBox
        /// with IsPassword == false within the bounded UIA timeout; otherwise
        /// fails closed to "unknown".
        /// </summary>
        private static string ClassifyFocusedFieldSecret(WorkItem item)
        {
            try
            {
                if (item.EventEsPassword)
                {
                    return "secret";
                }
                if (!Helper.IsUserDesktopActive())
                {
                    return "unknown";
                }
                if (item.EventFrontRoot == IntPtr.Zero || item.EventFrontPid == 0
                    || item.EventFocusHwnd == IntPtr.Zero || item.EventFocusPid == 0
                    || !item.EventIsStandardEdit
                    || Helper.IsOwnPid(item.EventFrontPid) || Helper.IsElevatedPid(item.EventFrontPid)
                    || Helper.IsElevatedPid(item.EventFocusPid))
                {
                    return "unknown";
                }
                // Confirm focus did not shift between keystroke capture and classification.
                if (Volatile.Read(ref focusGeneration) != item.FocusGeneration)
                {
                    return "unknown";
                }
                Native.GUITHREADINFO liveGti = new Native.GUITHREADINFO();
                liveGti.cbSize = Marshal.SizeOf(typeof(Native.GUITHREADINFO));
                if (!Native.GetGUIThreadInfo(0, ref liveGti) || liveGti.hwndFocus != item.EventFocusHwnd)
                {
                    return "unknown";
                }
                IntPtr liveActiveRoot = liveGti.hwndActive != IntPtr.Zero
                    ? Native.GetAncestor(liveGti.hwndActive, Native.GA_ROOT)
                    : IntPtr.Zero;
                if (liveActiveRoot == IntPtr.Zero) liveActiveRoot = liveGti.hwndActive;
                if (liveActiveRoot != item.EventFrontRoot)
                {
                    return "unknown";
                }
                if (!Helper.HasUia())
                {
                    return "unknown";
                }
                // Cap concurrent UIA probes so a hung UIA provider cannot pile up ThreadPool work.
                if (Interlocked.Increment(ref activeUiaProbes) > MaxUiaProbes)
                {
                    Interlocked.Decrement(ref activeUiaProbes);
                    return "unknown";
                }
                string uiaResult = "unknown";
                ManualResetEvent done = new ManualResetEvent(false);
                try
                {
                    ThreadPool.QueueUserWorkItem(delegate
                    {
                        try
                        {
                            AutomationElement focused = AutomationElement.FocusedElement;
                            if (focused != null)
                            {
                                object isPassword = focused.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty, true);
                                if (isPassword is bool)
                                {
                                    if ((bool)isPassword)
                                    {
                                        uiaResult = "secret";
                                    }
                                    else
                                    {
                                        int uiaPid = focused.Current.ProcessId;
                                        int uiaHwndInt = focused.Current.NativeWindowHandle;
                                        // Require positive native HWND + PID corroboration (never default true on windowless host).
                                        if (uiaPid > 0 && (uint)uiaPid == item.EventFocusPid && uiaHwndInt != 0)
                                        {
                                            IntPtr uiaHwnd = new IntPtr(uiaHwndInt);
                                            IntPtr uiaRoot = Native.GetAncestor(uiaHwnd, Native.GA_ROOT);
                                            if (uiaRoot == IntPtr.Zero) uiaRoot = uiaHwnd;
                                            ControlType ct = focused.Current.ControlType;
                                            if (uiaHwnd == item.EventFocusHwnd && uiaRoot == item.EventFrontRoot
                                                && (ct == ControlType.Edit || ct == ControlType.Document || ct == ControlType.ComboBox))
                                            {
                                                uiaResult = "plain";
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        catch (Exception)
                        {
                            uiaResult = "unknown";
                        }
                        finally
                        {
                            Interlocked.Decrement(ref activeUiaProbes);
                            try { done.Set(); } catch (ObjectDisposedException) { }
                        }
                    });
                    if (!done.WaitOne(UiaClassifyTimeoutMs))
                    {
                        return "unknown";
                    }
                }
                finally
                {
                    done.Close();
                }
                if (uiaResult == "secret")
                {
                    return "secret";
                }
                // Re-verify live focus HWND, root, ES_PASSWORD, PID, and focusGeneration after UIA returned before trusting "plain".
                if (uiaResult == "plain" && Volatile.Read(ref focusGeneration) == item.FocusGeneration)
                {
                    if (!Native.IsWindow(item.EventFocusHwnd))
                    {
                        return "unknown";
                    }
                    if ((Native.Style(item.EventFocusHwnd) & Native.ES_PASSWORD) != 0)
                    {
                        return "secret";
                    }
                    Native.GUITHREADINFO afterGti = new Native.GUITHREADINFO();
                    afterGti.cbSize = Marshal.SizeOf(typeof(Native.GUITHREADINFO));
                    if (Native.GetGUIThreadInfo(0, ref afterGti) && afterGti.hwndFocus == item.EventFocusHwnd)
                    {
                        uint afterFocusPid;
                        Native.GetWindowThreadProcessId(afterGti.hwndFocus, out afterFocusPid);
                        IntPtr afterRoot = afterGti.hwndActive != IntPtr.Zero
                            ? Native.GetAncestor(afterGti.hwndActive, Native.GA_ROOT)
                            : IntPtr.Zero;
                        if (afterRoot == IntPtr.Zero) afterRoot = afterGti.hwndActive;
                        if (afterRoot == item.EventFrontRoot && afterFocusPid == item.EventFocusPid)
                        {
                            return "plain";
                        }
                    }
                }
                return "unknown";
            }
            catch (Exception)
            {
                return "unknown";
            }
        }

        private static void WorkerLoop()
        {
            while (!shutdown)
            {
                WorkItem item = null;
                lock (queueLock)
                {
                    if (queue.Count > 0)
                    {
                        item = queue.Dequeue();
                    }
                }
                if (item == null)
                {
                    queueSignal.WaitOne(500);
                    continue;
                }
                if (!active || shutdown || item.Generation != currentGeneration || item.Epoch != InputHooks.RevocationEpoch)
                {
                    continue;
                }
                try
                {
                    ProcessItem(item);
                }
                catch (Exception)
                {
                    // Never kill the worker thread on a transient UIA/Win32 failure.
                }
            }
        }

        private static void ProcessItem(WorkItem item)
        {
            if (!IsActiveFor(item.Generation, item.Epoch) || item.Epoch != InputHooks.RevocationEpoch)
            {
                return;
            }
            Dictionary<string, object> payload = new Dictionary<string, object>();
            if (item.Kind == "pointer")
            {
                if (item.X < -32767 || item.X > 32767 || item.Y < -32767 || item.Y > 32767)
                {
                    return;
                }
                payload["kind"] = "pointer";
                payload["x"] = item.X;
                payload["y"] = item.Y;
                payload["button"] = item.Button;
                payload["count"] = 1;
                payload["at"] = item.At;
                Helper.EmitRecordInput(item.Generation, item.Epoch, payload);
                return;
            }
            if (item.Kind == "key")
            {
                if (item.Keys == null || item.Keys.Length == 0 || item.Keys.Length > 8)
                {
                    return;
                }
                // Printable and modified shortcut chords are suppressed unless the recipient field is affirmatively plain.
                if (!item.IsStructuralKey && ClassifyFocusedFieldSecret(item) != "plain")
                {
                    return;
                }
                payload["kind"] = "key";
                payload["keys"] = item.Keys;
                payload["at"] = item.At;
                Helper.EmitRecordInput(item.Generation, item.Epoch, payload);
                return;
            }
            if (item.Kind == "text")
            {
                if (string.IsNullOrEmpty(item.Text))
                {
                    return;
                }
                string fieldSecret = ClassifyFocusedFieldSecret(item);
                if (!IsActiveFor(item.Generation, item.Epoch) || item.Epoch != InputHooks.RevocationEpoch)
                {
                    return;
                }
                payload["kind"] = "text";
                // DR10: never emit raw text across stdout IPC unless affirmatively classified "plain".
                payload["text"] = fieldSecret == "plain"
                    ? (item.Text.Length <= 1000 ? item.Text : item.Text.Substring(0, 1000))
                    : "*";
                payload["fieldSecret"] = fieldSecret;
                payload["at"] = item.At;
                Helper.EmitRecordInput(item.Generation, item.Epoch, payload);
                return;
            }
            if (item.Kind == "window")
            {
                IntPtr root = Native.GetAncestor(item.WindowHandle, Native.GA_ROOT);
                if (root == IntPtr.Zero)
                {
                    root = item.WindowHandle;
                }
                if (!Native.IsWindow(root))
                {
                    return;
                }
                uint pid;
                Native.GetWindowThreadProcessId(root, out pid);
                if (pid == 0 || Helper.IsOwnPid(pid))
                {
                    return;
                }
                string processName = Helper.SanitizeDisplay(Helper.ProcessNameOfPid(pid), 1024);
                string app = processName.Length > 0 ? Helper.SanitizeDisplay(Helper.ExeNameOfPid(pid, processName), 1024) : "";
                if (app.Length == 0)
                {
                    return;
                }
                string title = Helper.SanitizeDisplay(Helper.TitleOfWindow(root), 1024);
                if (root == lastFgHwnd && title == lastFgTitle)
                {
                    return;
                }
                lastFgHwnd = root;
                lastFgTitle = title;
                payload["kind"] = "window";
                payload["app"] = app;
                if (title.Length > 0)
                {
                    payload["title"] = title;
                }
                if (processName.Length > 0)
                {
                    payload["processName"] = processName;
                }
                payload["at"] = item.At;
                Helper.EmitRecordInput(item.Generation, item.Epoch, payload);
            }
        }
    }

    /// <summary>
    /// Native click-swallowing point picker (BOFF-19528): installs temporary
    /// WH_MOUSE_LL and WH_KEYBOARD_LL hooks on the dedicated InputHooks thread
    /// that swallow the next mouse down + matching mouse up so the target
    /// Windows app never receives the click, and cancels cleanly on Escape,
    /// timeout, or token-scoped pick_cancel without leaking an orphan up edge.
    /// </summary>
    internal static class PickPoint
    {
        private const int MaxDrainMs = 5000;

        private static readonly object pickLock = new object();
        private static readonly Native.LowLevelHookProc mouseProc = MouseProc;
        private static readonly Native.LowLevelHookProc keyProc = KeyProc;
        private static IntPtr mouseHook = IntPtr.Zero;
        private static IntPtr keyHook = IntPtr.Zero;
        private static System.Windows.Forms.Timer timer;
        private static object pendingId;
        private static int currentPickToken;
        private static int armedEpoch;
        private static long activeDeadlineTick;
        private static volatile bool active;
        private static volatile bool settled = true;
        // Owed mouse-up drain state is intentionally independent of the active pick
        // token so timeout, cancellation, or a replacement pick cannot drop or misattribute
        // a swallowed release.
        private static int owedUpMsg;
        private static int owedUpPickToken;
        private static long owedDrainDeadlineTick;
        private static int pickedX;
        private static int pickedY;
        private static string pickedButton;

        public static bool IsActive
        {
            get { return active && !settled; }
        }

        /// <summary>Synchronously revoke active pick acceptance from any thread, atomic with Start activation.</summary>
        public static void RevokeNow()
        {
            lock (pickLock)
            {
                settled = true;
                active = false;
            }
        }

        private static void ScheduleNextDeadline()
        {
            long now = Stopwatch.GetTimestamp();
            long nextTick = long.MaxValue;
            if (!settled && activeDeadlineTick < nextTick)
            {
                nextTick = activeDeadlineTick;
            }
            if (owedUpMsg != 0 && owedDrainDeadlineTick < nextTick)
            {
                nextTick = owedDrainDeadlineTick;
            }
            DisposeTimer();
            if (nextTick == long.MaxValue)
            {
                return;
            }
            long remainingTicks = nextTick - now;
            int waitMs = remainingTicks <= 0
                ? 1
                : (int)Math.Max(1, Math.Min(119000, (remainingTicks * 1000L) / Stopwatch.Frequency));
            timer = new System.Windows.Forms.Timer();
            timer.Interval = waitMs;
            timer.Tick += OnTimerTick;
            timer.Start();
        }

        public static string Start(object requestId, int pickToken, int timeoutMs, long deadlineTick, int expectedEpoch)
        {
            // Settle any previous pick as null without discarding an owed mouse-up drain.
            SettleResult(null);
            if (owedUpMsg != 0 && Stopwatch.GetTimestamp() >= owedDrainDeadlineTick)
            {
                owedUpMsg = 0;
                owedUpPickToken = 0;
                pickedButton = null;
            }
            if (!StewardControls.IsRunning || Stopwatch.GetTimestamp() >= deadlineTick || InputHooks.RevocationEpoch != expectedEpoch)
            {
                // Controls stopped, already expired, or revoked before reaching the hook STA: reply null with a single owner.
                Dictionary<string, object> expiredReply = new Dictionary<string, object>();
                expiredReply["id"] = requestId;
                expiredReply["ok"] = true;
                expiredReply["point"] = null;
                ThreadPool.QueueUserWorkItem(delegate { Helper.WriteSafe(expiredReply); });
                MaybeUnhookWhenIdle();
                return null;
            }
            bool installedMouse = false;
            bool installedKey = false;
            try
            {
                IntPtr module = Native.GetModuleHandleW(null);
                if (mouseHook == IntPtr.Zero)
                {
                    mouseHook = Native.SetWindowsHookExW(Native.WH_MOUSE_LL, mouseProc, module, 0);
                    if (mouseHook == IntPtr.Zero)
                    {
                        return "cannot install pick_point mouse hook (error " + Marshal.GetLastWin32Error() + ")";
                    }
                    installedMouse = true;
                }
                if (keyHook == IntPtr.Zero)
                {
                    keyHook = Native.SetWindowsHookExW(Native.WH_KEYBOARD_LL, keyProc, module, 0);
                    if (keyHook == IntPtr.Zero)
                    {
                        int err = Marshal.GetLastWin32Error();
                        if (installedMouse && owedUpMsg == 0)
                        {
                            Native.UnhookWindowsHookEx(mouseHook);
                            mouseHook = IntPtr.Zero;
                        }
                        return "cannot install pick_point keyboard hook (error " + err + ")";
                    }
                    installedKey = true;
                }
                bool activated = false;
                lock (pickLock)
                {
                    if (StewardControls.IsRunning && Stopwatch.GetTimestamp() < deadlineTick && InputHooks.RevocationEpoch == expectedEpoch)
                    {
                        // Atomic activation under pickLock: assign pendingId only once armed.
                        pendingId = requestId;
                        currentPickToken = pickToken;
                        armedEpoch = expectedEpoch;
                        activeDeadlineTick = deadlineTick;
                        pickedButton = null;
                        settled = false;
                        active = true;
                        activated = true;
                    }
                }
                if (!activated)
                {
                    if (installedKey) UnhookKey();
                    if (installedMouse && owedUpMsg == 0 && mouseHook != IntPtr.Zero)
                    {
                        Native.UnhookWindowsHookEx(mouseHook);
                        mouseHook = IntPtr.Zero;
                    }
                    Dictionary<string, object> expiredReply = new Dictionary<string, object>();
                    expiredReply["id"] = requestId;
                    expiredReply["ok"] = true;
                    expiredReply["point"] = null;
                    ThreadPool.QueueUserWorkItem(delegate { Helper.WriteSafe(expiredReply); });
                    return null;
                }
                ScheduleNextDeadline();
                return null;
            }
            catch (Exception ex)
            {
                lock (pickLock)
                {
                    pendingId = null;
                    settled = true;
                    active = false;
                }
                DisposeTimer();
                if (installedKey)
                {
                    UnhookKey();
                }
                if (installedMouse && owedUpMsg == 0 && mouseHook != IntPtr.Zero)
                {
                    Native.UnhookWindowsHookEx(mouseHook);
                    mouseHook = IntPtr.Zero;
                }
                return "pick_point setup failed: " + ex.Message;
            }
        }

        private static void DisposeTimer()
        {
            if (timer != null)
            {
                timer.Stop();
                timer.Dispose();
                timer = null;
            }
        }

        private static void OnTimerTick(object sender, EventArgs e)
        {
            long now = Stopwatch.GetTimestamp();
            if (!settled && now >= activeDeadlineTick)
            {
                // Timeout never fabricates a successful click without swallowing the matching up.
                SettleResult(null);
                UnhookKey();
            }
            if (owedUpMsg != 0 && now >= owedDrainDeadlineTick)
            {
                owedUpMsg = 0;
                owedUpPickToken = 0;
                pickedButton = null;
            }
            if (settled && owedUpMsg == 0)
            {
                MaybeUnhookWhenIdle();
                return;
            }
            ScheduleNextDeadline();
        }

        public static void Cancel(int pickToken)
        {
            if (pickToken != 0 && currentPickToken != 0 && pickToken != currentPickToken)
            {
                return;
            }
            SettleResult(null);
            UnhookKey();
            if (owedUpMsg != 0)
            {
                if (Stopwatch.GetTimestamp() >= owedDrainDeadlineTick)
                {
                    owedUpMsg = 0;
                    owedUpPickToken = 0;
                    pickedButton = null;
                }
                else
                {
                    ScheduleNextDeadline();
                    return;
                }
            }
            MaybeUnhookWhenIdle();
        }

        private static void UnhookKey()
        {
            if (keyHook != IntPtr.Zero)
            {
                Native.UnhookWindowsHookEx(keyHook);
                keyHook = IntPtr.Zero;
            }
        }

        private static void MaybeUnhookWhenIdle()
        {
            if (!settled || owedUpMsg != 0)
            {
                return;
            }
            active = false;
            pickedButton = null;
            currentPickToken = 0;
            DisposeTimer();
            UnhookKey();
            if (mouseHook != IntPtr.Zero)
            {
                Native.UnhookWindowsHookEx(mouseHook);
                mouseHook = IntPtr.Zero;
            }
        }

        public static void ForceUnhookAll()
        {
            SettleResult(null);
            active = false;
            owedUpMsg = 0;
            owedUpPickToken = 0;
            pickedButton = null;
            currentPickToken = 0;
            DisposeTimer();
            UnhookKey();
            if (mouseHook != IntPtr.Zero)
            {
                Native.UnhookWindowsHookEx(mouseHook);
                mouseHook = IntPtr.Zero;
            }
        }

        private static void SettleResult(Dictionary<string, object> point)
        {
            object id;
            lock (pickLock)
            {
                settled = true;
                id = pendingId;
                pendingId = null;
            }
            if (id == null)
            {
                return;
            }
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["id"] = id;
            reply["ok"] = true;
            reply["point"] = point;
            ThreadPool.QueueUserWorkItem(delegate { Helper.WriteSafe(reply); });
        }

        private static IntPtr MouseProc(int code, IntPtr wParam, IntPtr lParam)
        {
            if (code >= 0 && (active || owedUpMsg != 0))
            {
                Native.MSLLHOOKSTRUCT info = (Native.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.MSLLHOOKSTRUCT));
                if (!UserInput.MouseInjected(info.flags))
                {
                    int msg = wParam.ToInt32();
                    // Expire stale owed drain state before matching any mouse-up edge.
                    if (owedUpMsg != 0 && Stopwatch.GetTimestamp() >= owedDrainDeadlineTick)
                    {
                        owedUpMsg = 0;
                        owedUpPickToken = 0;
                        pickedButton = null;
                        MaybeUnhookWhenIdle();
                    }
                    if (owedUpMsg != 0 && msg == owedUpMsg)
                    {
                        int ownerToken = owedUpPickToken;
                        owedUpMsg = 0;
                        owedUpPickToken = 0;
                        // M5: Linearize pick result settlement with RevokeNow under pickLock (no pipe I/O under lock).
                        object settledId = null;
                        Dictionary<string, object> settledPoint = null;
                        lock (pickLock)
                        {
                            if (active && !settled && InputHooks.RevocationEpoch == armedEpoch
                                && ownerToken != 0 && ownerToken == currentPickToken)
                            {
                                settled = true;
                                settledId = pendingId;
                                pendingId = null;
                                if (pickedButton != null && Stopwatch.GetTimestamp() < activeDeadlineTick)
                                {
                                    settledPoint = new Dictionary<string, object>();
                                    settledPoint["x"] = pickedX;
                                    settledPoint["y"] = pickedY;
                                    settledPoint["button"] = pickedButton;
                                }
                            }
                        }
                        if (settledId != null)
                        {
                            Dictionary<string, object> reply = new Dictionary<string, object>();
                            reply["id"] = settledId;
                            reply["ok"] = true;
                            reply["point"] = settledPoint;
                            ThreadPool.QueueUserWorkItem(delegate { Helper.WriteSafe(reply); });
                        }
                        MaybeUnhookWhenIdle();
                        return new IntPtr(1);
                    }
                    if (owedUpMsg == 0 && active && !settled
                        && (msg == Native.WM_LBUTTONDOWN || msg == Native.WM_RBUTTONDOWN || msg == Native.WM_MBUTTONDOWN))
                    {
                        // Never swallow clicks on our own recording Stop button.
                        IntPtr hit = Native.WindowFromPoint(info.pt);
                        if (hit != IntPtr.Zero)
                        {
                            IntPtr hitRoot = Native.GetAncestor(hit, Native.GA_ROOT);
                            uint hitPid;
                            Native.GetWindowThreadProcessId(hitRoot == IntPtr.Zero ? hit : hitRoot, out hitPid);
                            if (Helper.IsOwnPid(hitPid))
                            {
                                return Native.CallNextHookEx(IntPtr.Zero, code, wParam, lParam);
                            }
                        }
                        // M5: Linearize mouse-down swallow decision with RevokeNow under pickLock.
                        bool expired = false;
                        bool swallow = false;
                        lock (pickLock)
                        {
                            if (!active || settled || InputHooks.RevocationEpoch != armedEpoch)
                            {
                                return Native.CallNextHookEx(IntPtr.Zero, code, wParam, lParam);
                            }
                            if (Stopwatch.GetTimestamp() >= activeDeadlineTick)
                            {
                                expired = true;
                            }
                            else
                            {
                                Rectangle screen = SystemInformation.VirtualScreen;
                                pickedX = info.pt.X - screen.Left;
                                pickedY = info.pt.Y - screen.Top;
                                if (msg == Native.WM_LBUTTONDOWN)
                                {
                                    pickedButton = "left";
                                    owedUpMsg = Native.WM_LBUTTONUP;
                                }
                                else if (msg == Native.WM_RBUTTONDOWN)
                                {
                                    pickedButton = "right";
                                    owedUpMsg = Native.WM_RBUTTONUP;
                                }
                                else
                                {
                                    pickedButton = "middle";
                                    owedUpMsg = Native.WM_MBUTTONUP;
                                }
                                owedUpPickToken = currentPickToken;
                                owedDrainDeadlineTick = Stopwatch.GetTimestamp() + (long)((MaxDrainMs * (double)Stopwatch.Frequency) / 1000.0);
                                swallow = true;
                            }
                        }
                        if (expired)
                        {
                            SettleResult(null);
                            MaybeUnhookWhenIdle();
                            return Native.CallNextHookEx(IntPtr.Zero, code, wParam, lParam);
                        }
                        if (swallow)
                        {
                            ScheduleNextDeadline();
                            return new IntPtr(1);
                        }
                    }
                }
            }
            return Native.CallNextHookEx(IntPtr.Zero, code, wParam, lParam);
        }

        private static IntPtr KeyProc(int code, IntPtr wParam, IntPtr lParam)
        {
            if (code >= 0 && active && !settled)
            {
                int msg = wParam.ToInt32();
                if (msg == Native.WM_KEYDOWN || msg == Native.WM_SYSKEYDOWN)
                {
                    Native.KBDLLHOOKSTRUCT info = (Native.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.KBDLLHOOKSTRUCT));
                    if (!UserInput.KeyInjected(info.flags) && info.vkCode == 0x1B)
                    {
                        // M5 + M6: Check active state and monotonic deadline under pickLock before swallowing Escape.
                        bool expired = false;
                        bool shouldCancel = false;
                        lock (pickLock)
                        {
                            if (!active || settled || InputHooks.RevocationEpoch != armedEpoch)
                            {
                                return Native.CallNextHookEx(IntPtr.Zero, code, wParam, lParam);
                            }
                            if (Stopwatch.GetTimestamp() >= activeDeadlineTick)
                            {
                                expired = true;
                            }
                            else
                            {
                                shouldCancel = true;
                            }
                        }
                        if (expired)
                        {
                            SettleResult(null);
                            UnhookKey();
                            MaybeUnhookWhenIdle();
                            return Native.CallNextHookEx(IntPtr.Zero, code, wParam, lParam);
                        }
                        if (shouldCancel)
                        {
                            Cancel(0);
                            return new IntPtr(1);
                        }
                    }
                }
            }
            return Native.CallNextHookEx(IntPtr.Zero, code, wParam, lParam);
        }
    }

    internal static class StewardControls
    {
        public const string HotkeyLabel = "Ctrl+Alt+Shift+K";
        private const int HotkeyId = 0x5D31;
        private const uint VK_K = 0x4B;
        private const int BorderWidth = 4;

        private static Thread thread;
        private static ControlWindow window;
        private static volatile bool controlsExited;
        private static readonly ManualResetEvent started = new ManualResetEvent(false);
        private static readonly ManualResetEvent stopped = new ManualResetEvent(false);

        public static bool IsRunning
        {
            get
            {
                ControlWindow current = window;
                return !controlsExited && current != null && current.IsHandleCreated && !current.IsDisposed;
            }
        }

        public static void Start()
        {
            controlsExited = false;
            thread = new Thread(Loop);
            thread.IsBackground = true;
            thread.Name = "steward-controls";
            thread.SetApartmentState(ApartmentState.STA);
            thread.Start();
            // The hotkey must be live before the first action; the thread
            // creates one invisible window, which takes milliseconds.
            started.WaitOne(5000);
        }

        public static void Stop()
        {
            try
            {
                Post(delegate
                {
                    StopChildWatchOnUiThread();
                    window.HideAll();
                    Application.ExitThread();
                });
                stopped.WaitOne(500);
            }
            catch (OpException)
            {
                // never started
            }
        }

        private static IntPtr childWinEventHook = IntPtr.Zero;
        private static Native.WinEventDelegate childWinEventProc;
        private static IntPtr watchedRootHandle = IntPtr.Zero;
        private static uint watchedRootPid = 0;
        private static HashSet<IntPtr> watchedInitialChildren = new HashSet<IntPtr>();
        private static int sawChildWindowEvent = 0;

        private static void OnChildWinEvent(
            IntPtr hWinEventHook, uint eventType, IntPtr hwnd,
            int idObject, int idChild, uint dwEventThread, uint dwmsEventTime)
        {
            if (idObject != 0 || idChild != 0 || hwnd == IntPtr.Zero || hwnd == watchedRootHandle)
            {
                return;
            }
            if (eventType != Native.EVENT_OBJECT_CREATE
                && eventType != Native.EVENT_OBJECT_DESTROY
                && eventType != Native.EVENT_OBJECT_SHOW
                && eventType != Native.EVENT_OBJECT_HIDE
                && eventType != Native.EVENT_OBJECT_LOCATIONCHANGE
                && eventType != Native.EVENT_OBJECT_PARENTCHANGE)
            {
                return;
            }
            // WINEVENT_OUTOFCONTEXT delivers asynchronously: if a transient
            // window was already destroyed before delivery, or if ANY window
            // reparent occurred (where the child may have been reparented into
            // and back out of the watched tree before delivery), fail closed so
            // foreign child pixels cannot escape detection.
            if (eventType == Native.EVENT_OBJECT_PARENTCHANGE)
            {
                Interlocked.Exchange(ref sawChildWindowEvent, 1);
                return;
            }
            if (!Native.IsWindow(hwnd))
            {
                if (eventType != Native.EVENT_OBJECT_LOCATIONCHANGE)
                {
                    Interlocked.Exchange(ref sawChildWindowEvent, 1);
                }
                return;
            }
            // For live HWNDs on non-reparent events, only invalidate when the
            // event affects the watched window's hierarchy (or a child that
            // belonged to it when capture started); unrelated desktop window
            // trees are ignored.
            IntPtr root = Native.GetAncestor(hwnd, Native.GA_ROOT);
            bool inWatchedTree = (root == watchedRootHandle) || watchedInitialChildren.Contains(hwnd);
            if (!inWatchedTree)
            {
                return;
            }
            uint pid;
            Native.GetWindowThreadProcessId(hwnd, out pid);
            if (pid == 0 || pid != watchedRootPid)
            {
                Interlocked.Exchange(ref sawChildWindowEvent, 1);
            }
        }

        private static bool StopChildWatchOnUiThread()
        {
            if (childWinEventHook != IntPtr.Zero)
            {
                Application.DoEvents();
                Native.UnhookWinEvent(childWinEventHook);
                childWinEventHook = IntPtr.Zero;
            }
            watchedRootHandle = IntPtr.Zero;
            watchedRootPid = 0;
            watchedInitialChildren.Clear();
            return Interlocked.Exchange(ref sawChildWindowEvent, 0) != 0;
        }

        /// <summary>
        /// Install an out-of-context WinEvent hook on the STA controls thread
        /// to observe any foreign child window create/destroy/show/hide/move/
        /// reparent event while PrintWindow captures `rootHandle` (BOFF-18783 / DR10).
        /// </summary>
        public static void StartChildWatch(IntPtr rootHandle, uint rootPid)
        {
            ControlWindow current = window;
            if (current == null || !current.IsHandleCreated)
            {
                throw new OpException("DESK_OFFLINE",
                    "child-window provenance watch cannot run without the helper controls thread");
            }
            bool installed = false;
            current.Invoke((MethodInvoker)delegate
            {
                StopChildWatchOnUiThread();
                watchedRootHandle = rootHandle;
                watchedRootPid = rootPid;
                watchedInitialChildren.Clear();
                Native.EnumChildWindows(rootHandle, delegate (IntPtr child, IntPtr unused)
                {
                    watchedInitialChildren.Add(child);
                    return true;
                }, IntPtr.Zero);
                Interlocked.Exchange(ref sawChildWindowEvent, 0);
                if (childWinEventProc == null)
                {
                    childWinEventProc = new Native.WinEventDelegate(OnChildWinEvent);
                }
                childWinEventHook = Native.SetWinEventHook(
                    Native.EVENT_OBJECT_CREATE,
                    Native.EVENT_OBJECT_PARENTCHANGE,
                    IntPtr.Zero,
                    childWinEventProc,
                    0,
                    0,
                    Native.WINEVENT_OUTOFCONTEXT | Native.WINEVENT_SKIPOWNPROCESS);
                installed = childWinEventHook != IntPtr.Zero;
            });
            if (!installed)
            {
                throw new OpException("DESK_OFFLINE",
                    "could not install child-window provenance hook for scoped screenshot");
            }
        }

        public static bool StopChildWatch()
        {
            ControlWindow current = window;
            if (current == null || !current.IsHandleCreated)
            {
                return true;
            }
            bool saw = false;
            current.Invoke((MethodInvoker)delegate
            {
                saw = StopChildWatchOnUiThread();
            });
            return saw;
        }

        /// <summary>holder: who is in control; product: what the menu item stops; mode: control | viewing | recording.</summary>
        public static void Show(string holder, string product, string mode)
        {
            Post(delegate { window.ShowIndicator(holder, product, mode); });
        }

        /// <summary>Show ("person", "person, Steward", or "") or clear (null) the live-view state (BOFF-19327).</summary>
        public static void SetViewing(string viewers)
        {
            Post(delegate { window.SetViewing(viewers); });
        }

        /// <summary>Show or clear (null) the recording indicator independently of control and viewing (BOFF-19528).</summary>
        public static void SetRecording(string label)
        {
            Post(delegate { window.SetRecording(label); });
        }

        /// <summary>
        /// Synchronously confirm BOTH the recording banner AND Stop button are
        /// visible for `generation` before hooks are armed. Fails closed if the
        /// controls window or either overlay cannot be confirmed visible.
        /// </summary>
        public static void SetInputRecording(int generation)
        {
            ControlWindow current = window;
            if (current == null || !current.IsHandleCreated || current.IsDisposed)
            {
                throw new OpException("DESK_OFFLINE",
                    "cannot start native recording: the recording banner and Stop button are unavailable");
            }
            bool visible = false;
            try
            {
                current.Invoke((MethodInvoker)delegate
                {
                    current.SetInputRecording(generation);
                    visible = current.HasVisibleRecordingStopUi;
                });
            }
            catch (Exception ex)
            {
                throw new OpException("DESK_OFFLINE",
                    "cannot start native recording: failed to display recording banner (" + ex.Message + ")");
            }
            if (!visible)
            {
                throw new OpException("DESK_OFFLINE",
                    "cannot start native recording: recording banner and Stop button could not be confirmed visible");
            }
        }

        /// <summary>Generation-scoped rollback/stop: clears the input-recording UI only if `generation` owns it.</summary>
        public static void ClearInputRecordingIfGeneration(int generation)
        {
            ControlWindow current = window;
            if (current == null || !current.IsHandleCreated || current.IsDisposed)
            {
                return;
            }
            try
            {
                current.Invoke((MethodInvoker)delegate
                {
                    current.ClearInputRecordingIfGeneration(generation);
                });
            }
            catch (Exception)
            {
                // controls thread exiting
            }
        }

        public static void Hide()
        {
            Post(delegate { window.HideIndicator(); });
        }

        /// <summary>Outline a rectangle (screen coordinates) for a while (contract v3 `highlight`). Never acts.</summary>
        public static void Highlight(Rectangle bounds, int durationMs)
        {
            Post(delegate { window.ShowHighlight(bounds, durationMs); });
        }

        private static void Post(MethodInvoker call)
        {
            ControlWindow current = window;
            if (current == null || !current.IsHandleCreated)
            {
                throw new OpException("DESK_OFFLINE", "the Steward indicator is not running");
            }
            current.BeginInvoke(call);
        }

        private static void Loop()
        {
            try
            {
                window = new ControlWindow();
                IntPtr handle = window.Handle; // creates the window on this thread
                if (!Native.RegisterHotKey(handle, HotkeyId, Native.MOD_CONTROL | Native.MOD_ALT | Native.MOD_SHIFT | Native.MOD_NOREPEAT, VK_K))
                {
                    Helper.Emit("notice", "message",
                        "the kill hotkey " + HotkeyLabel + " is taken by another program (error " + Marshal.GetLastWin32Error()
                        + "); stop the Steward from the tray icon or with `vibe desk kill`");
                }
                started.Set();
                Application.Run();
                Native.UnregisterHotKey(handle, HotkeyId);
            }
            catch (Exception ex)
            {
                started.Set();
                Helper.Emit("notice", "message", "the Steward indicator and kill hotkey could not start: " + ex.Message);
            }
            finally
            {
                // M4: Unconditionally mark controls exited and bump revocation epoch BEFORE
                // teardown so an in-flight record_start can never arm after the Stop UI pump exits.
                controlsExited = true;
                bool hadActive = VibeDeskWindows.RecordInput.IsRecordingActive || PickPoint.IsActive;
                int stopEpoch = InputHooks.EmergencyStop();
                if (hadActive)
                {
                    ThreadPool.QueueUserWorkItem(delegate
                    {
                        Dictionary<string, object> msg = new Dictionary<string, object>();
                        msg["event"] = "kill";
                        msg["source"] = "indicator";
                        msg["epoch"] = stopEpoch;
                        Helper.WriteSafe(msg);
                    });
                }
                if (window != null)
                {
                    try { window.Dispose(); } catch (Exception) { }
                    window = null;
                }
                stopped.Set();
            }
        }

        /// <summary>Invisible window that owns the hotkey and the indicator.</summary>
        private sealed class ControlWindow : Form
        {
            private readonly List<Form> overlays = new List<Form>();
            private readonly List<Form> highlight = new List<Form>();
            private System.Windows.Forms.Timer highlightTimer;
            private NotifyIcon tray;
            private ContextMenu trayMenu;
            private string controlHolder;
            private string controlProduct;
            private string controlMode = "control";
            private bool isViewing;
            private string viewingViewers = "";
            private string recordingLabel;
            private int inputRecordingGeneration;
            private Overlay bannerOverlay;
            private Overlay stopButtonOverlay;
            private bool suppressOverlayCloseHook;

            public bool HasVisibleRecordingStopUi
            {
                get
                {
                    return bannerOverlay != null && !bannerOverlay.IsDisposed && bannerOverlay.Visible
                        && stopButtonOverlay != null && !stopButtonOverlay.IsDisposed && stopButtonOverlay.Visible;
                }
            }

            private const int HighlightWidth = 3;

            public void ShowHighlight(Rectangle element, int durationMs)
            {
                HideHighlight();
                Rectangle b = Rectangle.Inflate(element, HighlightWidth, HighlightWidth);
                highlight.Add(Overlay.Bar(new Rectangle(b.Left, b.Top, b.Width, HighlightWidth), Overlay.HighlightColor));
                highlight.Add(Overlay.Bar(new Rectangle(b.Left, b.Bottom - HighlightWidth, b.Width, HighlightWidth), Overlay.HighlightColor));
                highlight.Add(Overlay.Bar(new Rectangle(b.Left, b.Top, HighlightWidth, b.Height), Overlay.HighlightColor));
                highlight.Add(Overlay.Bar(new Rectangle(b.Right - HighlightWidth, b.Top, HighlightWidth, b.Height), Overlay.HighlightColor));
                foreach (Form bar in highlight)
                {
                    bar.Show();
                }
                highlightTimer = new System.Windows.Forms.Timer();
                highlightTimer.Interval = durationMs;
                highlightTimer.Tick += delegate { HideHighlight(); };
                highlightTimer.Start();
            }

            private void HideHighlight()
            {
                if (highlightTimer != null)
                {
                    highlightTimer.Stop();
                    highlightTimer.Dispose();
                    highlightTimer = null;
                }
                foreach (Form bar in highlight)
                {
                    bar.Close();
                    bar.Dispose();
                }
                highlight.Clear();
            }

            public ControlWindow()
            {
                ShowInTaskbar = false;
                FormBorderStyle = FormBorderStyle.None;
                Opacity = 0;
            }

            protected override void SetVisibleCore(bool value)
            {
                base.SetVisibleCore(false); // never shown
            }

            private void TriggerLocalKill(string source)
            {
                // Local safety interlock: disarm native capture and picking immediately,
                // publish the kill event + epoch BEFORE any UI rebuild (M4), so a render
                // error can never block epoch publication or leave capture armed.
                int epoch = InputHooks.EmergencyStop();
                ThreadPool.QueueUserWorkItem(delegate
                {
                    Dictionary<string, object> msg = new Dictionary<string, object>();
                    msg["event"] = "kill";
                    msg["source"] = source;
                    msg["epoch"] = epoch;
                    Helper.WriteSafe(msg);
                });
                if (inputRecordingGeneration != 0)
                {
                    inputRecordingGeneration = 0;
                    try
                    {
                        RenderIndicator(false);
                    }
                    catch (Exception)
                    {
                        try { DestroyIndicator(); } catch (Exception) { }
                    }
                }
            }

            private void OnUnexpectedRecordingOverlayClosed(object sender, FormClosedEventArgs e)
            {
                if (!suppressOverlayCloseHook && inputRecordingGeneration != 0)
                {
                    TriggerLocalKill("indicator");
                }
            }

            protected override void WndProc(ref Message m)
            {
                if (m.Msg == Native.WM_HOTKEY && m.WParam.ToInt32() == HotkeyId)
                {
                    TriggerLocalKill("hotkey");
                    return;
                }
                base.WndProc(ref m);
            }

            public void ShowIndicator(string holder, string product, string mode)
            {
                controlHolder = holder;
                controlProduct = product;
                controlMode = string.IsNullOrEmpty(mode) ? "control" : mode;
                RenderIndicator();
            }

            public void HideIndicator()
            {
                controlHolder = null;
                controlProduct = null;
                controlMode = "control";
                RenderIndicator();
            }

            public void SetViewing(string viewers)
            {
                isViewing = viewers != null;
                viewingViewers = viewers ?? "";
                RenderIndicator();
            }

            public void SetRecording(string label)
            {
                recordingLabel = label;
                RenderIndicator();
            }

            public void SetInputRecording(int generation)
            {
                inputRecordingGeneration = generation;
                RenderIndicator(false);
            }

            public void ClearInputRecordingIfGeneration(int generation)
            {
                if (generation == 0 || inputRecordingGeneration == generation)
                {
                    inputRecordingGeneration = 0;
                    RenderIndicator();
                }
            }

            public void HideAll()
            {
                controlHolder = null;
                controlProduct = null;
                controlMode = "control";
                isViewing = false;
                viewingViewers = "";
                recordingLabel = null;
                inputRecordingGeneration = 0;
                HideHighlight();
                DestroyIndicator();
            }

            private void RenderIndicator()
            {
                RenderIndicator(true);
            }

            private void RenderIndicator(bool emergencyStopOnFailure)
            {
                if (controlHolder == null && !isViewing && recordingLabel == null && inputRecordingGeneration == 0)
                {
                    DestroyIndicator();
                    return;
                }
                bool isRecording = recordingLabel != null || inputRecordingGeneration != 0 || (controlHolder != null && controlMode == "recording");
                Color color = isRecording ? Overlay.RecordingColor : (isViewing ? Overlay.ViewingColor : Overlay.Orange);
                Color textColor = (isRecording || isViewing) ? Color.White : Color.Black;
                string viewed = viewingViewers.Length > 0
                    ? "being viewed (" + viewingViewers + ")"
                    : "being viewed";
                string text;
                string trayText;
                string stopLabel;
                if (isRecording)
                {
                    // Always display fixed recording + Stop branding independent of caller-supplied label.
                    string recBanner = "FluidGrids recording — Stop";
                    List<string> parts = new List<string>();
                    parts.Add(recBanner);
                    if (controlHolder != null && controlMode != "recording")
                    {
                        parts.Add(controlHolder + " is in control");
                    }
                    if (isViewing)
                    {
                        parts.Add(viewed);
                    }
                    text = string.Join(" · ", parts.ToArray());
                    trayText = "FluidGrids recording";
                    stopLabel = "Stop recording (" + HotkeyLabel + ")";
                }
                else if (controlHolder != null && !isViewing)
                {
                    text = controlHolder + " is in control. Stop: " + HotkeyLabel;
                    trayText = controlHolder + " is in control";
                    stopLabel = "Stop " + controlProduct + " (" + HotkeyLabel + ")";
                }
                else if (controlHolder == null)
                {
                    text = "Screen is " + viewed + ". Stop: " + HotkeyLabel;
                    trayText = "Screen is " + viewed;
                    stopLabel = "Stop live view (" + HotkeyLabel + ")";
                }
                else
                {
                    text = controlHolder + " is in control - " + viewed + ". Stop: " + HotkeyLabel;
                    trayText = controlHolder + " is in control - being viewed";
                    stopLabel = "Stop " + controlProduct + " (" + HotkeyLabel + ")";
                }
                // M4: Stage replacement overlays + tray BEFORE destroying the existing Stop surface.
                List<Form> newOverlays = new List<Form>();
                Overlay newBanner = null;
                Overlay newStopButton = null;
                NotifyIcon newTray = null;
                ContextMenu newTrayMenu = null;
                try
                {
                    foreach (Screen screen in Screen.AllScreens)
                    {
                        Rectangle b = screen.Bounds;
                        newOverlays.Add(Overlay.Bar(new Rectangle(b.Left, b.Top, b.Width, BorderWidth), color));
                        newOverlays.Add(Overlay.Bar(new Rectangle(b.Left, b.Bottom - BorderWidth, b.Width, BorderWidth), color));
                        newOverlays.Add(Overlay.Bar(new Rectangle(b.Left, b.Top, BorderWidth, b.Height), color));
                        newOverlays.Add(Overlay.Bar(new Rectangle(b.Right - BorderWidth, b.Top, BorderWidth, b.Height), color));
                    }
                    Rectangle primary = Screen.PrimaryScreen.Bounds;
                    newBanner = Overlay.Label(text, primary, color, textColor);
                    newBanner.FormClosed += OnUnexpectedRecordingOverlayClosed;
                    newOverlays.Add(newBanner);
                    if (isRecording)
                    {
                        int btnWidth = 60;
                        Rectangle btnRect = new Rectangle(
                            Math.Min(primary.Right - btnWidth - BorderWidth, newBanner.Bounds.Right + 2),
                            newBanner.Bounds.Top,
                            btnWidth,
                            newBanner.Bounds.Height);
                        newStopButton = Overlay.StopButton(btnRect, delegate { TriggerLocalKill("indicator"); });
                        newStopButton.FormClosed += OnUnexpectedRecordingOverlayClosed;
                        newOverlays.Add(newStopButton);
                    }
                    foreach (Form overlay in newOverlays)
                    {
                        overlay.Show();
                    }

                    newTray = new NotifyIcon();
                    newTray.Icon = SystemIcons.Shield;
                    newTray.Text = Clip63(trayText);
                    newTrayMenu = new ContextMenu();
                    newTrayMenu.MenuItems.Add(new MenuItem(stopLabel, delegate { TriggerLocalKill("tray"); }));
                    newTray.ContextMenu = newTrayMenu;
                    newTray.Visible = true;

                    bool newUiVisible = newBanner != null && !newBanner.IsDisposed && newBanner.Visible
                        && newStopButton != null && !newStopButton.IsDisposed && newStopButton.Visible;
                    if (inputRecordingGeneration != 0 && !newUiVisible)
                    {
                        throw new InvalidOperationException("recording banner and Stop button are not visible");
                    }

                    // Replacement Stop UI is live: now safely dispose the previous surface.
                    DestroyIndicator();
                    overlays.AddRange(newOverlays);
                    bannerOverlay = newBanner;
                    stopButtonOverlay = newStopButton;
                    tray = newTray;
                    trayMenu = newTrayMenu;
                    newOverlays = null;
                    newTray = null;
                    newTrayMenu = null;
                }
                catch (Exception ex)
                {
                    // M4: Revoke capture BEFORE removing the last visible Stop surface.
                    int stopEpoch = -1;
                    bool hadInputRec = inputRecordingGeneration != 0;
                    if (hadInputRec)
                    {
                        inputRecordingGeneration = 0;
                        if (emergencyStopOnFailure)
                        {
                            stopEpoch = InputHooks.EmergencyStop();
                        }
                    }
                    DisposeSurface(newOverlays, newTray, newTrayMenu);
                    DestroyIndicator();
                    if (hadInputRec && emergencyStopOnFailure && stopEpoch >= 0)
                    {
                        int publishedEpoch = stopEpoch;
                        ThreadPool.QueueUserWorkItem(delegate
                        {
                            Helper.Emit("notice", "message", "recording stopped because the recording banner failed to render: " + ex.Message);
                            Dictionary<string, object> msg = new Dictionary<string, object>();
                            msg["event"] = "kill";
                            msg["source"] = "indicator";
                            msg["epoch"] = publishedEpoch;
                            Helper.WriteSafe(msg);
                        });
                    }
                }
            }

            private void DisposeSurface(List<Form> forms, NotifyIcon icon, ContextMenu menu)
            {
                bool prev = suppressOverlayCloseHook;
                suppressOverlayCloseHook = true;
                try
                {
                    if (forms != null)
                    {
                        foreach (Form overlay in forms)
                        {
                            try { overlay.Close(); } catch (Exception) { }
                            try { overlay.Dispose(); } catch (Exception) { }
                        }
                    }
                    if (icon != null)
                    {
                        try { icon.Visible = false; } catch (Exception) { }
                        try { icon.ContextMenu = null; } catch (Exception) { }
                        try { icon.Dispose(); } catch (Exception) { }
                    }
                    if (menu != null)
                    {
                        try { menu.Dispose(); } catch (Exception) { }
                    }
                }
                finally
                {
                    suppressOverlayCloseHook = prev;
                }
            }

            private void DestroyIndicator()
            {
                bannerOverlay = null;
                stopButtonOverlay = null;
                List<Form> oldOverlays = new List<Form>(overlays);
                overlays.Clear();
                NotifyIcon oldTray = tray;
                tray = null;
                ContextMenu oldMenu = trayMenu;
                trayMenu = null;
                DisposeSurface(oldOverlays, oldTray, oldMenu);
            }

            private static string Clip63(string text)
            {
                return text.Length <= 63 ? text : text.Substring(0, 62) + "…";
            }
        }

        /// <summary>A topmost, click-through, never-activated window.</summary>
        private sealed class Overlay : Form
        {
            private const int WS_EX_TOPMOST = 0x00000008;
            private const int WS_EX_TRANSPARENT = 0x00000020;
            private const int WS_EX_TOOLWINDOW = 0x00000080;
            private const int WS_EX_NOACTIVATE = 0x08000000;

            private const int WM_GETMINMAXINFO = 0x0024;

            public static readonly Color Orange = Color.FromArgb(255, 140, 0);
            /// <summary>The live-view ("being viewed") border and banner color, distinct from orange control and blue highlight (BOFF-19327).</summary>
            public static readonly Color ViewingColor = Color.FromArgb(124, 58, 237);
            /// <summary>The recording border and banner color, distinct from orange control, purple viewing, and blue highlight (BOFF-19528).</summary>
            public static readonly Color RecordingColor = Color.FromArgb(220, 38, 38);
            /// <summary>The `highlight` outline: a blue that stands apart from the orange "in control" border.</summary>
            public static readonly Color HighlightColor = Color.FromArgb(0, 120, 215);

            /// <summary>The size asked for; Windows otherwise widens a thin bar to its minimum window size.</summary>
            private readonly Rectangle wanted;
            private readonly bool clickThrough;
            private readonly MethodInvoker onClick;

            private Overlay(Rectangle bounds) : this(bounds, true, null)
            {
            }

            private Overlay(Rectangle bounds, bool clickThroughWindow, MethodInvoker clickHandler)
            {
                wanted = bounds;
                clickThrough = clickThroughWindow;
                onClick = clickHandler;
                FormBorderStyle = FormBorderStyle.None;
                ShowInTaskbar = false;
                StartPosition = FormStartPosition.Manual;
                TopMost = true;
                MinimumSize = new Size(1, 1);
                Bounds = bounds;
                // Opacity below 1 makes the window layered, which together
                // with WS_EX_TRANSPARENT lets every click pass through it and
                // keeps it out of WindowFromPoint (the cover check).
                Opacity = 0.9;
                if (!clickThrough)
                {
                    Cursor = Cursors.Hand;
                }
            }

            public static Overlay StopButton(Rectangle bounds, MethodInvoker onStop)
            {
                Font font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
                Overlay btn = new Overlay(bounds, false, onStop);
                btn.BackColor = Color.FromArgb(153, 27, 27);
                btn.caption = "Stop";
                btn.captionFont = font;
                btn.captionColor = Color.White;
                return btn;
            }

            protected override void OnMouseDown(MouseEventArgs e)
            {
                base.OnMouseDown(e);
                if (!clickThrough && e.Button == MouseButtons.Left && onClick != null)
                {
                    onClick();
                }
            }

            public static Overlay Bar(Rectangle bounds)
            {
                return Bar(bounds, Orange);
            }

            public static Overlay Bar(Rectangle bounds, Color color)
            {
                Overlay bar = new Overlay(bounds);
                bar.BackColor = color;
                return bar;
            }

            public static Overlay Label(string text, Rectangle screen, Color color, Color textColor)
            {
                Font font = new Font("Segoe UI", 10f, FontStyle.Bold);
                Size size = TextRenderer.MeasureText(text, font);
                int width = size.Width + 24;
                int height = size.Height + 10;
                Overlay label = new Overlay(new Rectangle(
                    screen.Left + (screen.Width - width) / 2, screen.Top + BorderWidth, width, height));
                label.BackColor = color;
                label.caption = text;
                label.captionFont = font;
                label.captionColor = textColor;
                return label;
            }

            // Drawn, not a child Label control: a child window would not be
            // click-through like its layered, transparent parent.
            private string caption;
            private Font captionFont;
            private Color captionColor = Color.Black;

            protected override void OnPaint(PaintEventArgs e)
            {
                base.OnPaint(e);
                if (caption != null)
                {
                    TextRenderer.DrawText(e.Graphics, caption, captionFont, ClientRectangle, captionColor,
                        TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);
                }
            }

            protected override void Dispose(bool disposing)
            {
                if (disposing && captionFont != null)
                {
                    captionFont.Dispose();
                    captionFont = null;
                }
                base.Dispose(disposing);
            }

            protected override bool ShowWithoutActivation
            {
                get { return true; }
            }

            // A 4-pixel bar is smaller than the minimum tracking size Windows
            // reports by default (the real desk showed 16-pixel bars), so the
            // minimum is lowered for these windows, and the bounds are set
            // again once the window exists.
            protected override void WndProc(ref Message m)
            {
                base.WndProc(ref m);
                if (m.Msg == WM_GETMINMAXINFO)
                {
                    // MINMAXINFO: ptReserved, ptMaxSize, ptMaxPosition, ptMinTrackSize, ptMaxTrackSize.
                    Marshal.WriteInt32(m.LParam, 24, 1);
                    Marshal.WriteInt32(m.LParam, 28, 1);
                }
            }

            protected override void OnShown(EventArgs e)
            {
                base.OnShown(e);
                Bounds = wanted;
            }

            protected override CreateParams CreateParams
            {
                get
                {
                    CreateParams cp = base.CreateParams;
                    cp.ExStyle |= WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
                    if (clickThrough)
                    {
                        cp.ExStyle |= WS_EX_TRANSPARENT;
                    }
                    return cp;
                }
            }
        }
    }
}
