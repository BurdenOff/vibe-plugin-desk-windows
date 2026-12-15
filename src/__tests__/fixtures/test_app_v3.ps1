<#
  A Windows Forms window for the desk contract v3 cases of
  src/__tests__/windows.test.ts (BOFF-18560). Every control has a Name, which
  Windows Forms reports as the UI Automation AutomationId, so selectors can
  find it. It prints one JSON line per thing that happens to it:

    ready        the window is shown (with its screen bounds)
    pressed      the Press me button was activated (Invoke)
    text         the Name field changed (text)
    checked      the Agree box changed (checked)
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
$form.Text = 'Desk v3 app'
$form.Name = 'deskV3App'
$form.StartPosition = 'Manual'
$form.Location = New-Point 100 100
$form.Size = New-Size 560 480
$form.TopMost = $true

$label = New-Object System.Windows.Forms.Label
$label.Text = 'Hello v3'
$label.Name = 'helloLabel'
$label.Location = New-Point 20 15
$label.AutoSize = $true

$press = New-Object System.Windows.Forms.Button
$press.Text = 'Press me'
$press.Name = 'pressButton'
$press.Location = New-Point 20 45
$press.Size = New-Size 120 30
$press.Add_Click({ Send-Event @{ event = 'pressed' } })

$twinA = New-Object System.Windows.Forms.Button
$twinA.Text = 'Twin'
$twinA.Name = 'twinA'
$twinA.Location = New-Point 150 45
$twinA.Size = New-Size 80 30

$twinB = New-Object System.Windows.Forms.Button
$twinB.Text = 'Twin'
$twinB.Name = 'twinB'
$twinB.Location = New-Point 240 45
$twinB.Size = New-Size 80 30

$later = New-Object System.Windows.Forms.Button
$later.Text = 'Later'
$later.Name = 'laterButton'
$later.Enabled = $false
$later.Location = New-Point 330 45
$later.Size = New-Size 80 30

$name = New-Object System.Windows.Forms.TextBox
$name.Name = 'nameBox'
$name.AccessibleName = 'Name'
$name.Location = New-Point 20 90
$name.Size = New-Size 300 28
$name.Add_TextChanged({ Send-Event @{ event = 'text'; text = $name.Text } })

$secret = New-Object System.Windows.Forms.TextBox
$secret.Name = 'secretBox'
$secret.AccessibleName = 'Password'
$secret.UseSystemPasswordChar = $true
$secret.Location = New-Point 20 130
$secret.Size = New-Size 300 28

$agree = New-Object System.Windows.Forms.CheckBox
$agree.Text = 'Agree'
$agree.Name = 'agreeBox'
$agree.Location = New-Point 20 170
$agree.AutoSize = $true
$agree.Add_CheckedChanged({ Send-Event @{ event = 'checked'; checked = $agree.Checked } })

$size = New-Object System.Windows.Forms.ComboBox
$size.Name = 'sizeBox'
$size.AccessibleName = 'Size'
$size.DropDownStyle = 'DropDownList'
$size.Location = New-Point 20 210
$size.Size = New-Size 200 28
foreach ($item in @('Small', 'Medium', 'Large')) { [void] $size.Items.Add($item) }
$size.SelectedIndex = 0

$tree = New-Object System.Windows.Forms.TreeView
$tree.Name = 'folderTree'
$tree.AccessibleName = 'Folders'
$tree.Location = New-Point 20 250
$tree.Size = New-Size 300 150
$folder = $tree.Nodes.Add('Folder')
[void] $folder.Nodes.Add('Child')

$notes = New-Object System.Windows.Forms.TextBox
$notes.Name = 'notesBox'
$notes.AccessibleName = 'Notes'
$notes.MaxLength = 32767
$notes.Location = New-Point 335 90
$notes.Size = New-Size 195 28

$readNotes = New-Object System.Windows.Forms.Button
$readNotes.Name = 'readNotesButton'
$readNotes.Text = 'Read notes'
$readNotes.Location = New-Point 335 125
$readNotes.Size = New-Size 110 28
$readNotes.Add_Click({ Send-Event @{ event = 'notes'; text = $notes.Text; length = $notes.Text.Length } })

$slow = New-Object System.Windows.Forms.TextBox
$slow.Name = 'slowBox'
$slow.AccessibleName = 'Slow'
$slow.MaxLength = 32767
$slow.Location = New-Point 335 165
$slow.Size = New-Size 195 28
$slow.Add_KeyPress({ [System.Threading.Thread]::Sleep(4) })

$readSlow = New-Object System.Windows.Forms.Button
$readSlow.Name = 'readSlowButton'
$readSlow.Text = 'Read slow'
$readSlow.Location = New-Point 335 200
$readSlow.Size = New-Size 110 28
$readSlow.Add_Click({ Send-Event @{ event = 'slow'; text = $slow.Text; length = $slow.Text.Length } })

$form.Controls.AddRange(@($label, $press, $twinA, $twinB, $later, $name, $secret, $agree, $size, $tree, $notes, $readNotes, $slow, $readSlow))
$form.Add_Shown({
    $form.Activate()
    $bounds = $form.Bounds
    Send-Event @{
      event = 'ready'
      x = $bounds.X; y = $bounds.Y; width = $bounds.Width; height = $bounds.Height
    }
  })

[System.Windows.Forms.Application]::Run($form)
