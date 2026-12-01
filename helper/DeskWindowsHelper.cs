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
// desktop (UAC, lock screen) cannot be driven. That is refused with
// DESK_OFFLINE, not ignored. Text itself is always typed as keystrokes:
// ValuePattern.SetValue would replace the whole value, not type at the caret.

using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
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

        public OpException(string code, string message) : base(message)
        {
            Code = code;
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

        [DllImport("dwmapi.dll")]
        public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out int value, int size);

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
        private const int TypeChunk = 64;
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

        private static JavaScriptSerializer json;
        private static StreamWriter output;
        private static Dictionary<string, RefEntry> refs = new Dictionary<string, RefEntry>();
        private static string uiaError;

        public static int Run()
        {
            SetDpiAwareness();
            json = new JavaScriptSerializer();
            json.MaxJsonLength = int.MaxValue;
            json.RecursionLimit = 32;
            UTF8Encoding utf8 = new UTF8Encoding(false);
            output = new StreamWriter(Console.OpenStandardOutput(), utf8);
            output.NewLine = "\n";
            output.AutoFlush = true;
            StreamReader input = new StreamReader(Console.OpenStandardInput(), utf8);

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
            if (uiaError != null)
            {
                ready["uiaError"] = uiaError;
            }
            Write(ready);

            string line;
            while ((line = input.ReadLine()) != null)
            {
                if (line.Trim().Length == 0)
                {
                    continue;
                }
                Dictionary<string, object> request;
                try
                {
                    request = json.Deserialize<Dictionary<string, object>>(line);
                }
                catch (Exception)
                {
                    continue; // not a request; there is no id to answer
                }
                if (request == null || !request.ContainsKey("id"))
                {
                    continue;
                }
                Write(Handle(request));
            }
            return 0;
        }

        private static void Write(Dictionary<string, object> message)
        {
            output.WriteLine(json.Serialize(message));
        }

        private static Dictionary<string, object> Handle(Dictionary<string, object> request)
        {
            Dictionary<string, object> reply;
            try
            {
                string op = GetString(request, "op");
                switch (op)
                {
                    case "screenshot": reply = OpScreenshot(); break;
                    case "snapshot": reply = OpSnapshot(); break;
                    case "click": reply = OpClick(request); break;
                    case "type": reply = OpType(request); break;
                    case "key": reply = OpKey(request); break;
                    case "scroll": reply = OpScroll(request); break;
                    case "focus_window": reply = OpFocusWindow(request); break;
                    default: throw new OpException("DESK_OFFLINE", "unknown operation " + Clip(op, 40));
                }
                reply["ok"] = true;
            }
            catch (OpException ex)
            {
                reply = Failure(ex.Code, ex.Message);
            }
            catch (ElementNotAvailableException)
            {
                reply = Failure("TARGET_NOT_FOUND", "the element is gone; take a new snapshot");
            }
            catch (Exception ex)
            {
                reply = Failure("DESK_OFFLINE", Clip(ex.GetType().Name + ": " + ex.Message, 300));
            }
            reply["id"] = request["id"];
            return reply;
        }

        private static Dictionary<string, object> Failure(string code, string message)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["ok"] = false;
            reply["code"] = code;
            reply["message"] = message;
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
            if (rect.IsEmpty || double.IsInfinity(rect.Width) || double.IsInfinity(rect.Height))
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
                        reply["masked"] = masked;
                    }
                    else
                    {
                        reply["unmasked"] = uiaError;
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
                    if (box.Width > 0 && box.Height > 0)
                    {
                        rects.Add(box);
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
            Condition shown = new AndCondition(
                new PropertyCondition(AutomationElement.IsControlElementProperty, true),
                new PropertyCondition(AutomationElement.IsOffscreenProperty, false));

            int walked = 0;
            foreach (WindowInfo window in TopLevelWindows())
            {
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
                return point;
            }
            if (by == "window")
            {
                WindowInfo window = FindWindow(GetString(target, "app"), GetString(target, "title"));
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
                if (!Native.IsWindow(entry.Window))
                {
                    throw new OpException("TARGET_NOT_FOUND", "the window of ref " + reference + " closed; take a new snapshot");
                }
                if (Native.IsIconic(entry.Window) || Native.GetForegroundWindow() != entry.Window)
                {
                    BringToFront(entry.Window);
                }
                Rectangle box = ToRectangle(entry.Element.Current.BoundingRectangle);
                if (box.Width <= 0 || box.Height <= 0 || entry.Element.Current.IsOffscreen)
                {
                    throw new OpException("TARGET_NOT_FOUND", "ref " + reference + " is no longer on screen; take a new snapshot");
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
                    throw new OpException("TARGET_NOT_FOUND", "ref " + reference + " is outside the screen");
                }
                point.Window = entry.Window;
                point.Element = entry.Element;
                return point;
            }
            throw new OpException("TARGET_NOT_FOUND", "unknown target kind");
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
                throw new OpException("TARGET_NOT_FOUND", "another window covers the target; take a new snapshot");
            }
        }

        // ------------------------------------------------------------------
        // input

        private static void Send(List<Native.INPUT> inputs)
        {
            if (inputs.Count == 0)
            {
                return;
            }
            Native.INPUT[] batch = inputs.ToArray();
            uint sent = Native.SendInput((uint)batch.Length, batch, Marshal.SizeOf(typeof(Native.INPUT)));
            if (sent != batch.Length)
            {
                throw new OpException("DESK_OFFLINE",
                    "Windows blocked the input: the target runs as administrator, or the secure desktop is showing");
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
                ScrollPattern candidate = PatternOf(current, ScrollPattern.Pattern) as ScrollPattern;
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
            bool right = GetString(request, "button") == "right";
            int count = GetInt(request, "count", 1) == 2 ? 2 : 1;
            // A right or double click has no control pattern: it is input.
            if (point.Element != null && !right && count == 1 && TryClickPattern(point.Element))
            {
                return Via("uia");
            }
            RequireUncovered(point);
            MovePointer(point.X, point.Y);
            List<Native.INPUT> inputs = new List<Native.INPUT>();
            for (int i = 0; i < count; i++)
            {
                inputs.Add(Mouse(right ? Native.MOUSEEVENTF_RIGHTDOWN : Native.MOUSEEVENTF_LEFTDOWN, 0));
                inputs.Add(Mouse(right ? Native.MOUSEEVENTF_RIGHTUP : Native.MOUSEEVENTF_LEFTUP, 0));
            }
            Send(inputs);
            return Via("input");
        }

        private static Dictionary<string, object> OpType(Dictionary<string, object> request)
        {
            string text = GetString(request, "text") ?? "";
            Dictionary<string, object> target = GetMap(request, "target");
            if (target != null)
            {
                TargetPoint point = Resolve(target);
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
                    MovePointer(point.X, point.Y);
                    List<Native.INPUT> click = new List<Native.INPUT>();
                    click.Add(Mouse(Native.MOUSEEVENTF_LEFTDOWN, 0));
                    click.Add(Mouse(Native.MOUSEEVENTF_LEFTUP, 0));
                    Send(click);
                }
            }
            List<Native.INPUT> inputs = new List<Native.INPUT>();
            foreach (char unit in text)
            {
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
                if (inputs.Count >= TypeChunk * 2)
                {
                    Send(inputs);
                    inputs.Clear();
                    Thread.Sleep(5); // let the application drain its queue
                }
            }
            Send(inputs);
            return new Dictionary<string, object>();
        }

        private static Dictionary<string, object> OpKey(Dictionary<string, object> request)
        {
            IList combos = GetList(request, "combos");
            if (combos == null || combos.Count == 0)
            {
                throw new OpException("TARGET_NOT_FOUND", "no keys were given");
            }
            // Resolve every combo before anything is pressed.
            List<List<Native.INPUT>> presses = new List<List<Native.INPUT>>();
            foreach (object comboValue in combos)
            {
                IList combo = comboValue as IList;
                if (combo == null || combo.Count == 0)
                {
                    throw new OpException("TARGET_NOT_FOUND", "an empty key combination was given");
                }
                presses.Add(ComboInputs(combo));
            }
            foreach (List<Native.INPUT> press in presses)
            {
                Send(press);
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
            if (target != null)
            {
                TargetPoint point = Resolve(target);
                if (point.Element != null && (notchesX != 0 || notchesY != 0)
                    && TryScrollPattern(point.Element, notchesX, notchesY))
                {
                    return Via("uia");
                }
                RequireUncovered(point);
                MovePointer(point.X, point.Y);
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
            Send(inputs);
            return Via("input");
        }

        private static Dictionary<string, object> OpFocusWindow(Dictionary<string, object> request)
        {
            WindowInfo window = FindWindow(GetString(request, "app"), GetString(request, "title"));
            if (!BringToFront(window.Handle))
            {
                throw new OpException("DESK_OFFLINE", "Windows did not let the window come to the front");
            }
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["title"] = Clip(WindowTitle(window.Handle), MaxName);
            return reply;
        }
    }
}
