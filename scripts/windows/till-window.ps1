<#
.SYNOPSIS
  Make the till open by itself, full screen, on a till PC - and stay paired.

.DESCRIPTION
  Run once on every till PC, the server PC too, signed in to the one Windows
  account that PC always uses. No administrator rights needed. It makes two
  shortcuts called "Business Store Till": one on the desktop, and one that opens
  the till each time that account signs in to Windows.

  The till opens in Microsoft Edge, in a browser profile of its own
  (%LOCALAPPDATA%\BusinessStore\till-window), so it is still paired after a
  restart. Edge's kiosk mode cannot do that: it always runs as a private window,
  which forgets the pairing every time it closes.

  In that profile, and nowhere else, Edge never offers to save a PIN, never
  remembers what was typed into a form, and never signs in to the Microsoft
  account of whoever is signed in to Windows.

  Full screen is not a lock: F11, or holding Esc, leaves it and Alt+F4 closes it.

  Use -WhatIf to see what it would do without changing anything.
  Use -Remove to take both shortcuts away. The pairing is kept.
  Use -Look old to go back to the till's old look on this PC, and -Look new to
  return to the new one. Without it, the till keeps the look this PC has.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File till-window.ps1 -Server http://192.168.1.20:8787
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File till-window.ps1 -Remove
#>
[CmdletBinding(SupportsShouldProcess = $true, DefaultParameterSetName = 'Make')]
param(
  [Parameter(Mandatory = $true, ParameterSetName = 'Make')][string]$Server,
  [Parameter(ParameterSetName = 'Make')][ValidateSet('old', 'new')][string]$Look,
  [Parameter(Mandatory = $true, ParameterSetName = 'Remove')][switch]$Remove
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

# Edge's command line. Never --kiosk or --inprivate: both forget the pairing.
# A look goes in the address only when asked for: without one, the PC keeps the look it has.
# In small letters: PowerShell takes OLD for old, the till's page does not.
function Get-EdgeArguments([string]$Server, [string]$ProfileDir, [string]$Look) {
  $address = $Server.TrimEnd('/') + '/'
  if ($Look) { $address += '?ui=' + $Look.ToLowerInvariant() }
  return "--app=`"$address`" --start-fullscreen --user-data-dir=`"$ProfileDir`" " +
    '--no-first-run --no-default-browser-check --hide-crash-restore-bubble --disable-sync'
}

# The profile's first settings. Edge reads them on its first start and keeps them.
# Without them it offers to save the PINs managers type, and brings the saved
# passwords of the Windows user's Microsoft account onto the till.
function Get-ProfilePreferences {
  return '{"credentials_enable_service":false,"autofill":{"profile_enabled":false},"signin":{"allowed_on_next_startup":false}}'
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

$preferences = Join-Path $profileDir 'Default\Preferences'
if (-not (Test-Path $preferences) -and $PSCmdlet.ShouldProcess($preferences, 'Never save PINs or form entries, never sign in to a Microsoft account')) {
  New-Item -ItemType Directory -Force (Split-Path $preferences) | Out-Null
  [IO.File]::WriteAllText($preferences, (Get-ProfilePreferences))
}

$arguments = Get-EdgeArguments $Server $profileDir $Look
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
