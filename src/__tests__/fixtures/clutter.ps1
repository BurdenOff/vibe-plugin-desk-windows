<#
  Opens many small, always-on-top, untitled windows in one corner of the
  screen, for the screenshot masking test in src/__tests__/windows.test.ts:
  they sit in front of the test app in the z-order, so the app's Password
  field is behind more top-level windows than a snapshot walks. Prints one
  JSON line, {"event":"ready","count":N}, once every window is shown.
#>
param([int] $Count = 60)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$forms = @()
foreach ($i in 1..$Count) {
  $f = New-Object System.Windows.Forms.Form
  $f.Text = ''
  $f.FormBorderStyle = 'None'
  $f.ShowInTaskbar = $false
  $f.StartPosition = 'Manual'
  $f.Location = New-Object System.Drawing.Point(700, 560)
  $f.Size = New-Object System.Drawing.Size(120, 60)
  $f.TopMost = $true
  $forms += $f
}
$main = $forms[0]
$main.Add_Shown({
    foreach ($f in $forms[1..($forms.Count - 1)]) { $f.Show() }
    [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject @{ event = 'ready'; count = $forms.Count }))
    [Console]::Out.Flush()
  })
[System.Windows.Forms.Application]::Run($main)
