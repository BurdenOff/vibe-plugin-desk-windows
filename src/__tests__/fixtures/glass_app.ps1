<#
  A non-layered window that draws compositor transparency via
  DwmExtendFrameIntoClientArea (MARGINS = -1), for BOFF-18783 / DR10 in
  src/__tests__/windows.test.ts. It has neither WS_EX_LAYERED nor a window
  region, paints a transparent glass client area (black under DWM glass) plus
  a solid green marker panel so tests can prove the approved window itself
  was captured while zero pixels of an unapproved window behind it leaked.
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
    public int DwmHr;

    public GlassForm() {
        this.Text = "Desk glass app";
        this.StartPosition = FormStartPosition.Manual;
        this.Location = new Point(120, 120);
        this.Size = new Size(460, 340);
        this.TopMost = true;
        this.BackColor = Color.Black;
        this.SetStyle(ControlStyles.Opaque, false);
    }

    protected override void OnHandleCreated(EventArgs e) {
        base.OnHandleCreated(e);
        GlassNative.MARGINS m = new GlassNative.MARGINS { Left = -1, Right = -1, Top = -1, Bottom = -1 };
        this.DwmHr = GlassNative.DwmExtendFrameIntoClientArea(this.Handle, ref m);
    }

    protected override void OnPaintBackground(PaintEventArgs e) {
        e.Graphics.Clear(Color.Black);
    }
}
'@

function Send-Event([hashtable] $Event) {
  [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject $Event))
  [Console]::Out.Flush()
}

$form = New-Object GlassForm

$marker = New-Object System.Windows.Forms.Panel
$marker.BackColor = [System.Drawing.Color]::FromArgb(0, 200, 0)
$marker.Location = New-Object System.Drawing.Point(20, 20)
$marker.Size = New-Object System.Drawing.Size(120, 90)
$form.Controls.Add($marker)

$form.Add_Shown({
    $form.Activate()
    $exStyle = [GlassNative]::GetWindowLongPtr64($form.Handle, [GlassNative]::GWL_EXSTYLE).ToInt64()
    $rgnRect = New-Object GlassNative+RECT
    $rgnBox = [GlassNative]::GetWindowRgnBox($form.Handle, [ref] $rgnRect)
    $greenScreen = $marker.PointToScreen((New-Object System.Drawing.Point(60, 45)))
    $glassScreen = $form.PointToScreen((New-Object System.Drawing.Point(260, 180)))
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
      greenX = $greenScreen.X
      greenY = $greenScreen.Y
      glassX = $glassScreen.X
      glassY = $glassScreen.Y
    }
  })

[System.Windows.Forms.Application]::Run($form)
