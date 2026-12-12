# Script de configuração automática do Cloudflare Tunnel neste PC (Windows)
$ErrorActionPreference = "Stop"

$Cloudflared = "C:\Program Files (x86)\cloudflared\cloudflared.exe"
if (-not (Test-Path $Cloudflared)) {
  $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($cmd) {
    $Cloudflared = $cmd.Source
  } else {
    Write-Host "cloudflared não encontrado. A instalar via winget..." -ForegroundColor Yellow
    winget install --id Cloudflare.cloudflared -e --accept-source-agreements --accept-package-agreements
  }
}

$CfDir = Join-Path $env:USERPROFILE ".cloudflared"
if (-not (Test-Path $CfDir)) {
  New-Item -ItemType Directory -Path $CfDir | Out-Null
}

Write-Host "=== Configuração Cloudflare para NovaMail Studio ===" -ForegroundColor Cyan
Write-Host "Usando: $Cloudflared"

$CertFile = Join-Path $CfDir "cert.pem"
if (-not (Test-Path $CertFile)) {
  Write-Host "`n[1/4] Vai abrir o navegador para iniciares sessão na tua conta Cloudflare e escolheres o teu domínio..." -ForegroundColor Yellow
  & $Cloudflared tunnel login
} else {
  Write-Host "`n[1/4] Login Cloudflare já encontrado ($CertFile)." -ForegroundColor Green
}

$TunnelName = "novamail"
Write-Host "`n[2/4] A verificar/criar túnel '$TunnelName'..." -ForegroundColor Cyan
$existingList = & $Cloudflared tunnel list --output json | ConvertFrom-Json
$tunnel = $existingList | Where-Object { $_.name -eq $TunnelName } | Select-Object -First 1

if (-not $tunnel) {
  & $Cloudflared tunnel create $TunnelName
  $existingList = & $Cloudflared tunnel list --output json | ConvertFrom-Json
  $tunnel = $existingList | Where-Object { $_.name -eq $TunnelName } | Select-Object -First 1
}

if (-not $tunnel) {
  throw "Não foi possível obter o ID do túnel '$TunnelName'."
}

$TunnelId = $tunnel.id
$CredFile = Join-Path $CfDir "$TunnelId.json"
Write-Host "Túnel ativo: $TunnelName ($TunnelId)" -ForegroundColor Green

$Hostname = Read-Host "`n[3/4] Escreve o subdomínio para o teu email/webmail (ex: mail.oteudominio.pt)"
if ([string]::IsNullOrWhiteSpace($Hostname)) {
  throw "Hostname obrigatório."
}

& $Cloudflared tunnel route dns $TunnelName $Hostname

$ConfigPath = Join-Path $CfDir "config.yml"
@"
tunnel: $TunnelId
credentials-file: $CredFile
protocol: http2

ingress:
  - hostname: $Hostname
    service: http://127.0.0.1:3000
  - service: http_status:404
"@ | Set-Content -Path $ConfigPath -Encoding UTF8

Write-Host "`n[4/4] Ficheiro gerado em: $ConfigPath" -ForegroundColor Green
Write-Host "O teu endpoint webhook para o Cloudflare Email Worker será:" -ForegroundColor Cyan
Write-Host "  https://$Hostname/api/inbound" -ForegroundColor White

$RunNow = Read-Host "`nQueres iniciar o túnel agora? (S/N)"
if ($RunNow -match "^[sSyY]") {
  Write-Host "A iniciar túnel Cloudflare -> http://127.0.0.1:3000 (Ctrl+C para parar)..." -ForegroundColor Green
  & $Cloudflared tunnel run $TunnelName
} else {
  Write-Host "Para iniciar mais tarde, executa: `"$Cloudflared`" tunnel run $TunnelName" -ForegroundColor Yellow
}
