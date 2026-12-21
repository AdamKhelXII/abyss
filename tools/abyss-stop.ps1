# Stops the Abyss Node server and its reader/solver helpers.

$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$Port = 4321
$PidFile = Join-Path $Root "data\abyss-server.pid"

function Show-AbyssMessage([string]$Text, [string]$Icon = "Information") {
  Add-Type -AssemblyName System.Windows.Forms | Out-Null
  [System.Windows.Forms.MessageBox]::Show($Text, "Abyss", "OK", $Icon) | Out-Null
}

function Stop-IfMatch($ProcessId, [string]$Pattern) {
  try {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
    if (-not $proc) { return $false }
    if ($proc.CommandLine -and ($proc.CommandLine -like $Pattern)) {
      Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
      return $true
    }
  } catch {}
  return $false
}

try {
  $stopped = $false

  if (Test-Path -LiteralPath $PidFile) {
    $savedPid = (Get-Content -LiteralPath $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($savedPid -match "^\d+$") {
      if (Stop-IfMatch ([int]$savedPid) "*server.mjs*") { $stopped = $true }
    }
    Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
  }

  $listeners = @()
  try {
    $listeners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
  } catch {}
  foreach ($listener in $listeners) {
    if (Stop-IfMatch $listener.OwningProcess "*server.mjs*") { $stopped = $true }
  }

  $rootPattern = [regex]::Escape($Root)
  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object {
      $_.CommandLine -and (
        ($_.CommandLine -match $rootPattern -and $_.CommandLine -match "server\.mjs") -or
        ($_.CommandLine -match $rootPattern -and $_.CommandLine -match "reader_server\.py") -or
        ($_.CommandLine -match $rootPattern -and $_.CommandLine -match "lek_solver\.py")
      )
    } |
    ForEach-Object {
      Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
      $stopped = $true
    }

  if ($stopped) {
    Show-AbyssMessage "Abyss has been stopped."
  } else {
    Show-AbyssMessage "Abyss was not running."
  }
} catch {
  Show-AbyssMessage ("Abyss could not be stopped.`r`n" + $_.Exception.Message) "Error"
  exit 1
}
