<#
  A small Windows Forms window for src/__tests__/windows.test.ts. It prints
  one JSON line per thing that happens to it, so the test can check what
  each desk action did:

    ready        the window is shown (with its screen bounds)
    clicked      a mouse button was released over the button (button: left | right)
    pressed      the button was activated, by the mouse or by UI Automation
    scrolled     the list's first visible item changed (top), by the wheel or
                 by UI Automation
    text         the Name field changed (text)
    secret       the Password field changed (length only)
    checked      the Agree box changed (checked)
    wheel        the list got a mouse wheel turn (delta)
#>
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

function Send-Event([hashtable] $Event) {
  [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject $Event))
  [Console]::Out.Flush()
}

function New-Point([int] $X, [int] $Y) { New-Object System.Drawing.Point($X, $Y) }
function New-Size([int] $Width, [int] $Height) { New-Object System.Drawing.Size($Width, $Height) }

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Desk test app'
$form.StartPosition = 'Manual'
$form.Location = New-Point 80 80
$form.Size = New-Size 560 460
$form.TopMost = $true

$label = New-Object System.Windows.Forms.Label
$label.Text = 'Hello from the desk test'
$label.Location = New-Point 20 15
$label.AutoSize = $true

$button = New-Object System.Windows.Forms.Button
$button.Text = 'Press me'
$button.Location = New-Point 20 45
$button.Size = New-Size 140 34
$button.Add_MouseUp({
    param($source, $e)
    Send-Event @{ event = 'clicked'; button = $e.Button.ToString().ToLowerInvariant() }
  })
$button.Add_Click({ Send-Event @{ event = 'pressed' } })

$name = New-Object System.Windows.Forms.TextBox
$name.AccessibleName = 'Name'
$name.Location = New-Point 20 95
$name.Size = New-Size 300 28
$name.Add_TextChanged({ Send-Event @{ event = 'text'; text = $name.Text } })

$secret = New-Object System.Windows.Forms.TextBox
$secret.AccessibleName = 'Password'
$secret.UseSystemPasswordChar = $true
$secret.Location = New-Point 20 135
$secret.Size = New-Size 300 28
$secret.Add_TextChanged({ Send-Event @{ event = 'secret'; length = $secret.Text.Length } })

$agree = New-Object System.Windows.Forms.CheckBox
$agree.Text = 'Agree'
$agree.Location = New-Point 20 175
$agree.AutoSize = $true
$agree.Add_CheckedChanged({ Send-Event @{ event = 'checked'; checked = $agree.Checked } })

$list = New-Object System.Windows.Forms.ListBox
$list.AccessibleName = 'Items'
$list.Location = New-Point 20 215
$list.Size = New-Size 300 160
foreach ($i in 1..200) { [void] $list.Items.Add("Item $i") }
$list.Add_MouseWheel({
    param($source, $e)
    Send-Event @{ event = 'wheel'; delta = $e.Delta }
  })

# A ListBox raises no scroll event: poll its first visible item instead.
$script:lastTop = 0
$poll = New-Object System.Windows.Forms.Timer
$poll.Interval = 50
$poll.Add_Tick({
    if ($list.TopIndex -ne $script:lastTop) {
      $script:lastTop = $list.TopIndex
      Send-Event @{ event = 'scrolled'; top = $list.TopIndex }
    }
  })
$poll.Start()

$form.Controls.AddRange(@($label, $button, $name, $secret, $agree, $list))
$form.Add_Shown({
    $form.Activate()
    $bounds = $form.Bounds
    Send-Event @{
      event = 'ready'
      x = $bounds.X; y = $bounds.Y; width = $bounds.Width; height = $bounds.Height
    }
  })

[System.Windows.Forms.Application]::Run($form)
