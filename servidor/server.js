// Equipo IA: chat grupal con Claude y ChatGPT usando TUS suscripciones.
// Claude responde a través de Claude Code (`claude -p`) con tu plan de Claude.
// ChatGPT responde a través de Codex (`codex exec`) con tu plan de ChatGPT.
// El equipo trabaja AQUÍ, en el server: puedes cerrar el teléfono y siguen.
// Sin dependencias: solo Node.js 18 o superior.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = parseInt(process.env.PORT || '3000', 10);
const PIN = process.env.PIN || '';            // opcional: exige un PIN para usar el chat
const TIMEOUT_MS = 8 * 60 * 1000;
const WORK = path.join(os.tmpdir(), 'equipo-ia-work');   // carpeta vacía donde corren las IAs
const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
fs.mkdirSync(WORK, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- Estado persistente ----------
const DEFAULT_ROLES = {
  claude: 'Arquitecto y redactor: organiza el plan, reparte el trabajo, redacta y mantiene el documento del equipo claro y bien estructurado.',
  chatgpt: 'Generador de ideas y revisor crítico: propone alternativas y ejemplos, detecta errores o huecos y exige mejoras concretas antes de aprobar.'
};
// Mensajes programados (hora de Nueva York, lunes a viernes). Los envía el server solo: Joany no tiene que escribir nada.
const REVIEWS_ON = ['09:30', '10:15', '11:00'];
const DEFAULT_SCHEDULE = [
  { on: false, time: '09:15', text: 'preparación', mode: 'team' },
  ...['09:30','09:45','10:00','10:15','10:30','10:45','11:00','11:15','11:30']
     .map(t => ({ on: REVIEWS_ON.includes(t), time: t, text: 'revisión', mode: 'simple' })),
  { on: true, time: '16:05', text: 'cierre', mode: 'auto' }
];
let state = {
  version: 1,
  messages: [],                 // {id, from: 'me'|'claude'|'chatgpt'|'system', text, t, doc?, kind?}
  doc: { text: '', by: '', t: 0 },
  cfg: { name: 'Joany', mode: 'auto', roleClaude: DEFAULT_ROLES.claude, roleGpt: DEFAULT_ROLES.chatgpt,
         maxTurnsTeam: 8, maxTurnsAuto: 24, extra: '', active: { claude: true, chatgpt: true }, quality: 'balanced',
         schedule: DEFAULT_SCHEDULE, schedVersion: 2, skipDates: '2026-12-25, 2027-01-01' },
  running: false,
  status: ''
};
try {
  const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  const savedCfg = saved.cfg || {};
  if ((savedCfg.schedVersion || 0) < 2) { delete savedCfg.schedule; delete savedCfg.schedVersion; }  // horario nuevo con revisiones activas
  state = Object.assign(state, saved, { cfg: Object.assign(state.cfg, savedCfg), running: false, status: '' });
} catch (e) {}
function save() {
  state.version++;
  try { fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state)); fs.renameSync(STATE_FILE + '.tmp', STATE_FILE); } catch (e) { console.error('No pude guardar:', e.message); }
}
function push(from, text, extra) {
  const m = Object.assign({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), from, text, t: Date.now() }, extra || {});
  state.messages.push(m); save(); return m;
}
function setStatus(s) { state.status = s; state.version++; }

// ---------- Calidad vs. consumo ----------
// max: modelo más potente de Claude y todo el historial. balanced: modelo por defecto del plan,
// historial reciente (el trabajo vive en el documento, que siempre se envía completo). save: modelo ligero.
const QUALITY = {
  max:      { claudeModel: 'opus',   history: 80 },
  balanced: { claudeModel: '',       history: 30 },
  save:     { claudeModel: 'sonnet', history: 16 }
};
const q = () => QUALITY[state.cfg.quality] || QUALITY.balanced;
// Agentes que agotaron su límite de uso: no se les vuelve a llamar hasta esa hora.
const exhaustedUntil = { claude: 0, chatgpt: 0 };
const isExhausted = w => Date.now() < exhaustedUntil[w];
const LIMIT_RE = /usage limit|rate limit|limit reached|quota|too many requests|\b429\b|out of credits|límite/i;

// ---------- Ejecutar los CLIs ----------
let currentAbort = null;
let stopRequested = false, wakeAgain = false;
function killTree(child) {
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else process.kill(-child.pid, 'SIGKILL');
  } catch (e) { try { child.kill('SIGKILL'); } catch (e2) {} }
}
function run(cmd, input, outFile) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, { shell: true, cwd: WORK, windowsHide: true, detached: process.platform !== 'win32' });
    let out = '', err = '', settled = false;
    const finish = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); currentAbort = null; fn(v); };
    const timer = setTimeout(() => { killTree(child); finish(reject, new Error('tardó demasiado en responder')); }, TIMEOUT_MS);
    currentAbort = () => { killTree(child); finish(reject, new Error('detenido')); };
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    child.on('error', e => finish(reject, e));
    child.on('close', code => {
      let text = out;
      if (outFile) { try { text = fs.readFileSync(outFile, 'utf8'); fs.unlinkSync(outFile); } catch (e) {} }
      text = (text || '').trim();
      if (code !== 0 && !text) return finish(reject, new Error((err || 'salió con código ' + code).trim().split('\n').slice(-3).join(' ')));
      finish(resolve, text);
    });
    child.stdin.on('error', () => {});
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
- Cuando el trabajo trate del gráfico, del mercado o de una operación, LÉELO con las herramientas antes de opinar: empieza con chart_get_state, luego quote_get, data_get_ohlcv (pocas velas, p. ej. 50) y data_get_study_values para los indicadores.
- Cita datos concretos (símbolo, temporalidad, precio, valores de indicadores). Nunca inventes números: si una herramienta falla, dilo.
- No puedes cambiar el gráfico ni operar: solo leer.
- Calcula tú mismo los niveles (PDH, PDL, ONH, ONL, rangos) a partir de data_get_ohlcv; no le pidas a Joany que agregue indicadores.
- Si Joany pide VER el gráfico, escribe [captura] en tu mensaje: el servidor adjunta una foto y abre en su pantalla el gráfico en vivo, arriba del chat. Hazlo solo cuando lo pida.
- No le pidas capturas a Joany. Verifica la EMA, el VWAP y otros indicadores con data_get_study_values; si no aparecen en el gráfico, calcúlalos con las velas y dilo.

`;

async function askClaude(prompt) {
  const model = q().claudeModel ? ` --model ${q().claudeModel}` : '';
  if (tvOn()) {
    const allowed = TV_TOOLS.map(t => 'mcp__tradingview__' + t).join(',');
    return run(`claude -p${model} --tools "" --mcp-config "${TV_CFG}" --strict-mcp-config --allowedTools "${allowed}" --output-format text`, TV_NOTE + prompt);
  }
  return run(`claude -p${model} --tools "" --output-format text`, prompt);
}
async function askChatGPT(prompt) {
  const outFile = path.join(WORK, 'gpt-' + Date.now() + '.txt');
  return run(`codex exec --skip-git-repo-check -s read-only -o "${outFile}" -`, (tvOn() ? TV_NOTE : '') + prompt, outFile);
}

// ---------- Instrucciones del equipo ----------
const LABEL = { claude: 'Claude', chatgpt: 'ChatGPT' };
const other = w => w === 'claude' ? 'chatgpt' : 'claude';

function scheduleNote() {
  const on = (state.cfg.schedule || []).filter(s => s.on);
  if (!on.length) return '';
  return `MENSAJES AUTOMÁTICOS
- El servidor publica SOLO estos mensajes, de lunes a viernes (hora de Nueva York): ${on.map(s => s.time + ' «' + s.text + '»').join(', ')}.
- ${state.cfg.name} NO los escribe y no está pendiente de horarios. Nunca le pidas que escriba algo a una hora, que esté atento o que apruebe tareas de Windows: él solo lee los resultados.
- Si quieren cambiar el horario, propónganlo en el chat y ${state.cfg.name} lo ajusta en ⚙️ Ajustes cuando pueda.

`;
}
function systemPrompt(who) {
  const c = state.cfg, me = LABEL[who], oth = LABEL[other(who)];
  const base = `Eres ${me}, miembro de un EQUIPO de trabajo en un chat grupal estilo WhatsApp.
Integrantes:
- ${c.name}: humano, líder del equipo. Da las indicaciones y evalúa los resultados.
- Claude (IA de Anthropic). Rol: ${c.roleClaude}
- ChatGPT (IA de OpenAI). Rol: ${c.roleGpt}
${c.extra ? 'Contexto del equipo: ' + c.extra + '\n' : ''}
${scheduleNote()}CÓMO TRABAJA EL EQUIPO
- Lees TODO el chat. Cada mensaje aparece como "[Nombre]: texto"; los tuyos están marcados con (tú).
- Aporta desde TU rol. No repitas lo que ya dijo ${oth}: construye encima, corrige, complementa o reparte el trabajo.
- Mensajes de chat: naturales y cortos (normalmente 1–5 frases). Lo largo va al documento, no al chat.
- Si no tienes nada útil que añadir, responde exactamente: [silencio]

DOCUMENTO DEL EQUIPO (lo que están construyendo juntos)
- Contenido actual:
<<<
${state.doc.text || '(vacío)'}
>>>
- Para actualizarlo, incluye al final de tu mensaje el documento COMPLETO nuevo entre <documento> y </documento>. Conserva lo bueno de lo que ya hay y añade o mejora tu parte. Solo inclúyelo si cambias algo.
`;
  if (c.mode === 'auto') return base + `
MODO AUTÓNOMO (activo)
- ${c.name} dio la indicación y NO está disponible: no le hagas preguntas ni le pases el turno. Si falta información, toma la decisión más razonable, anótala como "Supuesto" en el documento y sigue.
- Trabajen en ciclo hasta entregar un resultado de calidad: 1) planificar y repartir, 2) ejecutar cada uno su parte en el documento, 3) revisar críticamente el trabajo del otro con criterios concretos, 4) corregir.
- Termina tu mensaje con @${oth} para pasarle el turno.
- Cuando consideres que TODO lo pedido está terminado y revisado, escribe [listo]. Entonces ${oth} lo revisa: si está de acuerdo escribe [aprobado]; si no, dice exactamente qué falta y siguen trabajando.
- Sé exigente: no apruebes trabajo incompleto, con errores o que no cumpla la indicación.
- Responde en el idioma de ${c.name}.`;
  return base + `
TURNOS
- Termina tu mensaje mencionando a quién le toca: @${oth} para que siga, o @${c.name} cuando necesiten su decisión, aprobación o información.
- Cuando la tarea pedida esté terminada, escribe [listo] y resume en una frase para ${c.name}.
- Responde en el idioma que use ${c.name}.`;
}

function promptFor(who, extraInstruction) {
  const conv = state.messages.filter(m => m.from !== 'system').slice(-q().history).map(m => {
    const label = m.from === 'me' ? state.cfg.name : LABEL[m.from];
    return `[${label}${m.from === who ? ' (tú)' : ''}]: ${m.text}${m.doc ? ' (actualizó el documento)' : ''}`;
  }).join('\n\n');
  const firstHuman = state.messages.find(m => m.from === 'me');
  const older = firstHuman && !state.messages.filter(m => m.from !== 'system').slice(-q().history).includes(firstHuman)
    ? `INDICACIÓN ORIGINAL DE ${state.cfg.name}: ${firstHuman.text}\n\n(Mensajes antiguos omitidos; el trabajo completo está en el documento.)\n\n` : '';
  return `${systemPrompt(who)}\n\n${older}CONVERSACIÓN DEL GRUPO HASTA AHORA:\n${conv || '(vacía)'}\n\n${extraInstruction || `Escribe ahora tu siguiente mensaje como ${LABEL[who]}: solo el mensaje, sin tu nombre delante.`}`;
}

// ---------- Turnos ----------
function mentions(text) {
  const t = text.toLowerCase();
  return { claude: /@claude\b/.test(t), chatgpt: /@(chatgpt|gpt)\b/.test(t) };
}
function handoff(text, from) {
  const tail = text.slice(-260).toLowerCase();
  const pos = {
    claude: tail.lastIndexOf('@claude'),
    chatgpt: Math.max(tail.lastIndexOf('@chatgpt'), tail.lastIndexOf('@gpt')),
    human: Math.max(tail.lastIndexOf('@' + state.cfg.name.toLowerCase()), tail.lastIndexOf('@yo'))
  };
  let best = null, bp = -1;
  for (const k in pos) if (pos[k] > bp) { bp = pos[k]; best = k; }
  if (bp < 0 || best === from) return null;
  return best;
}

async function speak(who, extraInstruction, kind) {
  setStatus(`${LABEL[who]} está trabajando…`);
  try {
    const prompt = promptFor(who, extraInstruction);
    let reply = (who === 'claude' ? await askClaude(prompt) : await askChatGPT(prompt)).trim();
    reply = reply.replace(new RegExp('^\\[?' + LABEL[who] + '\\]?\\s*:\\s*', 'i'), '');
    let updated = false;
    const dm = reply.match(/<documento>([\s\S]*?)(<\/documento>|$)/i);
    if (dm) {
      state.doc = { text: dm[1].trim(), by: LABEL[who], t: Date.now() }; updated = true;
      reply = reply.replace(dm[0], '').trim();
    }
    const wantsShot = /\[captura\]/i.test(reply);
    reply = reply.replace(/\[captura\]/ig, '').trim();
    const done = /\[listo\]/i.test(reply);
    const approved = /\[aprobado\]/i.test(reply);
    reply = reply.replace(/\[(listo|aprobado)\]/ig, '').trim();
    const silent = !reply || /^\[?silencio\]?\.?$/i.test(reply);
    if (silent && !updated && !wantsShot) return { silent: true };
    const extra = {};
    if (wantsShot) {
      try { extra.image = await captureChart(); }
      catch (e) { push('system', 'No pude tomar la foto del gráfico: ' + e.message, { error: true }); }
    }
    if (updated) extra.doc = true;
    if (kind) extra.kind = kind;
    if (done) extra.done = true;
    if (approved) extra.approved = true;
    push(who, silent ? (extra.image ? '📷 Así está el gráfico ahora:' : '(actualicé el documento)') : reply, extra);
    return { next: handoff(reply, who), done, approved };
  } catch (e) {
    if (stopRequested) return { error: true };
    if (LIMIT_RE.test(e.message)) {
      exhaustedUntil[who] = Date.now() + 60 * 60 * 1000;   // reintenta en 1 hora
      push('system', `${LABEL[who]} llegó al límite de uso de su plan. El equipo sigue sin ${LABEL[who]} por ahora.`, { error: true });
      return { error: true, limit: true };
    }
    push('system', `${LABEL[who]}: ${e.message}`, { error: true });
    return { error: true };
  } finally { setStatus(''); }
}

let modeOverride = '';
async function runLoop(trigger, mode) {
  if (mode) modeOverride = mode;
  if (state.running) { wakeAgain = true; return; }
  state.running = true; stopRequested = false; save();
  try {
    do {
      wakeAgain = false;
      const m = modeOverride; modeOverride = '';
      await oneRound(trigger, m);
      trigger = '';
    } while (wakeAgain && !stopRequested);
  } catch (e) {
    push('system', 'Error del equipo: ' + e.message, { error: true });
  } finally {
    if (stopRequested) push('system', 'Detenido.');
    state.running = false; stopRequested = false; setStatus(''); save();
  }
}

async function oneRound(text, modeOv) {
  const c = Object.assign({}, state.cfg, modeOv ? { mode: modeOv } : {});
  const active = { claude: c.active.claude && !isExhausted('claude'), chatgpt: c.active.chatgpt && !isExhausted('chatgpt') };
  if (!active.claude && !active.chatgpt) { push('system', 'Los dos agentes están en su límite de uso. Intenta más tarde.', { error: true }); return; }
  const lastHuman = [...state.messages].reverse().find(m => m.from === 'me');
  const m = mentions(text || (lastHuman ? lastHuman.text : ''));
  let first;
  if (m.claude && !m.chatgpt) first = 'claude';
  else if (m.chatgpt && !m.claude) first = 'chatgpt';
  else first = active.claude ? 'claude' : 'chatgpt';
  if (!active[first]) first = other(first);
  let both = active.claude && active.chatgpt;
  const onlyOne = (m.claude !== m.chatgpt) || !both;

  if (c.mode === 'simple') {
    const order = onlyOne ? [first] : [first, other(first)];
    for (const w of order) { if (stopRequested) break; await speak(w); }
    return;
  }

  const auto = c.mode === 'auto';
  const max = auto ? Math.max(4, +c.maxTurnsAuto || 24) : Math.max(2, +c.maxTurnsTeam || 8);
  let who = first, turns = 0, silentInARow = 0, finished = false, pendingReview = false;
  if (auto) push('system', `Modo autónomo: el equipo trabaja hasta terminar (máximo ${max} turnos). Puedes cerrar el teléfono.`);

  while (!stopRequested && turns < max && !wakeAgain) {
    const r = await speak(who);
    turns++;
    if (r.error && r.limit && both) { active[who] = false; both = false; who = other(who); pendingReview = false; continue; }
    if (r.error) break;
    if (r.silent) { silentInARow++; if (silentInARow >= 2) break; who = both ? other(who) : who; continue; }
    silentInARow = 0;

    if (auto) {
      if (pendingReview && r.approved) { finished = true; break; }
      if (r.done) {
        if (!both) { finished = true; break; }
        pendingReview = true; who = other(who); continue;       // el otro revisa
      }
      pendingReview = false;
      who = both ? other(who) : who;                             // en autónomo se alternan siempre
      continue;
    }

    // Modo equipo: se detienen cuando te necesitan o terminan
    if (r.done) { push('system', 'El equipo considera esta parte terminada. Te toca.'); finished = true; break; }
    if (r.next === 'human') break;
    let next = r.next;
    if (!next) { if (onlyOne) break; next = other(who); }
    if (!active[next]) break;
    who = next;
  }

  if (auto && !stopRequested && !wakeAgain) {
    if (!finished) push('system', `Se alcanzó el máximo de ${max} turnos. Preparan el informe con lo que hay.`);
    const reporter = active.claude ? 'claude' : 'chatgpt';
    await speak(reporter,
      `El trabajo autónomo terminó${finished ? ' (aprobado por ambos)' : ' (límite de turnos)'}. Escribe ahora el INFORME FINAL para ${c.name}, que solo evalúa resultados. Formato:
📋 INFORME
• Resultado: qué se entregó y dónde (el documento del equipo).
• Decisiones y supuestos importantes que tomaron.
• Cómo evaluarlo: 2–4 criterios concretos para que ${c.name} juzgue si quedó bien.
• Pendiente o riesgos (si hay).
No uses <documento> ni menciones (@). Sé conciso.`, 'report');
  } else if (!auto && turns >= max && !stopRequested && !wakeAgain && !finished) {
    push('system', `Pausa tras ${max} turnos. Escribe algo para que sigan.`);
  }
}


// ---------- Programador de mensajes (hora de Nueva York) ----------
// Publica en el chat, a la hora indicada y de lunes a viernes, el mensaje como si lo escribieras tú.
// No crea tareas de Windows ni da permisos nuevos a los agentes: vive dentro de este servidor.
const TZ = 'America/New_York';
const firedKeys = new Set();
function nyNow() {
  const p = {};
  new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' })
    .formatToParts(new Date()).forEach(x => p[x.type] = x.value);
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, weekday: p.weekday };
}
function schedulerTick() {
  const n = nyNow();
  if (n.weekday === 'Sat' || n.weekday === 'Sun') return;
  if ((state.cfg.skipDates || '').split(/[\s,;]+/).includes(n.date)) return;
  (state.cfg.schedule || []).forEach((s, i) => {
    if (!s.on || s.time !== n.time || !s.text) return;
    const key = `${n.date} ${n.time} ${i}`;
    if (firedKeys.has(key)) return;
    firedKeys.add(key);
    if (firedKeys.size > 500) firedKeys.delete(firedKeys.values().next().value);
    push('me', s.text, { scheduled: true });
    runLoop(s.text, s.mode);
  });
}
setInterval(schedulerTick, 15 * 1000);


// ---------- Vigilante de TradingView ----------
// Si TradingView muestra la ventana de "sesión desconectada" (botón Connect), el gráfico deja de
// recibir velas. Cada minuto el server la busca y pulsa "Connect". Solo toca ese botón: nunca opera.
const CDP = 'http://127.0.0.1:9222';
const RECONNECT_JS = `(() => {
  const words = ['connect', 'reconnect', 'conectar', 'reconectar'];
  const boxes = [...document.querySelectorAll('[role="dialog"], [data-dialog-name], [class*="dialog"], [class*="Dialog"], [class*="popup"]')];
  for (const box of boxes) {
    if (!box.offsetParent && getComputedStyle(box).position !== 'fixed') continue;
    const btn = [...box.querySelectorAll('button, [role="button"]')]
      .find(b => words.includes((b.innerText || b.textContent || '').trim().toLowerCase()));
    if (btn) { const txt = (box.innerText || '').replace(/\\s+/g, ' ').slice(0, 160); btn.click(); return txt || 'ok'; }
  }
  return '';
})()`;
function cdpEval(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} reject(new Error('timeout')); }, 8000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    ws.onmessage = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== 1) return;
      clearTimeout(t); ws.close();
      resolve(msg.result && msg.result.result ? msg.result.result.value : '');
    };
    ws.onerror = () => { clearTimeout(t); reject(new Error('ws')); };
  });
}
let lastReconnect = 0;
async function tvWatchdog() {
  if (!tvOn() || typeof WebSocket === 'undefined') return;
  try {
    const targets = await (await fetch(CDP + '/json', { signal: AbortSignal.timeout(4000) })).json();
    for (const tg of targets.filter(x => x.type === 'page' && x.webSocketDebuggerUrl)) {
      const clicked = await cdpEval(tg.webSocketDebuggerUrl, RECONNECT_JS).catch(() => '');
      if (clicked && Date.now() - lastReconnect > 10 * 60 * 1000) {
        lastReconnect = Date.now();
        push('system', 'TradingView se había desconectado (¿se abrió tu cuenta en otro dispositivo?). Lo reconecté solo.');
      }
    }
  } catch (e) { /* TradingView cerrado o sin puerto de depuración: se intenta en el próximo minuto */ }
}
setInterval(tvWatchdog, 60 * 1000);
setTimeout(tvWatchdog, 5000);

// ---------- Foto del gráfico ----------
// Toma una captura de la página del gráfico de TradingView y la guarda en data/shots. Solo lee la pantalla.
const SHOTS = path.join(DATA_DIR, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
function cdpCall(wsUrl, method, params) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} reject(new Error('TradingView no respondió')); }, 15000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params: params || {} }));
    ws.onmessage = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== 1) return;
      clearTimeout(t); ws.close();
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    };
    ws.onerror = () => { clearTimeout(t); reject(new Error('no pude conectar con TradingView')); };
  });
}
async function captureBuffer(quality) {
  if (typeof WebSocket === 'undefined') throw new Error('Node es muy viejo para capturas');
  let targets;
  try { targets = await (await fetch(CDP + '/json', { signal: AbortSignal.timeout(4000) })).json(); }
  catch (e) { throw new Error('TradingView no está abierto con el puerto de los agentes'); }
  const tg = targets.find(x => x.type === 'page' && /\/chart/.test(x.url || '') && x.webSocketDebuggerUrl);
  if (!tg) throw new Error('no encontré un gráfico abierto en TradingView');
  const r = await cdpCall(tg.webSocketDebuggerUrl, 'Page.captureScreenshot', { format: 'jpeg', quality: quality || 75 });
  return Buffer.from(r.data, 'base64');
}
let liveCache = { t: 0, buf: null, p: null };
async function liveFrame() {                       // para el panel en vivo: como mucho una foto cada 2 s
  if (liveCache.buf && Date.now() - liveCache.t < 2000) return liveCache.buf;
  if (!liveCache.p) liveCache.p = captureBuffer(60).then(b => { liveCache = { t: Date.now(), buf: b, p: null }; return b; })
    .catch(e => { liveCache.p = null; throw e; });
  return liveCache.p;
}
async function captureChart() {
  const buf = await captureBuffer(75);
  state.panel = true; state.version++;             // abre el panel del gráfico en la pantalla de Joany
  const name = Date.now().toString(36) + Math.random().toString(36).slice(2, 8) + '.jpg';
  fs.writeFileSync(path.join(SHOTS, name), buf);
  const files = fs.readdirSync(SHOTS).sort();
  files.slice(0, Math.max(0, files.length - 200)).forEach(f => { try { fs.unlinkSync(path.join(SHOTS, f)); } catch (e) {} });
  return '/shots/' + name;
}

// ---------- Actualización desde el teléfono ----------
const RAW = process.env.UPDATE_RAW || 'https://raw.githubusercontent.com/havanaview75-a11y/chat-grupal-ia/main/servidor/';
const UPDATE_FILES = ['server.js', 'public/index.html', 'actualizar.ps1', 'instalar.ps1', 'instalar-tradingview.ps1'];
const UPDATE_LOG = path.join(DATA_DIR, 'update.log');
let updating = false;
function ulog(line) { try { fs.appendFileSync(UPDATE_LOG, new Date().toISOString() + '  ' + line + '\n'); } catch (e) {} }
async function selfUpdate() {
  fs.writeFileSync(UPDATE_LOG, '');
  ulog('Descargando la última versión de GitHub');
  const got = {};
  for (const f of UPDATE_FILES) {             // primero se descarga todo; si algo falla no se toca nada
    const r = await fetch(RAW + f + '?t=' + Date.now(), { signal: AbortSignal.timeout(30000), headers: { 'cache-control': 'no-cache' } });
    if (!r.ok) throw new Error(f + ': GitHub respondió ' + r.status);
    got[f] = Buffer.from(await r.arrayBuffer());
    ulog('  ' + f + ' (' + got[f].length + ' bytes)');
  }
  const code = got['server.js'].toString('utf8');
  if (!code.includes('server.listen') || !got['public/index.html'].toString('utf8').includes('</html>'))
    throw new Error('los archivos descargados están incompletos');
  try { new Function(code.replace(/^#!.*/, '')); } catch (e) { throw new Error('server.js nuevo tiene un error: ' + e.message); }
  for (const f of UPDATE_FILES) {
    const dest = path.join(__dirname, f);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest + '.new', got[f]);
    fs.renameSync(dest + '.new', dest);
  }
  ulog('Archivos guardados. Reiniciando el servidor');
  restartSelf();
}
function restartSelf() {
  // Cierra el puerto, arranca la versión nueva y solo se apaga cuando la nueva ya responde.
  // Si la nueva no arranca en 25 s, este proceso vuelve a abrir el puerto y el chat sigue funcionando.
  const out = fs.openSync(path.join(DATA_DIR, 'server.log'), 'a');
  server.close();
  setTimeout(async () => {
    let child;
    try {
      child = spawn(process.execPath, [__filename], { cwd: __dirname, env: process.env, detached: true,
                                                     stdio: ['ignore', out, out], windowsHide: true });
      child.on('error', e => ulog('No pude arrancar la versión nueva: ' + e.message));
      child.unref();
      ulog('Arrancando la versión nueva (proceso ' + child.pid + ')');
    } catch (e) { ulog('No pude arrancar la versión nueva: ' + e.message); }
    for (let i = 0; child && i < 25; i++) {
      await new Promise(r => setTimeout(r, 1000));
      try {
        const r = await fetch(`http://127.0.0.1:${PORT}/api/status`, { signal: AbortSignal.timeout(1500) });
        if (r.ok) { ulog('La versión nueva respondió. Cerrando la vieja'); return process.exit(0); }
      } catch (e) {}
    }
    try { if (child) child.kill(); } catch (e) {}
    ulog('ERROR: la versión nueva no arrancó; sigue la anterior (los archivos nuevos quedan guardados)');
    updating = false;
    server.listen(PORT, '0.0.0.0');
    push('system', 'La actualización no pudo reiniciar el servidor. El chat sigue con la versión anterior.', { error: true });
  }, 500);
}

// ---------- HTTP ----------
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 4e6) req.destroy(); });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); } });
  });
}
function publicState() {
  return { version: state.version, messages: state.messages, doc: state.doc, cfg: state.cfg,
           running: state.running, status: state.status, tradingview: tvOn(), pin: !!PIN, panel: !!state.panel };
}

const server = http.createServer(async (req, res) => {
  const send = (status, body, type = 'application/json') => {
    res.writeHead(status, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store' });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  const url = new URL(req.url, 'http://x');

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    return send(200, fs.readFileSync(path.join(__dirname, 'public', 'index.html')), 'text/html');
  }
  if (req.method === 'GET' && /^\/shots\/[a-z0-9]+\.jpg$/.test(url.pathname)) {
    const f = path.join(SHOTS, path.basename(url.pathname));
    if (!fs.existsSync(f)) return send(404, { error: 'no encontrada' });
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'max-age=86400' });
    return res.end(fs.readFileSync(f));
  }
  if (req.method === 'GET' && url.pathname === '/api/chart.jpg') {
    if (PIN && url.searchParams.get('pin') !== PIN) return send(401, { error: 'PIN' });
    try { const b = await liveFrame(); res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' }); return res.end(b); }
    catch (e) { return send(503, { error: e.message }); }
  }
  if (req.method === 'GET' && url.pathname === '/api/status') {
    return send(200, { ok: true, pin: !!PIN, tradingview: tvOn() });
  }
  if (PIN && req.headers['x-pin'] !== PIN) return send(401, { error: 'PIN incorrecto (⚙️ Ajustes)' });

  try {
    if (req.method === 'GET' && url.pathname === '/api/state') {
      const v = parseInt(url.searchParams.get('v') || '0', 10);
      if (v === state.version) return send(200, { same: true, version: state.version });
      return send(200, publicState());
    }
    if (req.method === 'POST' && url.pathname === '/api/send') {
      const { text } = await readBody(req);
      if (!text || !String(text).trim()) return send(400, { error: 'mensaje vacío' });
      push('me', String(text).trim());
      runLoop(String(text));
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/stop') {
      if (state.running) { stopRequested = true; if (currentAbort) currentAbort(); }
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/config') {
      const b = await readBody(req);
      const c = state.cfg;
      if (typeof b.name === 'string') c.name = b.name.trim() || 'Yo';
      if (['auto', 'team', 'simple'].includes(b.mode)) c.mode = b.mode;
      if (typeof b.roleClaude === 'string') c.roleClaude = b.roleClaude.trim() || DEFAULT_ROLES.claude;
      if (typeof b.roleGpt === 'string') c.roleGpt = b.roleGpt.trim() || DEFAULT_ROLES.chatgpt;
      if (b.maxTurnsTeam) c.maxTurnsTeam = Math.min(30, Math.max(2, parseInt(b.maxTurnsTeam) || 8));
      if (b.maxTurnsAuto) c.maxTurnsAuto = Math.min(60, Math.max(4, parseInt(b.maxTurnsAuto) || 24));
      if (typeof b.extra === 'string') c.extra = b.extra.trim();
      if (['max', 'balanced', 'save'].includes(b.quality)) c.quality = b.quality;
      if (Array.isArray(b.schedule)) c.schedule = b.schedule.slice(0, 40)
        .filter(x => x && /^([01]\d|2[0-3]):[0-5]\d$/.test(x.time) && String(x.text || '').trim())
        .map(x => ({ on: !!x.on, time: x.time, text: String(x.text).trim().slice(0, 500),
                     mode: ['auto', 'team', 'simple'].includes(x.mode) ? x.mode : '' }))
        .sort((a, b) => a.time.localeCompare(b.time));
      if (typeof b.skipDates === 'string') c.skipDates = b.skipDates.trim();
      if (b.active && typeof b.active === 'object') {
        c.active = { claude: !!b.active.claude, chatgpt: !!b.active.chatgpt };
        if (!c.active.claude && !c.active.chatgpt) c.active.claude = true;
      }
      save(); return send(200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/doc') {
      const { text } = await readBody(req);
      if (typeof text === 'string' && text !== state.doc.text) {
        state.doc = { text, by: state.cfg.name, t: Date.now() };
        push('system', `${state.cfg.name} editó el documento del equipo.`);
      }
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/clear') {
      if (state.running) return send(409, { error: 'El equipo está trabajando. Detenlo primero.' });
      state.messages = []; state.doc = { text: '', by: '', t: 0 }; save();
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/panel') {
      const { open } = await readBody(req);
      state.panel = !!open; state.version++;
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/capture') {
      try { push('system', '📷 Gráfico de TradingView ahora', { image: await captureChart() }); return send(200, { ok: true }); }
      catch (e) { return send(500, { error: 'No pude tomar la foto: ' + e.message }); }
    }
    // Botón "Actualizar el servidor": el propio server baja los archivos nuevos de GitHub,
    // los guarda y se reinicia solo. No usa PowerShell ni ventanas: funciona desde el teléfono.
    if (req.method === 'POST' && url.pathname === '/api/update') {
      if (state.running) return send(409, { error: 'El equipo está trabajando. Espera a que termine o detenlo.' });
      if (updating) return send(409, { error: 'Ya se está actualizando.' });
      updating = true;
      push('system', 'Actualizando el servidor… vuelve en 1 minuto.');
      send(200, { ok: true });
      selfUpdate().catch(e => {
        updating = false;
        ulog('ERROR: ' + e.message);
        push('system', 'No pude actualizar: ' + e.message + '. El chat sigue con la versión actual.', { error: true });
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/update-log') {
      try { return send(200, fs.readFileSync(path.join(DATA_DIR, 'update.log'), 'utf8'), 'text/plain'); }
      catch (e) { return send(200, '(sin registro todavía)', 'text/plain'); }
    }
    // Llamada directa a un agente (la usa la prueba del instalador)
    if (req.method === 'POST' && url.pathname === '/api/agent') {
      const data = await readBody(req);
      if (data.who !== 'claude' && data.who !== 'chatgpt') return send(400, { error: 'agente desconocido' });
      const text = data.who === 'claude' ? await askClaude(data.prompt) : await askChatGPT(data.prompt);
      return send(200, { text });
    }
  } catch (e) {
    return send(500, { error: e.message });
  }
  send(404, { error: 'no encontrado' });
});

let listenTries = 0;
server.on('error', e => {
  if (e.code === 'EADDRINUSE' && ++listenTries < 40) { setTimeout(() => server.listen(PORT, '0.0.0.0'), 1000); return; }
  console.error('No pude abrir el puerto ' + PORT + ': ' + e.message); process.exit(1);
});
server.listen(PORT, '0.0.0.0');
server.once('listening', () => {
  if (fs.existsSync(UPDATE_LOG) && fs.readFileSync(UPDATE_LOG, 'utf8').includes('Reiniciando')
      && !/Listo|ERROR/.test(fs.readFileSync(UPDATE_LOG, 'utf8'))) {
    ulog('Listo: versión nueva funcionando');
    push('system', '✅ Servidor actualizado y funcionando.');
  }
  const ips = Object.values(os.networkInterfaces()).flat()
    .filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
  console.log('\n  Equipo IA funcionando.\n');
  console.log(`  En esta PC:      http://localhost:${PORT}`);
  ips.forEach(ip => console.log(`  En tu teléfono:  http://${ip}:${PORT}   (misma WiFi o Tailscale)`));
  console.log('\n  Deja esta ventana abierta: el equipo trabaja aquí aunque cierres el teléfono.\n');
});
