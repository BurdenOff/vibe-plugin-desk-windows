<#
  A non-layered window that draws compositor transparency via
  DwmExtendFrameIntoClientArea (top 160px of the client area is DWM glass;
  the bottom half is normal opaque WinForms with a solid green marker panel),
  for BOFF-18783 / DR10 in src/__tests__/windows.test.ts. It has neither
  WS_EX_LAYERED nor a window region, so tests can verify:
    1) unscoped capture sees the unapproved canary behind the top glass band;
    2) scoped capture captures the approved opaque green panel in the bottom
       half while leaking ZERO pixels of the unapproved canary behind the
       top glass band.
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

    [StructLayout(LayoutKind.Sequential)]
    public struct MARGINS {
        public int Left;
        public int Right;
        public int Top;
        public int Bottom;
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

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    public static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int index);

    [DllImport("user32.dll")]
    public static extern int GetWindowRgnBox(IntPtr hWnd, out RECT rect);
}

public class GlassForm : Form {
    public const int GlassHeight = 160;
    public int DwmHr;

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
        // Extend DWM glass into the top 160px of the client area without
        // setting WS_EX_LAYERED or a window region.
        GlassNative.MARGINS m = new GlassNative.MARGINS { Left = 0, Right = 0, Top = GlassHeight, Bottom = 0 };
        this.DwmHr = GlassNative.DwmExtendFrameIntoClientArea(this.Handle, ref m);
    }

    protected override void OnPaintBackground(PaintEventArgs e) {
        base.OnPaintBackground(e);
        // Black pixels inside the extended glass margin are transparent to DWM.
        e.Graphics.FillRectangle(Brushes.Black, 0, 0, this.ClientSize.Width, GlassHeight);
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
