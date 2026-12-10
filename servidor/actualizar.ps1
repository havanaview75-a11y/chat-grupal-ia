# Actualiza Equipo IA con la ultima version de GitHub y reinicia el servidor.
# Uso (PowerShell):
#   irm https://raw.githubusercontent.com/havanaview75-a11y/chat-grupal-ia/main/servidor/actualizar.ps1 | iex
$ErrorActionPreference = 'Stop'
$dest = 'C:\equipo-ia'
$repo = 'https://github.com/havanaview75-a11y/chat-grupal-ia/archive/refs/heads/main.zip'

Write-Host "`n==> Descargando la ultima version" -ForegroundColor Cyan
$zip = Join-Path $env:TEMP 'equipo-ia.zip'; $tmp = Join-Path $env:TEMP 'equipo-ia-src'
Invoke-WebRequest $repo -OutFile $zip -UseBasicParsing
if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
Expand-Archive $zip $tmp -Force
Copy-Item (Join-Path $tmp 'chat-grupal-ia-main\servidor\*') $dest -Recurse -Force

Write-Host "`n==> Reiniciando el servidor del chat" -ForegroundColor Cyan
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*server.js*' -and $_.CommandLine -notlike '*tradingview*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Sleep 1
Start-Process cmd -ArgumentList '/c', "`"$dest\Iniciar Equipo IA.bat`"" -WindowStyle Minimized
Start-Sleep 3
try {
  Invoke-RestMethod 'http://127.0.0.1:3000/api/status' -TimeoutSec 5 | Out-Null
  Write-Host "`nListo: Equipo IA actualizado y funcionando." -ForegroundColor Green
} catch { Write-Host "`nEl servidor no respondio. Abre C:\equipo-ia\Iniciar Equipo IA.bat y manda una captura." -ForegroundColor Yellow }
