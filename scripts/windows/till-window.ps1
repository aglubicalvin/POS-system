<#
.SYNOPSIS
  Make the till open by itself, full screen, on a till PC - and stay paired.

.DESCRIPTION
  Run once on every till PC, the server PC too, signed in to Windows as the
  person who uses the till. No administrator rights needed. It makes two
  shortcuts called "Business Store Till": one on the desktop, and one that opens
  the till each time that person signs in to Windows.

  The till opens in Microsoft Edge, in a browser profile of its own
  (%LOCALAPPDATA%\BusinessStore\till-window), so it is still paired after a
  restart. Edge's kiosk mode cannot do that: it always runs as a private window,
  which forgets the pairing every time it closes.

  Full screen is not a lock: F11, or holding Esc, leaves it and Alt+F4 closes it.

  Use -WhatIf to see what it would do without changing anything.
  Use -Remove to take both shortcuts away. The pairing is kept.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File till-window.ps1 -Server http://192.168.1.20:8787
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File till-window.ps1 -Remove
#>
[CmdletBinding(SupportsShouldProcess = $true, DefaultParameterSetName = 'Make')]
param(
  [Parameter(Mandatory = $true, ParameterSetName = 'Make')][string]$Server,
  [Parameter(Mandatory = $true, ParameterSetName = 'Remove')][switch]$Remove
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

# Edge's command line. Never --kiosk or --inprivate: both forget the pairing.
# ?ui=new asks for the till's new look; a till without it ignores that.
function Get-EdgeArguments([string]$Server, [string]$ProfileDir) {
  $address = $Server.TrimEnd('/') + '/?ui=new'
  return "--app=`"$address`" --start-fullscreen --user-data-dir=`"$ProfileDir`" " +
    '--no-first-run --no-default-browser-check --hide-crash-restore-bubble'
}

if (-not $Remove -and $Server -notmatch '^https?://[A-Za-z0-9.-]+(:\d{1,5})?/?\z') {
  throw 'Give the address the installer printed, for example http://192.168.1.20:8787'
}

$shortcuts = @('Desktop', 'Startup') | ForEach-Object {
  Join-Path ([Environment]::GetFolderPath($_)) 'Business Store Till.lnk'
}
$profileDir = Join-Path $env:LOCALAPPDATA 'BusinessStore\till-window'

if ($Remove) {
  foreach ($path in $shortcuts) {
    if ((Test-Path $path) -and $PSCmdlet.ShouldProcess($path, 'Remove shortcut')) { Remove-Item $path }
  }
  Write-Host "The pairing is kept in $profileDir. To forget it too, close the till and delete that folder."
  return
}

$edge = @(${env:ProgramFiles(x86)}, $env:ProgramFiles) | Where-Object { $_ } |
  ForEach-Object { Join-Path $_ 'Microsoft\Edge\Application\msedge.exe' } |
  Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $edge) { throw 'Microsoft Edge is not on this PC. Install it from https://www.microsoft.com/edge and run this again.' }

$arguments = Get-EdgeArguments $Server $profileDir
foreach ($path in $shortcuts) {
  if ($PSCmdlet.ShouldProcess($path, "Make a shortcut to `"$edge`" $arguments")) {
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
    $shortcut.TargetPath = $edge
    $shortcut.Arguments = $arguments
    $shortcut.Description = 'Opens the till full screen'
    $shortcut.Save()
  }
}
if (-not $WhatIfPreference) {
  Write-Host 'Done. Open "Business Store Till" on the desktop and pair the till once with an admin PIN.'
  Write-Host 'From now on it opens by itself when you sign in to Windows.'
}
