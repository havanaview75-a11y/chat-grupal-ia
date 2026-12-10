# Conecta Equipo IA con TradingView Desktop (solo lectura) para Claude y ChatGPT.
# Uso (PowerShell COMO ADMINISTRADOR):
#   irm https://raw.githubusercontent.com/havanaview75-a11y/chat-grupal-ia/main/servidor/instalar-tradingview.ps1 | iex
$ErrorActionPreference = 'Stop'
$dest = 'C:\equipo-ia'
$repo = 'https://github.com/havanaview75-a11y/chat-grupal-ia/archive/refs/heads/main.zip'
$readTools = @('tv_health_check','chart_get_state','chart_get_visible_range','data_get_ohlcv',
  'data_get_study_values','data_get_indicator','data_get_pine_labels','data_get_pine_lines',
  'data_get_pine_tables','data_get_pine_boxes','data_get_strategy_results','data_get_trades',
  'data_get_equity','quote_get','symbol_info','depth_get','pane_list','tab_list',
  'watchlist_get','alert_list','layout_list','draw_list','tv_ui_state')

function Step($t){ Write-Host "`n==> $t" -ForegroundColor Cyan }
function Warn($t){ Write-Host $t -ForegroundColor Yellow }
$utf8 = New-Object System.Text.UTF8Encoding($false)

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Warn 'Abre PowerShell como ADMINISTRADOR (clic derecho > Ejecutar como administrador) y vuelve a pegar el comando.'; return }

Step 'Actualizando Equipo IA'
$zip = Join-Path $env:TEMP 'equipo-ia.zip'; $tmp = Join-Path $env:TEMP 'equipo-ia-src'
Invoke-WebRequest $repo -OutFile $zip -UseBasicParsing
if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
Expand-Archive $zip $tmp -Force
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item (Join-Path $tmp 'chat-grupal-ia-main\servidor\*') $dest -Recurse -Force

Step 'Instalando el conector de TradingView (tradingview-mcp 1.0.1)'
npm.cmd install -g tradingview-mcp@1.0.1
$npmRoot = (npm.cmd root -g | Out-String).Trim()
$mcp = Join-Path $npmRoot 'tradingview-mcp\src\server.js'
if (-not (Test-Path $mcp)) { throw "No encontre $mcp" }

Step 'Registrando TradingView para Claude (solo lectura)'
$cfg = @{ mcpServers = @{ tradingview = @{ command = 'node'; args = @($mcp) } } } | ConvertTo-Json -Depth 5
[IO.File]::WriteAllText((Join-Path $dest 'tv-mcp.json'), $cfg, $utf8)

Step 'Registrando TradingView para ChatGPT/Codex (solo lectura)'
$codexDir = Join-Path $env:USERPROFILE '.codex'
New-Item -ItemType Directory -Force -Path $codexDir | Out-Null
$toml = Join-Path $codexDir 'config.toml'
$existing = if (Test-Path $toml) { [IO.File]::ReadAllText($toml) } else { '' }
if ($existing -notmatch '\[mcp_servers\.tradingview\]') {
  $tools = ($readTools | ForEach-Object { '"' + $_ + '"' }) -join ', '
  $block = "`r`n[mcp_servers.tradingview]`r`ncommand = `"node`"`r`nargs = ['$mcp']`r`nenabled_tools = [$tools]`r`ndefault_tools_approval_mode = `"approve`"`r`n"
  [IO.File]::AppendAllText($toml, $block, $utf8)
  Write-Host 'Agregado a config.toml.'
} elseif ($existing -notmatch 'default_tools_approval_mode') {
  Warn 'TradingView ya estaba en config.toml sin aprobacion automatica: agrega la linea default_tools_approval_mode = "approve" bajo [mcp_servers.tradingview].'
} else { Write-Host 'Ya estaba en config.toml.' }

Step 'Buscando TradingView Desktop'
$pkg = Get-AppxPackage -Name 'TradingView.Desktop' -ErrorAction SilentlyContinue | Select-Object -First 1
$exe = $null
if ($pkg) {
  $exe = Join-Path $pkg.InstallLocation 'TradingView.exe'
  Write-Host "Version de Microsoft Store: $($pkg.Version)"
  CheckNetIsolation.exe LoopbackExempt -a -n="$($pkg.PackageFamilyName)" | Out-Null
} else {
  foreach ($p in @("$env:LOCALAPPDATA\Programs\TradingView\TradingView.exe", "$env:LOCALAPPDATA\TradingView\TradingView.exe", "$env:ProgramFiles\TradingView\TradingView.exe")) {
    if (Test-Path $p) { $exe = $p; break }
  }
}
if (-not $exe) {
  Warn 'No encontre TradingView Desktop en esta computadora.'
  Warn 'Instalalo desde https://www.tradingview.com/desktop/ , inicia sesion, y vuelve a pegar este comando.'
  return
}

Step 'Creando el lanzador "Abrir TradingView para agentes"'
$launcher = @'
# Abre TradingView Desktop con el puerto local 9222 para que los agentes lean el grafico.
$pkg = Get-AppxPackage -Name 'TradingView.Desktop' -ErrorAction SilentlyContinue | Select-Object -First 1
$exe = if ($pkg) { Join-Path $pkg.InstallLocation 'TradingView.exe' } else { '__EXE__' }
Get-Process TradingView -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep 2
Start-Process -FilePath $exe -ArgumentList '--remote-debugging-port=9222','--remote-debugging-address=127.0.0.1'
'@
$launcher = $launcher.Replace('__EXE__', $exe)
[IO.File]::WriteAllText((Join-Path $dest 'abrir-tradingview.ps1'), $launcher, $utf8)
$bat = "@echo off`r`npowershell -NoProfile -ExecutionPolicy Bypass -File `"$dest\abrir-tradingview.ps1`""
[IO.File]::WriteAllText((Join-Path $dest 'Abrir TradingView para agentes.bat'), $bat, [Text.Encoding]::ASCII)
$startup = [Environment]::GetFolderPath('Startup')
[IO.File]::WriteAllText((Join-Path $startup 'TradingView para agentes.bat'), $bat, [Text.Encoding]::ASCII)
Write-Host 'TradingView se abrira listo para los agentes cada vez que inicies sesion.'

Step 'Abriendo TradingView con el puerto local 9222'
& powershell -NoProfile -ExecutionPolicy Bypass -File "$dest\abrir-tradingview.ps1"
$ok = $false
for ($i = 0; $i -lt 30; $i++) {
  try { Invoke-RestMethod 'http://127.0.0.1:9222/json/version' -TimeoutSec 2 | Out-Null; $ok = $true; break } catch { Start-Sleep 2 }
}
if ($ok) { Write-Host 'TradingView responde en el puerto 9222.' -ForegroundColor Green }
else { Warn 'TradingView no abrio el puerto 9222. Manda una captura de esta ventana.' }

Step 'Reiniciando el servidor del chat'
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*server.js*' -and $_.CommandLine -notlike '*tradingview*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Process cmd -ArgumentList '/c', "`"$dest\Iniciar Equipo IA.bat`"" -WindowStyle Minimized
Start-Sleep 4

Step 'Prueba: cada agente lee el grafico'
Write-Host 'Abre un grafico en TradingView (por ejemplo MYM1!). La prueba tarda hasta 1-2 minutos...'
$q = 'Usa tus herramientas de TradingView (chart_get_state y quote_get) y responde en UNA linea: simbolo, temporalidad y ultimo precio.'
foreach ($who in 'claude','chatgpt') {
  try {
    $body = @{ who = $who; prompt = $q } | ConvertTo-Json
    $r = Invoke-RestMethod 'http://127.0.0.1:3000/api/agent' -Method Post -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 300
    Write-Host "$who -> $($r.text)" -ForegroundColor Green
  } catch { Warn "$who -> error: $($_.Exception.Message)" }
}
Write-Host "`nListo. En el telefono escribe por ejemplo: 'Equipo, lean mi grafico y diganme que ven.'" -ForegroundColor Green
