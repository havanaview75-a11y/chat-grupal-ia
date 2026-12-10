// Equipo IA: chat grupal con Claude y ChatGPT usando TUS suscripciones.
// Claude responde a través de Claude Code (`claude -p`) con tu plan de Claude.
// ChatGPT responde a través de Codex (`codex exec`) con tu plan de ChatGPT.
// Sin dependencias: solo Node.js 18 o superior.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = parseInt(process.env.PORT || '3000', 10);
const PIN = process.env.PIN || '';            // opcional: exige un PIN para usar el chat
const TIMEOUT_MS = 5 * 60 * 1000;
const WORK = path.join(os.tmpdir(), 'equipo-ia-work');   // carpeta vacía donde corren las IAs
fs.mkdirSync(WORK, { recursive: true });

function run(cmd, input, outFile) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, { shell: true, cwd: WORK, windowsHide: true });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('tardó demasiado en responder')); }, TIMEOUT_MS);
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      let text = out;
      if (outFile) { try { text = fs.readFileSync(outFile, 'utf8'); fs.unlinkSync(outFile); } catch (e) {} }
      text = (text || '').trim();
      if (code !== 0 && !text) return reject(new Error((err || 'salió con código ' + code).trim().split('\n').slice(-3).join(' ')));
      resolve(text);
    });
    child.stdin.end(input, 'utf8');
  });
}

// ---------- TradingView (solo lectura) ----------
// Se activa cuando existe tv-mcp.json (lo crea instalar-tradingview.ps1).
const TV_CFG = path.join(__dirname, 'tv-mcp.json');
const TV_TOOLS = [
  'tv_health_check', 'chart_get_state', 'chart_get_visible_range', 'data_get_ohlcv',
  'data_get_study_values', 'data_get_indicator', 'data_get_pine_labels', 'data_get_pine_lines',
  'data_get_pine_tables', 'data_get_pine_boxes', 'data_get_strategy_results', 'data_get_trades',
  'data_get_equity', 'quote_get', 'symbol_info', 'depth_get', 'pane_list', 'tab_list',
  'watchlist_get', 'alert_list', 'layout_list', 'draw_list', 'tv_ui_state'
];
const tvOn = () => fs.existsSync(TV_CFG);
const TV_NOTE = `HERRAMIENTAS DE TRADINGVIEW (solo lectura)
Tienes acceso en vivo al gráfico de TradingView abierto en la computadora del equipo, mediante las herramientas de "tradingview" (${TV_TOOLS.join(', ')}).
- Cuando la conversación trate del gráfico, del mercado o de una operación, LÉELO con las herramientas antes de opinar: empieza con chart_get_state, luego quote_get, data_get_ohlcv (pocas velas, p. ej. 50) y data_get_study_values para los indicadores.
- Cita datos concretos (símbolo, temporalidad, precio, valores de indicadores). Nunca inventes números: si una herramienta falla, dilo.
- No puedes cambiar el gráfico ni operar: solo leer. Las decisiones de trading son del humano.

`;

async function askClaude(prompt) {
  // Usa la sesión iniciada con `claude` (tu plan de Claude). Sin herramientas propias;
  // si TradingView está configurado, solo puede usar sus herramientas de lectura.
  if (tvOn()) {
    const allowed = TV_TOOLS.map(t => 'mcp__tradingview__' + t).join(',');
    return run(`claude -p --tools "" --mcp-config "${TV_CFG}" --strict-mcp-config --allowedTools "${allowed}" --output-format text`, TV_NOTE + prompt);
  }
  return run('claude -p --tools "" --output-format text', prompt);
}
async function askChatGPT(prompt) {
  // Solo lectura y en una carpeta vacía. Usa la sesión iniciada con `codex login` (tu plan de ChatGPT).
  // TradingView se registra en ~/.codex/config.toml con solo las herramientas de lectura.
  const outFile = path.join(WORK, 'gpt-' + Date.now() + '.txt');
  return run(`codex exec --skip-git-repo-check -s read-only -o "${outFile}" -`, (tvOn() ? TV_NOTE : '') + prompt, outFile);
}

const busy = { claude: false, chatgpt: false };

const server = http.createServer(async (req, res) => {
  const send = (status, body, type = 'application/json') => {
    res.writeHead(status, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store' });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };

  if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/?') || req.url === '/index.html')) {
    return send(200, fs.readFileSync(path.join(__dirname, 'public', 'index.html')), 'text/html');
  }
  if (req.method === 'GET' && req.url === '/api/status') {
    return send(200, { ok: true, pin: !!PIN, tradingview: tvOn() });
  }
  if (req.method === 'POST' && req.url === '/api/agent') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 2e6) req.destroy(); });
    req.on('end', async () => {
      let data;
      try { data = JSON.parse(body); } catch (e) { return send(400, { error: 'petición inválida' }); }
      if (PIN && data.pin !== PIN) return send(401, { error: 'PIN incorrecto (⚙️ Ajustes)' });
      const who = data.who;
      if (who !== 'claude' && who !== 'chatgpt') return send(400, { error: 'agente desconocido' });
      if (busy[who]) return send(429, { error: 'todavía está respondiendo el mensaje anterior' });
      busy[who] = true;
      const t0 = Date.now();
      try {
        const text = who === 'claude' ? await askClaude(data.prompt) : await askChatGPT(data.prompt);
        console.log(`[${new Date().toLocaleTimeString()}] ${who} respondió en ${((Date.now() - t0) / 1000).toFixed(1)} s`);
        send(200, { text });
      } catch (e) {
        console.error(`[${who}]`, e.message);
        send(500, { error: e.message });
      } finally { busy[who] = false; }
    });
    return;
  }
  send(404, { error: 'no encontrado' });
});

server.listen(PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat()
    .filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
  console.log('\n  Equipo IA funcionando.\n');
  console.log(`  En esta PC:      http://localhost:${PORT}`);
  ips.forEach(ip => console.log(`  En tu teléfono:  http://${ip}:${PORT}   (misma WiFi o Tailscale)`));
  console.log('\n  Deja esta ventana abierta mientras uses el chat.\n');
});
