# Instalador de Equipo IA (Claude + ChatGPT con tus suscripciones)
# Uso (PowerShell):  irm https://raw.githubusercontent.com/havanaview75-a11y/chat-grupal-ia/main/servidor/instalar.ps1 | iex
$ErrorActionPreference = 'Stop'
$dest = 'C:\equipo-ia'
$repo = 'https://github.com/havanaview75-a11y/chat-grupal-ia/archive/refs/heads/main.zip'

function Refresh-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User') }
function Step($t){ Write-Host "`n==> $t" -ForegroundColor Cyan }

Step 'Revisando Node.js'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host 'Instalando Node.js LTS con winget...'
  winget install -e --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements
  Refresh-Path
}
node --version

Step 'Instalando Claude Code y Codex'
npm.cmd install -g @anthropic-ai/claude-code @openai/codex
Refresh-Path

Step "Descargando Equipo IA en $dest"
$zip = Join-Path $env:TEMP 'equipo-ia.zip'
$tmp = Join-Path $env:TEMP 'equipo-ia-src'
Invoke-WebRequest $repo -OutFile $zip -UseBasicParsing
if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
Expand-Archive $zip $tmp -Force
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item (Join-Path $tmp 'chat-grupal-ia-main\servidor\*') $dest -Recurse -Force

Step 'Creando el arranque'
$bat = Join-Path $dest 'Iniciar Equipo IA.bat'
"@echo off`r`ncd /d `"$dest`"`r`ntitle Equipo IA`r`nnode server.js`r`npause" | Set-Content -Path $bat -Encoding ASCII
$startup = [Environment]::GetFolderPath('Startup')
"@echo off`r`ncd /d `"$dest`"`r`nstart `"Equipo IA`" /min cmd /c node server.js" | Set-Content -Path (Join-Path $startup 'Equipo IA.bat') -Encoding ASCII
Write-Host 'Equipo IA arrancara solo cada vez que inicies sesion en esta computadora.'

Step 'Permiso en el firewall (puerto 3000)'
try {
  netsh advfirewall firewall add rule name="Equipo IA 3000" dir=in action=allow protocol=TCP localport=3000 | Out-Null
  Write-Host 'Listo.'
} catch { Write-Host 'No se pudo (abre PowerShell como administrador si el telefono no conecta).' -ForegroundColor Yellow }

Step 'Iniciando el servidor'
Start-Process cmd -ArgumentList '/c', "`"$bat`"" -WindowStyle Minimized

Write-Host "`n============================================================" -ForegroundColor Green
Write-Host ' FALTA UN SOLO PASO: iniciar sesion con tus suscripciones' -ForegroundColor Green
Write-Host '============================================================' -ForegroundColor Green
Write-Host ' 1) Escribe:  claude.cmd     -> entra con tu cuenta de Claude, luego escribe /exit'
Write-Host ' 2) Escribe:  codex.cmd login -> elige "Sign in with ChatGPT"'
Write-Host ''
Write-Host ' Luego abre en el telefono (con Tailscale activo):'
Write-Host '   http://100.113.214.120:3000' -ForegroundColor Yellow
Write-Host ''
