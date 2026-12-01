#Requires -Version 5.1
<#
  desk_windows_helper.ps1: the Windows desk helper of
  @vibecontrols/vibe-plugin-desk-windows (BOFF-16566).

  The plugin starts this script ONCE per desk with Windows PowerShell 5.1:

    powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File desk_windows_helper.ps1

  It compiles DeskWindowsHelper.cs (next to this file) in memory and runs it.
  The helper then speaks JSON over stdin and stdout, one object per line,
  until stdin closes. See DeskWindowsHelper.cs for the protocol.

  PowerShell 7 (pwsh) is refused: the helper uses the .NET Framework's
  JavaScriptSerializer, which .NET (Core) does not have.

  When the helper cannot load (Add-Type blocked by Constrained Language
  Mode or an application control policy, say), one line
  {"fatal":"<why>"} is written and the script exits with code 2.
#>
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

function Write-Fatal([string] $Message) {
  $line = '{"fatal":' + (ConvertTo-Json -Compress -InputObject $Message) + '}'
  [Console]::Out.Write($line + "`n")
  [Console]::Out.Flush()
}

try {
  if ($PSVersionTable.PSEdition -eq 'Core') {
    Write-Fatal 'the Windows desk helper needs Windows PowerShell 5.1 (powershell.exe), not PowerShell 7'
    exit 2
  }
  if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
    Write-Fatal ('the Windows desk helper cannot run in PowerShell ' + $ExecutionContext.SessionState.LanguageMode + ' mode')
    exit 2
  }
  $source = Join-Path $PSScriptRoot 'DeskWindowsHelper.cs'
  $names = @(
    'UIAutomationClient',
    'UIAutomationTypes',
    'WindowsBase',
    'System.Drawing',
    'System.Windows.Forms',
    'System.Web.Extensions'
  )
  $references = foreach ($name in $names) {
    (Add-Type -AssemblyName $name -PassThru | Select-Object -First 1).Assembly.Location
  }
  Add-Type -Path $source -ReferencedAssemblies $references
} catch {
  Write-Fatal ('the Windows desk helper could not load: ' + $_.Exception.Message)
  exit 2
}

exit [VibeDeskWindows.Helper]::Run()
