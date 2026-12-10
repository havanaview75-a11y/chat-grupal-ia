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

async function askClaude(prompt) {
  // Sin herramientas: solo conversa. Usa la sesión iniciada con `claude` (tu plan de Claude).
  return run('claude -p --tools "" --output-format text', prompt);
}
async function askChatGPT(prompt) {
  // Solo lectura y en una carpeta vacía. Usa la sesión iniciada con `codex login` (tu plan de ChatGPT).
  const outFile = path.join(WORK, 'gpt-' + Date.now() + '.txt');
  return run(`codex exec --skip-git-repo-check -s read-only -o "${outFile}" -`, prompt, outFile);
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
    return send(200, { ok: true, pin: !!PIN });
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
