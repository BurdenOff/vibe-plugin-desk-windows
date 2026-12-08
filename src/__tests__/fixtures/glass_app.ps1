<#
  A DPI-aware non-layered window that draws compositor transparency via
  DwmExtendFrameIntoClientArea (MARGINS = -1) + DwmEnableBlurBehindWindow
  (degenerate blur region), without WS_EX_LAYERED or a window region, for
  BOFF-18783 / DR10 in src/__tests__/windows.test.ts.

  - OnPaintBackground fills the client area with GDI BLACK_BRUSH (ARGB
    0x00000000, alpha=0), so DWM composites pixels behind the window straight
    through the top transparent region.
  - OnPaint draws an opaque green marker rectangle with GDI+
    Color.FromArgb(255, 0, 200, 0) (alpha=255), so the marker renders solidly
    in both unscoped CopyFromScreen and scoped PrintWindow(PW_RENDERFULLCONTENT).
#>
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type -ReferencedAssemblies 'System.Windows.Forms', 'System.Drawing' -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class GlassNative {
    public const int GWL_EXSTYLE = -20;
    public const long WS_EX_LAYERED = 0x00080000L;
    public const uint DWM_BB_ENABLE = 0x00000001;
    public const uint DWM_BB_BLURREGION = 0x00000002;
    public const int BLACK_BRUSH = 4;

    [StructLayout(LayoutKind.Sequential)]
    public struct MARGINS {
        public int Left;
        public int Right;
        public int Top;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct DWM_BLURBEHIND {
        public uint dwFlags;
        [MarshalAs(UnmanagedType.Bool)]
        public bool fEnable;
        public IntPtr hRgnBlur;
        [MarshalAs(UnmanagedType.Bool)]
        public bool fTransitionOnMaximized;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("dwmapi.dll")]
    public static extern int DwmExtendFrameIntoClientArea(IntPtr hWnd, ref MARGINS pMarInset);

    [DllImport("dwmapi.dll")]
    public static extern int DwmEnableBlurBehindWindow(IntPtr hWnd, ref DWM_BLURBEHIND pBlurBehind);

    [DllImport("gdi32.dll")]
    public static extern IntPtr CreateRectRgn(int left, int top, int right, int bottom);

    [DllImport("gdi32.dll")]
    public static extern bool DeleteObject(IntPtr hObject);

    [DllImport("gdi32.dll")]
    public static extern IntPtr GetStockObject(int fnObject);

    [DllImport("user32.dll")]
    public static extern int FillRect(IntPtr hDC, ref RECT lprc, IntPtr hbr);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    public static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int index);

    [DllImport("user32.dll")]
    public static extern int GetWindowRgnBox(IntPtr hWnd, out RECT rect);

    public static void EnableDpiAwareness() {
        try {
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        } catch (EntryPointNotFoundException) {
        }
        SetProcessDPIAware();
    }
}

public class GlassForm : Form {
    public static readonly Rectangle GreenRect = new Rectangle(40, 190, 200, 90);
    public int DwmHr;
    public int BlurHr;

    public GlassForm() {
        this.Text = "Desk glass app";
        this.StartPosition = FormStartPosition.Manual;
        this.Location = new Point(120, 120);
        this.Size = new Size(460, 360);
        this.TopMost = true;
        this.BackColor = Color.Black;
    }

    protected override void OnHandleCreated(EventArgs e) {
        base.OnHandleCreated(e);
        IntPtr rgn = GlassNative.CreateRectRgn(0, 0, -1, -1);
        try {
            GlassNative.DWM_BLURBEHIND bb = new GlassNative.DWM_BLURBEHIND {
                dwFlags = GlassNative.DWM_BB_ENABLE | GlassNative.DWM_BB_BLURREGION,
                fEnable = true,
                hRgnBlur = rgn,
                fTransitionOnMaximized = false
            };
            this.BlurHr = GlassNative.DwmEnableBlurBehindWindow(this.Handle, ref bb);
        } finally {
            if (rgn != IntPtr.Zero) GlassNative.DeleteObject(rgn);
        }
        GlassNative.MARGINS m = new GlassNative.MARGINS { Left = -1, Right = -1, Top = -1, Bottom = -1 };
        this.DwmHr = GlassNative.DwmExtendFrameIntoClientArea(this.Handle, ref m);
    }

    protected override void OnPaintBackground(PaintEventArgs e) {
        // GDI BLACK_BRUSH writes ARGB 0x00000000 (alpha=0) so DWM treats the
        // entire client area as transparent glass unless painted with alpha=255.
        IntPtr hdc = e.Graphics.GetHdc();
        try {
            GlassNative.RECT all = new GlassNative.RECT {
                Left = 0,
                Top = 0,
                Right = this.ClientSize.Width,
                Bottom = this.ClientSize.Height
            };
            GlassNative.FillRect(hdc, ref all, GlassNative.GetStockObject(GlassNative.BLACK_BRUSH));
        } finally {
            e.Graphics.ReleaseHdc(hdc);
        }
    }

    protected override void OnPaint(PaintEventArgs e) {
        // GDI+ SourceCopy writes ARGB 0xFF00C800 (alpha=255) for the opaque
        // green marker rectangle while leaving the rest of the client alpha=0.
        e.Graphics.CompositingMode = CompositingMode.SourceCopy;
        using (SolidBrush brush = new SolidBrush(Color.FromArgb(255, 0, 200, 0))) {
            e.Graphics.FillRectangle(brush, GreenRect);
        }
    }
}
'@

function Send-Event([hashtable] $Event) {
  [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject $Event))
  [Console]::Out.Flush()
}

[GlassNative]::EnableDpiAwareness()
$form = New-Object GlassForm

$form.Add_Shown({
    $form.Activate()
    $exStyle = [GlassNative]::GetWindowLongPtr64($form.Handle, [GlassNative]::GWL_EXSTYLE).ToInt64()
    $rgnRect = New-Object GlassNative+RECT
    $rgnBox = [GlassNative]::GetWindowRgnBox($form.Handle, [ref] $rgnRect)
    $glassTopLeft = $form.PointToScreen((New-Object System.Drawing.Point(20, 20)))
    $greenCenter = $form.PointToScreen((New-Object System.Drawing.Point(140, 235)))
    $bounds = $form.Bounds
    Send-Event @{
      event = 'ready'
      dwmHr = $form.DwmHr
      blurHr = $form.BlurHr
      layered = (($exStyle -band [GlassNative]::WS_EX_LAYERED) -ne 0)
      shaped = ($rgnBox -ne 0)
      x = $bounds.X
      y = $bounds.Y
      width = $bounds.Width
      height = $bounds.Height
      glassBoxX = $glassTopLeft.X
      glassBoxY = $glassTopLeft.Y
      glassBoxW = 360
      glassBoxH = 120
      greenX = $greenCenter.X
      greenY = $greenCenter.Y
    }
  })

[System.Windows.Forms.Application]::Run($form)
