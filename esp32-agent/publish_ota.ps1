param(
  [string]$Target = "lilygo-t-display-s3-voice",
  [ValidateSet("stable", "beta")]
  [string]$Channel = "stable",
  [string]$BrokerUrl = "https://broker-esp32-production.up.railway.app",
  [string]$TenantToken = "demo-admin-matriz",
  [string]$Notes = "",
  [switch]$NoRollout
)

$ErrorActionPreference = "Stop"
$AgentDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ConfigH = Join-Path $AgentDir "include\config.h"

if (-not (Test-Path $ConfigH)) {
  throw "config.h nao encontrado em $ConfigH"
}

$cfgText = Get-Content $ConfigH -Raw
if ($cfgText -match '#define\s+ALO_FW_VERSION\s+"([^"]+)"') {
  $Version = $Matches[1]
} else {
  throw "Nao foi possivel extrair ALO_FW_VERSION de $ConfigH"
}

Write-Host "=== Compilando $Target (v$Version)... ===" -ForegroundColor Cyan
Push-Location $AgentDir
try {
  pio run -e $Target
  if ($LASTEXITCODE -ne 0) {
    throw "Build PlatformIO falhou para $Target"
  }
} finally {
  Pop-Location
}

$BinPath = Join-Path $env:LOCALAPPDATA "pio-builds\alo-printer-esp32\$Target\firmware.bin"
if (-not (Test-Path $BinPath)) {
  throw "Binario nao encontrado em $BinPath"
}

$Bytes = [System.IO.File]::ReadAllBytes($BinPath)
$RolloutStr = if ($NoRollout) { "false" } else { "true" }
$Base = $BrokerUrl.TrimEnd("/")
$Qs = "target=$([uri]::EscapeDataString($Target))&version=$([uri]::EscapeDataString($Version))&channel=$Channel&rollout=$RolloutStr"
if ($Notes) {
  $Qs += "&notes=$([uri]::EscapeDataString($Notes))"
}
$UploadUrl = "$Base/api/firmware/esp32/upload?$Qs"

Write-Host "=== Publicando $Target v$Version ($($Bytes.Length) bytes) -> $Base [$Channel] ===" -ForegroundColor Cyan
$Resp = Invoke-RestMethod -Uri $UploadUrl -Method Post -Body $Bytes `
  -ContentType "application/octet-stream" `
  -Headers @{ "X-Demo-Tenant-Token" = $TenantToken }

Write-Host "OK! Firmware publicado com sucesso!" -ForegroundColor Green
Write-Host "  Target:      $($Resp.firmware.target)"
Write-Host "  Versao:      v$($Resp.firmware.version) ($($Resp.firmware.channel))"
Write-Host "  Tamanho:     $($Resp.firmware.size) bytes"
Write-Host "  SHA-256:     $($Resp.firmware.sha256)"
Write-Host "  Notificadas: $($Resp.notifiedAgents) placa(s) online"
