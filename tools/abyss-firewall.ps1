# Adds a narrowly scoped inbound rule so phones on the same Wi-Fi can open Abyss.
# Run from an elevated PowerShell window. Does not expose Abyss to the public internet
# beyond the local subnet.

$ErrorActionPreference = "Stop"
$ruleName = "Abyss LAN TCP 4321"
$nodePath = Join-Path $env:LOCALAPPDATA "nvm\v22.21.0\node.exe"
if (-not (Test-Path -LiteralPath $nodePath)) {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { $nodePath = $cmd.Source }
}

$existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if ($existing) {
  Write-Host "Firewall rule already exists: $ruleName"
  exit 0
}

$params = @{
  DisplayName   = $ruleName
  Direction     = "Inbound"
  Action        = "Allow"
  Protocol      = "TCP"
  LocalPort     = 4321
  RemoteAddress = "LocalSubnet"
  Profile       = "Private,Public"
  Description   = "Allow phones and other devices on the same Wi-Fi to open Abyss on port 4321."
}
if ($nodePath -and (Test-Path -LiteralPath $nodePath)) {
  $params.Program = $nodePath
}

New-NetFirewallRule @params | Out-Null
Write-Host "Created firewall rule: $ruleName"
