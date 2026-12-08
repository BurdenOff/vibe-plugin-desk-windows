<#
  A non-layered window that draws compositor transparency via
  DwmEnableBlurBehindWindow (degenerate blur region enables per-pixel alpha
  without WS_EX_LAYERED or a window region) + DwmExtendFrameIntoClientArea
  (top 160px of the client area painted with GDI BLACK_BRUSH so alpha=0),
  with an opaque green marker panel in the bottom half, for BOFF-18783 / DR10
  in src/__tests__/windows.test.ts.
#>
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type -ReferencedAssemblies 'System.Windows.Forms', 'System.Drawing' -TypeDefinition @'
using System;
using System.Drawing;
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
}

public class GlassForm : Form {
    public const int GlassHeight = 160;
    public int DwmHr;
    public int BlurHr;

    public GlassForm() {
        this.Text = "Desk glass app";
        this.StartPosition = FormStartPosition.Manual;
        this.Location = new Point(120, 120);
        this.Size = new Size(460, 360);
        this.TopMost = true;
        this.BackColor = Color.White;
    }

    protected override void OnHandleCreated(EventArgs e) {
        base.OnHandleCreated(e);
        // Enable DWM per-pixel alpha transparency without WS_EX_LAYERED or a
        // window region: degenerate blur region turns on compositor alpha
        // without blurring, and extending glass into the top 160px makes
        // alpha=0 pixels completely transparent to the desktop behind.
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
        GlassNative.MARGINS m = new GlassNative.MARGINS { Left = 0, Right = 0, Top = GlassHeight, Bottom = 0 };
        this.DwmHr = GlassNative.DwmExtendFrameIntoClientArea(this.Handle, ref m);
    }

    protected override void OnPaintBackground(PaintEventArgs e) {
        base.OnPaintBackground(e);
        // GDI FillRect with BLACK_BRUSH writes ARGB 0x00000000 (alpha=0),
        // unlike GDI+ Brushes.Black which writes opaque 0xFF000000.
        IntPtr hdc = e.Graphics.GetHdc();
        try {
            GlassNative.RECT top = new GlassNative.RECT {
                Left = 0,
                Top = 0,
                Right = this.ClientSize.Width,
                Bottom = GlassHeight
            };
            GlassNative.FillRect(hdc, ref top, GlassNative.GetStockObject(GlassNative.BLACK_BRUSH));
        } finally {
            e.Graphics.ReleaseHdc(hdc);
        }
    }
}
'@

function Send-Event([hashtable] $Event) {
  [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject $Event))
  [Console]::Out.Flush()
}

$form = New-Object GlassForm

# Opaque green marker panel placed BELOW the 160px glass band so it renders
# solidly with alpha=255 in both unscoped and PrintWindow scoped captures.
$marker = New-Object System.Windows.Forms.Panel
$marker.BackColor = [System.Drawing.Color]::FromArgb(0, 200, 0)
$marker.Location = New-Object System.Drawing.Point(40, 190)
$marker.Size = New-Object System.Drawing.Size(200, 90)
$form.Controls.Add($marker)

$form.Add_Shown({
    $form.Activate()
    $exStyle = [GlassNative]::GetWindowLongPtr64($form.Handle, [GlassNative]::GWL_EXSTYLE).ToInt64()
    $rgnRect = New-Object GlassNative+RECT
    $rgnBox = [GlassNative]::GetWindowRgnBox($form.Handle, [ref] $rgnRect)
    $glassTopLeft = $form.PointToScreen((New-Object System.Drawing.Point(20, 20)))
    $greenCenter = $marker.PointToScreen((New-Object System.Drawing.Point(100, 45)))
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
