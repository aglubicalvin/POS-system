<#
.SYNOPSIS
  Install the Business Store till server on a shop's Windows 10/11 PC as a
  Windows service that starts on boot and restarts after a crash.

.DESCRIPTION
  Run from an administrator PowerShell, in the folder where the till code was
  unpacked (for example C:\BusinessStore\pos). It:

    1. checks Node.js 24 or newer (and offers to install Node 24 with winget);
    2. keeps the till's data in C:\ProgramData\BusinessStore (not the code
       folder, so updating the code never touches the data), readable only by
       Administrators, SYSTEM and the till service;
    3. runs "npm run till:setup" there the first time; if till.config.json is
       already there (for example after "npm run till:restore") but lacks the
       shop network or backup settings, asks for them (or takes -ShopNetwork
       and -BackupDir) and writes them;
    4. downloads WinSW v2.15.0 (WinSW-x64.exe) and refuses it unless its
       SHA-256 matches the one GitHub publishes for that release;
    5. installs the service BusinessStoreTill, running node directly (no npm
       in between) as its own least-privilege virtual account
       NT SERVICE\BusinessStoreTill, restarting it 10 s after a crash;
    6. if the till listens on the shop network, adds ONE inbound firewall rule:
       TCP 8787, Private profile only, from the local subnet only, for node.exe;
    7. starts the service and checks the till answers.

  Use -WhatIf to see every step without changing anything.
  Use -ShopNetwork Yes|No and -BackupDir <folder> (or -BackupDir none) to
  answer the network and backup questions without being asked.
  Use -Uninstall to remove the service and the firewall rule (never the data).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\windows\install-till.ps1 -WhatIf
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\windows\install-till.ps1
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$InstallDir = '',
  [string]$DataDir = (Join-Path $env:ProgramData 'BusinessStore'),
  [int]$Port = 8787,
  [switch]$InstallNode,
  [ValidateSet('', 'Yes', 'No')][string]$ShopNetwork = '',
  [string]$BackupDir = '',
  [switch]$Uninstall
)

Set-StrictMode -Version 3.0
# The code folder: two levels above this script, unless given.
if (-not $InstallDir) { $InstallDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path }
$ErrorActionPreference = 'Stop'

$ServiceName = 'BusinessStoreTill'
$ServiceAccount = "NT SERVICE\$ServiceName"
$FirewallRule = 'Business Store Till (TCP)'
# WinSW v2.15.0, WinSW-x64.exe (self-contained: no .NET install needed).
# SHA-256 as published by GitHub for the release asset.
$WinSwUrl = 'https://github.com/winsw/winsw/releases/download/v2.15.0/WinSW-x64.exe'
$WinSwSha256 = '224BC2A25E9A7897CD465FA77E1E042D8FE317E48AB45C6F8AE1F15452F8F99A'
$MinNodeMajor = 24

function Write-Step([string]$text) { Write-Host "`n== $text" -ForegroundColor Cyan }

function Test-Admin {
  $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

$serviceDir = Join-Path $InstallDir 'service'
$wrapper = Join-Path $serviceDir "$ServiceName.exe"
$configFile = Join-Path $DataDir 'till.config.json'
$logDir = Join-Path $DataDir 'logs'

if (-not (Test-Admin)) {
  if ($WhatIfPreference) {
    Write-Warning 'Not an administrator PowerShell: fine for -WhatIf, but the real install needs "Run as administrator".'
  } else {
    throw 'Run this from an administrator PowerShell (right-click PowerShell, "Run as administrator").'
  }
}

# ---------------------------------------------------------------- uninstall
if ($Uninstall) {
  Write-Step "Removing the $ServiceName service and its firewall rule (the data in $DataDir is kept)"
  $service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
  if ($service) {
    if ($service.Status -ne 'Stopped' -and $PSCmdlet.ShouldProcess($ServiceName, 'Stop service')) { Stop-Service -Name $ServiceName }
    if ($PSCmdlet.ShouldProcess($ServiceName, 'Delete service')) {
      if (Test-Path $wrapper) { & $wrapper uninstall | Out-Host } else { sc.exe delete $ServiceName | Out-Host }
    }
  } else {
    Write-Host "No $ServiceName service."
  }
  if (Get-NetFirewallRule -DisplayName $FirewallRule -ErrorAction SilentlyContinue) {
    if ($PSCmdlet.ShouldProcess($FirewallRule, 'Remove firewall rule')) { Remove-NetFirewallRule -DisplayName $FirewallRule }
  }
  Write-Host 'Done. Till data and backups were not touched.'
  return
}

# ---------------------------------------------------------------- 1. code folder
Write-Step "Till code in $InstallDir"
if (-not (Test-Path (Join-Path $InstallDir 'scripts\till.ts'))) { throw "$InstallDir does not hold the till (no scripts\till.ts)." }
$usersRoot = Join-Path $env:SystemDrive 'Users'
if ($InstallDir.StartsWith($usersRoot, [StringComparison]::OrdinalIgnoreCase)) {
  throw "The till code is under $usersRoot, which the service cannot read. Move it to a folder like C:\BusinessStore\pos and run this again."
}

# ---------------------------------------------------------------- 2. Node.js
Write-Step "Node.js $MinNodeMajor or newer"
function Get-NodeMajor {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { return 0 }
  $version = (& $cmd.Source -v).Trim()
  if ($version -match '^v(\d+)\.') { return [int]$Matches[1] }
  return 0
}
$major = Get-NodeMajor
if ($major -lt $MinNodeMajor) {
  if (-not $InstallNode) {
    throw "Node.js $MinNodeMajor or newer is needed (found: $(if ($major) { "v$major" } else { 'none' })). Run again with -InstallNode to install Node $MinNodeMajor with winget, or install it from https://nodejs.org."
  }
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { throw 'winget is not available; install Node.js 24 LTS from https://nodejs.org.' }
  # Pin the 24 line: the LTS alias may already point at a newer major.
  $versions = winget show --id OpenJS.NodeJS.LTS --versions --accept-source-agreements |
    ForEach-Object { $_.Trim() } | Where-Object { $_ -match "^$MinNodeMajor\.\d+\.\d+$" } |
    Sort-Object { [version]$_ } -Descending
  if (-not $versions) { throw "winget lists no Node.js $MinNodeMajor.x; install it from https://nodejs.org." }
  $pick = @($versions)[0]
  if ($PSCmdlet.ShouldProcess("Node.js $pick", 'winget install')) {
    winget install --id OpenJS.NodeJS.LTS --version $pick --exact --silent --accept-package-agreements --accept-source-agreements
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    if ((Get-NodeMajor) -lt $MinNodeMajor) { throw 'Node.js was installed but is not on the PATH yet: open a new administrator PowerShell and run this again.' }
  }
}
$node = if (Get-Command node -ErrorAction SilentlyContinue) { (Get-Command node).Source } else { 'C:\Program Files\nodejs\node.exe' }
Write-Host "Using $node ($(if (Test-Path $node) { & $node -v } else { 'not installed yet' }))"

# ---------------------------------------------------------------- 3. data folder and first setup
Write-Step "Till data in $DataDir"
if (-not (Test-Path $DataDir) -and $PSCmdlet.ShouldProcess($DataDir, 'Create data folder')) {
  New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
}
if (-not (Test-Path $logDir) -and $PSCmdlet.ShouldProcess($logDir, 'Create log folder')) {
  New-Item -ItemType Directory -Path $logDir -Force | Out-Null
}
if (Test-Path $configFile) {
  Write-Host "Set up already: $configFile"
} elseif ($PSCmdlet.ShouldProcess($configFile, 'Run npm run till:setup (asks the shop name, admin and PIN)')) {
  Write-Host 'Answer the questions. For the database folder press Enter: it goes in' (Join-Path $DataDir 'data')
  $env:TILL_CONFIG = $configFile
  Push-Location $DataDir
  try {
    & $node (Join-Path $InstallDir 'scripts\till-setup.ts')
    if ($LASTEXITCODE -ne 0) { throw 'Setup did not finish; nothing was installed.' }
  } finally {
    Pop-Location
    Remove-Item Env:\TILL_CONFIG -ErrorAction SilentlyContinue
  }
}
$config = if (Test-Path $configFile) { Get-Content $configFile -Raw | ConvertFrom-Json } else { $null }

# A config written by a restore (or by hand) may lack the shop network or
# backup settings: ask for them rather than install a till that the other
# tills cannot reach, or that never backs up.
function Read-Answer([string]$question, [string]$flag) {
  try {
    return (Read-Host $question).Trim()
  } catch {
    throw "No one to ask: run again with $flag."
  }
}
# A config value, or $null when the file has no such key (StrictMode refuses a missing property).
function Get-Setting($object, [string]$name) {
  if ($object -and $object.PSObject.Properties.Name -contains $name) { return $object.$name }
  return $null
}
if ($config) {
  $hasHost = [bool](Get-Setting $config 'host')
  $hasBackup = [bool](Get-Setting $config 'backupDir')
  $lacking = @()
  if (-not $hasHost) { $lacking += 'shop network' }
  if (-not $hasBackup) { $lacking += 'backup' }
  if ($lacking.Count -gt 0) {
    $noun = if ($lacking.Count -gt 1) { 'settings' } else { 'setting' }
    Write-Host "$configFile lacks the $($lacking -join ' and ') $noun."
  }
  $changes = @()
  $newHost = $null
  if ($ShopNetwork) {
    $newHost = if ($ShopNetwork -eq 'Yes') { '0.0.0.0' } else { '127.0.0.1' }
  } elseif (-not $hasHost) {
    $answer = Read-Answer 'Let other tills on the shop network connect to this PC? (y/N)' '-ShopNetwork Yes|No'
    if (@('', 'y', 'yes', 'n', 'no') -notcontains $answer.ToLower()) { throw 'Answer y or n for the shop network. Nothing was installed.' }
    $newHost = if ($answer.ToLower().StartsWith('y')) { '0.0.0.0' } else { '127.0.0.1' }
  }
  $newBackup = $null
  $setBackup = $false
  if ($BackupDir) {
    $setBackup = $true
    $newBackup = if ($BackupDir -eq 'none') { $null } else { [IO.Path]::GetFullPath($BackupDir) }
  } elseif (-not $hasBackup) {
    $answer = Read-Answer 'Daily backup folder on a second disk or USB drive, for example E:\till-backups (Enter to skip)' '-BackupDir <folder> (or -BackupDir none)'
    $setBackup = $true
    $newBackup = if ($answer) { [IO.Path]::GetFullPath($answer) } else { $null }
  }
  if ($newHost -and $newHost -ne (Get-Setting $config 'host')) { $changes += "host $newHost" }
  if ($setBackup -and $newBackup -ne (Get-Setting $config 'backupDir')) { $changes += "backupDir $(if ($newBackup) { $newBackup } else { 'none' })" }
  if ($newHost) { $config | Add-Member -NotePropertyName host -NotePropertyValue $newHost -Force }
  if ($setBackup) { $config | Add-Member -NotePropertyName backupDir -NotePropertyValue $newBackup -Force }
  if ($changes.Count -gt 0 -and $PSCmdlet.ShouldProcess($configFile, "Set $($changes -join ' and ')")) {
    # UTF-8 without a BOM: the till reads it with JSON.parse.
    [IO.File]::WriteAllText($configFile, ($config | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
  }
}
$onNetwork = (Get-Setting $config 'host') -eq '0.0.0.0'
$backupDir = if (Get-Setting $config 'backupDir') { [string](Get-Setting $config 'backupDir') } else { $null }
if (Get-Setting $config 'port') { $Port = [int](Get-Setting $config 'port') }

# ---------------------------------------------------------------- 4. WinSW, checked
Write-Step "Service wrapper WinSW v2.15.0 in $serviceDir"
if (-not (Test-Path $serviceDir) -and $PSCmdlet.ShouldProcess($serviceDir, 'Create folder')) {
  New-Item -ItemType Directory -Path $serviceDir -Force | Out-Null
}
$haveGoodWrapper = (Test-Path $wrapper) -and ((Get-FileHash $wrapper -Algorithm SHA256).Hash -eq $WinSwSha256)
if (-not $haveGoodWrapper -and $PSCmdlet.ShouldProcess($WinSwUrl, "Download to $wrapper and check SHA-256 $WinSwSha256")) {
  $download = "$wrapper.download"
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  Invoke-WebRequest -Uri $WinSwUrl -OutFile $download -UseBasicParsing
  $hash = (Get-FileHash $download -Algorithm SHA256).Hash
  if ($hash -ne $WinSwSha256) {
    Remove-Item $download -Force
    throw "The downloaded WinSW does not match its published SHA-256 (got $hash). Nothing was installed."
  }
  Move-Item $download $wrapper -Force
}

# ---------------------------------------------------------------- 5. the service
Write-Step "Service $ServiceName (starts on boot, restarts after a crash)"
$xml = @"
<service>
  <id>$ServiceName</id>
  <name>Business Store Till</name>
  <description>Business Store till server: the shop's tills connect to it on port $Port.</description>
  <executable>$node</executable>
  <arguments>"$(Join-Path $InstallDir 'scripts\till.ts')"</arguments>
  <workingdirectory>$DataDir</workingdirectory>
  <env name="TILL_CONFIG" value="$configFile"/>
  <startmode>Automatic</startmode>
  <onfailure action="restart" delay="10 sec"/>
  <onfailure action="restart" delay="10 sec"/>
  <onfailure action="restart" delay="60 sec"/>
  <resetfailure>1 hour</resetfailure>
  <stoptimeout>15 sec</stoptimeout>
  <requiredPrivileges>
    <privilege>SeChangeNotifyPrivilege</privilege>
  </requiredPrivileges>
  <logpath>$logDir</logpath>
  <log mode="roll-by-size">
    <sizeThreshold>10240</sizeThreshold>
    <keepFiles>8</keepFiles>
  </log>
</service>
"@
$xmlPath = Join-Path $serviceDir "$ServiceName.xml"
if ($PSCmdlet.ShouldProcess($xmlPath, 'Write service definition')) {
  Set-Content -Path $xmlPath -Value $xml -Encoding UTF8
}
$existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($existing) {
  Write-Host "$ServiceName is already installed; its definition was refreshed."
} elseif ($PSCmdlet.ShouldProcess($ServiceName, 'Install service')) {
  & $wrapper install | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "Installing the service failed (exit $LASTEXITCODE)." }
}
if ($PSCmdlet.ShouldProcess($ServiceName, "Run as $ServiceAccount; Windows restarts it if the wrapper itself fails")) {
  sc.exe config $ServiceName obj= $ServiceAccount | Out-Host
  sc.exe failure $ServiceName reset= 3600 actions= restart/10000/restart/10000/restart/60000 | Out-Host
}

# Only Administrators, SYSTEM and the service may read the data (PIN hashes, sales).
if ($PSCmdlet.ShouldProcess($DataDir, "Limit access to Administrators, SYSTEM and $ServiceAccount")) {
  icacls $DataDir /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' "${ServiceAccount}:(OI)(CI)M" | Out-Host
  icacls $InstallDir /grant "${ServiceAccount}:(OI)(CI)RX" | Out-Host
}
if ($backupDir) {
  if (-not (Test-Path $backupDir)) {
    Write-Warning "The backup folder $backupDir is not there now (USB drive unplugged?). Backups will fail until it is."
  } elseif ($PSCmdlet.ShouldProcess($backupDir, "Let $ServiceAccount write backups")) {
    # FAT/exFAT USB drives have no permissions to set; icacls just reports that.
    icacls $backupDir /grant "${ServiceAccount}:(OI)(CI)M" | Out-Host
  }
} else {
  Write-Warning 'No backup folder is set. Add "backupDir" to till.config.json (a second disk or USB drive letter; not a mapped network drive) and restart the service.'
}

# ---------------------------------------------------------------- 6. firewall
if ($onNetwork) {
  Write-Step "Firewall: TCP $Port, Private network only, local subnet only"
  $blocks = Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object { $_.Program -ieq $node } |
    Get-NetFirewallRule | Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' -and $_.Enabled -eq 'True' }
  foreach ($block in @($blocks)) {
    Write-Warning "Firewall rule '$($block.DisplayName)' BLOCKS node.exe and wins over any allow rule. Remove it in 'Windows Defender Firewall with Advanced Security' if the other tills can't connect."
  }
  if (Get-NetFirewallRule -DisplayName $FirewallRule -ErrorAction SilentlyContinue) {
    if ($PSCmdlet.ShouldProcess($FirewallRule, 'Replace firewall rule')) { Remove-NetFirewallRule -DisplayName $FirewallRule }
  }
  if ($PSCmdlet.ShouldProcess($FirewallRule, "Allow inbound TCP $Port to $node from LocalSubnet on Private networks")) {
    New-NetFirewallRule -DisplayName $FirewallRule -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port `
      -Program $node -Profile Private -RemoteAddress LocalSubnet | Out-Null
  }
  $public = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.NetworkCategory -eq 'Public' })
  foreach ($net in $public) {
    Write-Warning "The network '$($net.Name)' is set to Public, so other tills cannot connect. If it is the shop's own private network, set it to Private: Settings > Network & internet > (the network) > Private network."
  }
} else {
  Write-Host "`nThe till listens on this PC only (host 127.0.0.1): no firewall rule added."
}

# ---------------------------------------------------------------- 7. start and check
# Start-Service does nothing to a service that is already running, so a re-run
# (new shop network or backup setting, an update, a refreshed definition)
# restarts it instead; otherwise the till would keep its old settings.
function Get-ServiceStartAction($service) {
  if ($service -and [string]$service.Status -eq 'Running') { return 'Restart' }
  return 'Start'
}
$startAction = Get-ServiceStartAction (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)
Write-Step $(if ($startAction -eq 'Restart') { 'Restarting the till so it reads its settings' } else { 'Starting the till' })
$startWhat = if ($startAction -eq 'Restart') { 'Restart service (it is running: a restart applies the new settings)' } else { 'Start service' }
if ($PSCmdlet.ShouldProcess($ServiceName, $startWhat)) {
  if ($startAction -eq 'Restart') { Restart-Service -Name $ServiceName } else { Start-Service -Name $ServiceName }
  $ok = $false
  for ($i = 0; $i -lt 30 -and -not $ok; $i++) {
    Start-Sleep -Seconds 1
    try { Invoke-WebRequest -Uri "http://127.0.0.1:$Port/" -UseBasicParsing -TimeoutSec 2 | Out-Null; $ok = $true } catch { }
  }
  if (-not $ok) { throw "The service started but the till does not answer on port $Port. See the logs in $logDir." }
  Write-Host "The till is running: open http://127.0.0.1:$Port on this PC."
  if ($onNetwork) {
    $ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
      Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | Select-Object -ExpandProperty IPAddress
    foreach ($ip in @($ips)) { Write-Host "Other tills: open http://${ip}:$Port and pair them with an admin PIN." }
  }
}
