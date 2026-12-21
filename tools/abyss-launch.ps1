# Starts Abyss if needed, waits until it responds, then opens the site.
# Invoked hidden by Abyss.vbs. Do not require a terminal.

$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$Port = 4321
$LocalUrl = "http://127.0.0.1:$Port/"
$HealthUrl = "http://127.0.0.1:$Port/api/health"
$PidFile = Join-Path $Root "data\abyss-server.pid"
$OutLog = Join-Path $Root "data\abyss-out.log"
$ErrLog = Join-Path $Root "data\abyss-err.log"

function Show-AbyssMessage([string]$Text, [string]$Icon = "Error") {
  Add-Type -AssemblyName System.Windows.Forms | Out-Null
  [System.Windows.Forms.MessageBox]::Show($Text, "Abyss", "OK", $Icon) | Out-Null
}

function Test-AbyssHealth {
  try {
    $response = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 2
    return ($response.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Test-PortOpen {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $async = $client.BeginConnect("127.0.0.1", $Port, $null, $null)
    if (-not $async.AsyncWaitHandle.WaitOne(400)) { return $false }
    $client.EndConnect($async)
    return $true
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

function Resolve-NodeExe {
  $candidates = New-Object System.Collections.Generic.List[string]
  try {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { [void]$candidates.Add($cmd.Source) }
  } catch {}
  [void]$candidates.Add((Join-Path $env:LOCALAPPDATA "nvm\v22.21.0\node.exe"))
  [void]$candidates.Add("C:\nvm4w\nodejs\node.exe")
  [void]$candidates.Add((Join-Path $env:ProgramFiles "nodejs\node.exe"))
  [void]$candidates.Add((Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe"))

  foreach ($candidate in $candidates) {
    if (-not $candidate -or -not (Test-Path -LiteralPath $candidate)) { continue }
    $dir = Split-Path -Parent $candidate
    $dirItem = Get-Item -LiteralPath $dir -Force
    if ($dirItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      $target = $dirItem.Target
      if ($target -is [array]) { $target = $target[0] }
      if ($target) {
        $resolved = Join-Path $target "node.exe"
        if (Test-Path -LiteralPath $resolved) {
          return (Get-Item -LiteralPath $resolved).FullName
        }
      }
    }
    return (Get-Item -LiteralPath $candidate).FullName
  }
  return $null
}

function Open-AbyssSite {
  $chrome = Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe"
  if (Test-Path -LiteralPath $chrome) {
    Start-Process -FilePath $chrome -ArgumentList @("--app=$LocalUrl")
    return
  }
  Start-Process $LocalUrl
}

try {
  if (-not (Test-Path -LiteralPath $Root)) {
    Show-AbyssMessage "Abyss folder was not found:`r`n$Root"
    exit 1
  }
  $serverFile = Join-Path $Root "server.mjs"
  if (-not (Test-Path -LiteralPath $serverFile)) {
    Show-AbyssMessage "Abyss server file is missing:`r`n$serverFile"
    exit 1
  }

  $alreadyRunning = Test-AbyssHealth
  if (-not $alreadyRunning) {
    if (Test-PortOpen) {
      Show-AbyssMessage "Port $Port is already in use, but Abyss did not respond.`r`nClose the other program using that port, then open Abyss again."
      exit 1
    }

    $nodeExe = Resolve-NodeExe
    if (-not $nodeExe) {
      Show-AbyssMessage "Node.js was not found.`r`nInstall Node.js 18 or newer, then open Abyss again."
      exit 1
    }

    $dataDir = Join-Path $Root "data"
    if (-not (Test-Path -LiteralPath $dataDir)) {
      New-Item -ItemType Directory -Path $dataDir | Out-Null
    }

    $proc = Start-Process -FilePath $nodeExe -ArgumentList "server.mjs" -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput $OutLog -RedirectStandardError $ErrLog -PassThru
    Set-Content -LiteralPath $PidFile -Value $proc.Id -Encoding ascii

    $ready = $false
    for ($i = 0; $i -lt 60; $i++) {
      Start-Sleep -Milliseconds 500
      if (Test-AbyssHealth) { $ready = $true; break }
      if ($proc.HasExited) { break }
    }

    if (-not $ready) {
      $detail = "Abyss did not start."
      if ($proc.HasExited) {
        $detail = "Abyss exited before it became ready (exit code $($proc.ExitCode))."
      }
      $detail += "`r`nSee:`r`n$ErrLog`r`n$OutLog"
      Show-AbyssMessage $detail
      exit 1
    }
  }

  Open-AbyssSite
} catch {
  Show-AbyssMessage ("Abyss could not start.`r`n" + $_.Exception.Message)
  exit 1
}
