// pro.js — Herramientas de trading del equipo (las carga server.js).
// 1) Calendario de noticias de EE. UU. en cada resumen del servidor.
// 2) Marcador: anota las entradas que proponen Claude y ChatGPT y las puntúa con las velas guardadas.
// 3) Vigilante: cada minuto busca eventos en el gráfico y un modelo local (Ollama) decide si llama al equipo.
//    (El backtest de reglas quedó guardado en el historial de GitHub por si se quiere volver a usar.)
// Solo lee datos: nunca opera.
module.exports = function (ctx) {
  const { fs, path, DATA_DIR, dayRows, addDays, etOf, push, summaryHooks, route } = ctx;

  // ---------- 1. Calendario de noticias ----------
  const CAL_URL = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
  let cal = { t: 0, items: null, err: '' };
  async function loadCal() {
    if (cal.items && Date.now() - cal.t < 60 * 60 * 1000) return cal.items;
    try {
      const r = await fetch(CAL_URL, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error('respuesta ' + r.status);
      const d = await r.json();
      cal = { t: Date.now(), err: '', items: d.filter(x => x.country === 'USD' && (x.impact === 'High' || x.impact === 'Medium'))
        .map(x => { const e = etOf(Date.parse(x.date) / 1000); return { date: e.date, time: e.time, title: x.title, impact: x.impact === 'High' ? 'alto' : 'medio' }; }) };
    } catch (e) { cal.err = e.message; }
    return cal.items || [];
  }
  const toMin = t => +t.slice(0, 2) * 60 + +t.slice(3);
  async function newsLines(n) {
    const items = (await loadCal()).filter(x => x.date === n.date);
    if (!cal.items) return ['📅 Noticias: no pude leer el calendario (' + cal.err + ').'];
    const high = items.filter(x => x.impact === 'alto');
    const out = [items.length ? '📅 Noticias de EE. UU. hoy: ' + items.map(x => `${x.time} ${x.title} (${x.impact})`).join(' · ')
                              : '📅 Noticias de EE. UU. hoy: ninguna de impacto alto o medio.'];
    const now = toMin(n.time);
    const near = high.filter(x => toMin(x.time) - now <= 20 && now - toMin(x.time) <= 5);
    if (near.length) out.push(`⚠️ Noticia de alto impacto a las ${near.map(x => x.time).join(', ')}: no abrir operaciones de 5 min antes a 5 min después.`);
    return out;
  }
  summaryHooks.push(newsLines);
  route('GET', '/api/noticias', async (req, send) => send(200, { items: await loadCal(), error: cal.err }));

  // ---------- 2. Marcador de entradas de las IA ----------
  // Cuando Claude o ChatGPT escriben en el chat
  //   [entrada] largo 26450 stop 26430 objetivo 26490
  // el servidor la anota y la puntúa sola con las velas de 1 minuto guardadas (nunca opera).
  // Reglas: entra cuando una vela posterior toca el precio de entrada; se cancela si antes toca el stop o el
  // objetivo, o si no entra hasta las 15:59. Ya dentro: si una vela toca stop y objetivo, cuenta el stop; la
  // vela de entrada solo puede cerrar por stop. Si sigue abierta, se cierra a las 15:59. Costos 1,25 pts; $2 por punto.
  const { getState } = ctx;
  const SC_FILE = path.join(DATA_DIR, 'entradas.json');
  const COST = 1.25, USD = 2;
  let sc = { since: Date.now(), list: [] };
  try { sc = Object.assign(sc, JSON.parse(fs.readFileSync(SC_FILE, 'utf8'))); } catch (e) {}
  const scSave = () => { try { fs.writeFileSync(SC_FILE + '.tmp', JSON.stringify(sc, null, 1)); fs.renameSync(SC_FILE + '.tmp', SC_FILE); } catch (e) {} };
  const WHO = { claude: 'Claude', chatgpt: 'ChatGPT' };
  const num = x => { x = x.replace(/\s/g, ''); if (/,\d{1,2}$/.test(x)) x = x.replace(/\./g, '').replace(',', '.'); else x = x.replace(/,/g, ''); return +x; };
  const fp = x => (Math.round(x * 100) / 100).toString();
  const ENTRY_RE = /\[entrada\]\s*\**\s*(largo|corto|long|short)\b[^\d\n]{0,20}([\d.,]+)[^\n]*?\bstop\b[^\d\n]{0,10}([\d.,]+)[^\n]*?\b(?:objetivo|obj|target|tp)\b[^\d\n]{0,10}([\d.,]+)/ig;

  function sessionEnd(t) {                 // 15:59 ET del día de la propuesta (o del siguiente si fue después del cierre)
    const e = etOf(t / 1000); let d = e.date;
    if (e.time > '15:59') d = addDays(d, 1);
    return d;
  }
  function scan() {
    const st = getState();
    let changed = false;
    for (const m of st.messages) {
      if (m.t <= sc.since || !WHO[m.from] || typeof m.text !== 'string') continue;
      if (/\[cancelar entrada\]/i.test(m.text)) {
        sc.list.filter(x => x.who === m.from && x.status === 'pendiente').forEach(x => { x.status = 'cancelada'; x.note = 'cancelada por ' + WHO[m.from]; });
        push('system', `📌 ${WHO[m.from]} canceló sus entradas pendientes.`); changed = true;
      }
      ENTRY_RE.lastIndex = 0; let g;
      while ((g = ENTRY_RE.exec(m.text))) {
        const side = /largo|long/i.test(g[1]) ? 'largo' : 'corto';
        const e = { id: m.id + '-' + g.index, who: m.from, t: m.t, side, entry: num(g[2]), stop: num(g[3]), target: num(g[4]), status: 'pendiente', day: sessionEnd(m.t) };
        const ok = side === 'largo' ? e.stop < e.entry && e.entry < e.target : e.target < e.entry && e.entry < e.stop;
        if (!ok || [e.entry, e.stop, e.target].some(x => !isFinite(x) || x < 1000)) {
          push('system', `📌 No pude anotar la entrada de ${WHO[m.from]}: los precios no cuadran (${g[0].slice(0, 90)}).`); continue;
        }
        if (sc.list.some(x => x.who === e.who && x.status === 'pendiente' && x.side === e.side && x.entry === e.entry && x.stop === e.stop && x.target === e.target)) continue;
        sc.list.push(e); changed = true;
        const r = Math.abs(e.entry - e.stop);
        push('system', `📌 Anotada entrada de ${WHO[m.from]}: ${side} ${fp(e.entry)} · stop ${fp(e.stop)} · objetivo ${fp(e.target)} (riesgo ${fp(r)} pts = $${fp(r * USD)}; beneficio/riesgo ${fp(Math.abs(e.target - e.entry) / r)}).`);
      }
    }
    sc.since = Math.max(sc.since, ...st.messages.map(m => m.t));
    if (changed) scSave();
  }
  function evaluate() {
    let changed = false;
    for (const e of sc.list.filter(x => x.status === 'pendiente' || x.status === 'abierta')) {
      const startTs = Math.floor(e.t / 60000) * 60 + 60;          // primera vela que empieza después de la propuesta
      const rows = [];
      for (let d = etOf(startTs).date; d <= e.day; d = addDays(d, 1)) rows.push(...dayRows(d));
      const bars = rows.filter(r => r.ts >= startTs && (etOf(r.ts).date < e.day || etOf(r.ts).time <= '15:59'));
      const L = e.side === 'largo';
      let st = e.status, entryTs = e.entryTs, exit = null, why = '';
      for (const b of bars) {
        if (st === 'pendiente') {
          const hitEntry = b.l <= e.entry && e.entry <= b.h;
          const hitStop = L ? b.l <= e.stop : b.h >= e.stop;
          const hitTgt = L ? b.h >= e.target : b.l <= e.target;
          if (!hitEntry && (hitStop || hitTgt)) { st = 'cancelada'; why = hitTgt ? 'el precio llegó al objetivo sin entrar' : 'el precio llegó al stop sin entrar'; break; }
          if (hitEntry) { st = 'abierta'; entryTs = b.ts; if (L ? b.l <= e.stop : b.h >= e.stop) { exit = e.stop; why = 'stop en la vela de entrada'; break; } continue; }
        } else if (b.ts > entryTs) {
          const hitStop = L ? b.l <= e.stop : b.h >= e.stop;
          const hitTgt = L ? b.h >= e.target : b.l <= e.target;
          if (hitStop) { exit = e.stop; why = hitTgt ? 'stop (stop y objetivo en la misma vela)' : 'stop'; break; }
          if (hitTgt) { exit = e.target; why = 'objetivo'; break; }
        }
      }
      const last = bars[bars.length - 1];
      const dayDone = last && etOf(last.ts).date === e.day && etOf(last.ts).time === '15:59';
      if (st === 'pendiente' && dayDone) { st = 'cancelada'; why = 'no entró antes de las 15:59'; }
      if (st === 'abierta' && exit == null && dayDone) { exit = last.c; why = 'cierre a las 15:59'; }
      if (exit != null) {
        const pts = (L ? exit - e.entry : e.entry - exit) - COST;
        Object.assign(e, { status: 'cerrada', entryTs, exit, why, pts, R: pts / Math.abs(e.entry - e.stop), usd: pts * USD });
        push('system', `${pts > 0 ? '✅' : '❌'} Entrada de ${WHO[e.who]} (${e.side} ${fp(e.entry)}): ${why} en ${fp(exit)} → ${pts > 0 ? '+' : ''}${fp(e.R)} R · ${pts > 0 ? '+' : ''}$${fp(e.usd)} con costos.`);
        changed = true;
      } else if (st !== e.status || entryTs !== e.entryTs) {
        if (st === 'cancelada') { e.note = why; push('system', `➖ Entrada de ${WHO[e.who]} (${e.side} ${fp(e.entry)}) cancelada: ${why}.`); }
        e.status = st; e.entryTs = entryTs; changed = true;
      }
    }
    if (changed) scSave();
  }
  function board() {
    const out = [];
    for (const w of ['claude', 'chatgpt']) {
      const c = sc.list.filter(x => x.who === w && x.status === 'cerrada');
      const won = c.filter(x => x.pts > 0).length;
      const R = c.reduce((a, x) => a + x.R, 0), usd = c.reduce((a, x) => a + x.usd, 0);
      const canc = sc.list.filter(x => x.who === w && x.status === 'cancelada').length;
      out.push(`${WHO[w]}: ${c.length} cerradas · ${c.length ? Math.round(won / c.length * 100) : 0}% ganadas · ${R >= 0 ? '+' : ''}${fp(R)} R · ${usd >= 0 ? '+' : ''}$${fp(usd)} · ${canc} sin entrar`);
    }
    return out;
  }
  function tick() { try { scan(); evaluate(); } catch (e) { console.error('marcador:', e.message); } }
  setInterval(tick, 30 * 1000); setTimeout(tick, 3000);
  summaryHooks.push(async () => {
    tick();
    const open = sc.list.filter(x => x.status === 'pendiente' || x.status === 'abierta')
      .map(x => `${WHO[x.who]} ${x.side} ${fp(x.entry)} stop ${fp(x.stop)} obj ${fp(x.target)} (${x.status === 'abierta' ? 'dentro' : 'esperando entrada'})`);
    return ['🏁 Marcador de entradas (puntuado por el servidor, con costos): ' + board().join(' | '),
      open.length ? 'Entradas vivas: ' + open.join(' · ') : 'Entradas vivas: ninguna.',
      'Para proponer una entrada escriban en una línea: [entrada] largo 26450 stop 26430 objetivo 26490 (o corto). Para retirar las suyas pendientes: [cancelar entrada]. Solo propongan cuando de verdad entrarían.'];
  });
  route('GET', '/api/marcador', async (req, send) => { tick(); return send(200, { board: board(), list: sc.list }); });

  // ---------- 3. Vigilante con modelo local ----------
  // Cada minuto de 09:31 a 15:30 (lunes a viernes) guarda las velas y busca eventos concretos: el precio toca
  // un nivel (PDH/PDL, ONH/ONL, ORH/ORL), cruza el VWAP o hay una vela de volumen muy alto. Si hay evento, un
  // modelo local de Ollama decide si vale la pena llamar al equipo. Si dice que sí, el servidor manda los datos y
  // Claude y ChatGPT hacen una revisión extra. Límites para no gastar los planes: como máximo VG.maxDay alertas
  // al día, al menos VG.gapMin minutos entre alertas, nada cerca de las revisiones fijas ni de noticias de alto impacto.
  const { collectMNQ, mnqSummary, runLoop, tvOn, readBody } = ctx;
  const VG = { maxDay: 4, gapMin: 15, levelCooldownMin: 30, nearReviewMin: 8, from: '09:31', to: '15:30',
               ollama: 'http://127.0.0.1:11434', prefer: ['gemma4:12b', 'gemma', 'qwen3', 'gpt-oss'] };
  const VG_FILE = path.join(DATA_DIR, 'vigilante.json');
  let vg = { log: [] };
  try { vg = Object.assign(vg, JSON.parse(fs.readFileSync(VG_FILE, 'utf8'))); } catch (e) {}
  const vgSave = () => { try { vg.log = vg.log.slice(-400); fs.writeFileSync(VG_FILE, JSON.stringify(vg, null, 1)); } catch (e) {} };
  let vgModel = null, vgBusy = false, vgOllamaWarned = '';
  const BASE = ['09:30', '10:15', '11:00'];

  async function pickModel() {
    if (vgModel) return vgModel;
    const r = await fetch(VG.ollama + '/api/tags', { signal: AbortSignal.timeout(5000) });
    const names = ((await r.json()).models || []).map(m => m.name);
    if (!names.length) throw new Error('Ollama no tiene modelos instalados');
    for (const p of VG.prefer) { const n = names.find(x => x.startsWith(p)); if (n) return (vgModel = n); }
    return (vgModel = names[0]);
  }
  async function askLocal(prompt) {
    const model = await pickModel();
    const r = await fetch(VG.ollama + '/api/generate', { method: 'POST', signal: AbortSignal.timeout(120000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, prompt, stream: false, format: 'json', think: false, keep_alive: '30m', options: { temperature: 0.2, num_ctx: 8192 } }) });
    if (!r.ok) throw new Error('Ollama respondió ' + r.status);
    const txt = (await r.json()).response || '';
    let j; try { j = JSON.parse(txt); } catch (e) { const m = txt.match(/\{[\s\S]*\}/); j = m ? JSON.parse(m[0]) : {}; }
    return { model, llamar: j.llamar === true || /^s[ií]|true/i.test(String(j.llamar)), motivo: String(j.motivo || '').slice(0, 300) };
  }

  const toM = t => +t.slice(0, 2) * 60 + +t.slice(3);
  function levelsFor(date) {
    const L = [];
    for (let i = 1; i <= 7; i++) {
      const d = addDays(date, -i), rows = dayRows(d).filter(r => r.time >= '09:30' && r.time <= '15:59');
      if (rows.length > 200) { L.push({ n: 'PDH', p: Math.max(...rows.map(r => r.h)) }, { n: 'PDL', p: Math.min(...rows.map(r => r.l)) }); break; }
    }
    const on = dayRows(addDays(date, -1)).filter(r => r.time >= '18:00').concat(dayRows(date).filter(r => r.time <= '09:29'));
    if (on.length > 300) L.push({ n: 'ONH', p: Math.max(...on.map(r => r.h)) }, { n: 'ONL', p: Math.min(...on.map(r => r.l)) });
    const or = dayRows(date).filter(r => r.time >= '09:30' && r.time <= '09:44');
    if (or.length >= 14) L.push({ n: 'ORH', p: Math.max(...or.map(r => r.h)), from: '09:45' }, { n: 'ORL', p: Math.min(...or.map(r => r.l)), from: '09:45' });
    return L;
  }
  function findEvents(date, rows) {
    const ev = [];
    if (rows.length < 3) return ev;
    const b = rows[rows.length - 1], p = rows[rows.length - 2];
    for (const L of levelsFor(date)) {
      if (L.from && b.time < L.from) continue;
      const touch = b.l <= L.p && L.p <= b.h, before = p.l <= L.p && L.p <= p.h;
      const cross = (p.c - L.p) * (b.c - L.p) < 0;
      if ((touch && !before) || cross) ev.push({ key: L.n, text: `${cross ? 'cruzó' : 'tocó'} ${L.n} ${fp(L.p)} (cierre ${fp(b.c)})` });
    }
    if (b.vwap != null && p.vwap != null && (p.c - p.vwap) * (b.c - b.vwap) < 0)
      ev.push({ key: 'VWAP', text: `cruzó el VWAP ${fp(b.vwap)} hacia ${b.c > b.vwap ? 'arriba' : 'abajo'}` });
    const prev = rows.slice(-31, -1).filter(r => r.time >= '09:30');
    if (prev.length >= 10) {
      const avg = prev.reduce((a, r) => a + r.v, 0) / prev.length;
      const rng = prev.reduce((a, r) => a + (r.h - r.l), 0) / prev.length;
      if (b.v > 2.5 * avg && (b.h - b.l) > 1.5 * rng) ev.push({ key: 'VOL', text: `vela de volumen ${Math.round(b.v / avg * 10) / 10}× el promedio, ${b.c > b.o ? 'alcista' : 'bajista'}` });
    }
    return ev;
  }
  function contextText(date, rows, ev) {
    const b = rows[rows.length - 1], rth = rows.filter(r => r.time >= '09:30');
    const five = [];
    for (const r of rth.slice(-60)) {
      const k = r.time.slice(0, 3) + String(Math.floor(+r.time.slice(3) / 5) * 5).padStart(2, '0');
      const g = five[five.length - 1];
      if (g && g.t === k) { g.h = Math.max(g.h, r.h); g.l = Math.min(g.l, r.l); g.c = r.c; g.v += r.v; }
      else five.push({ t: k, o: r.o, h: r.h, l: r.l, c: r.c, v: r.v });
    }
    const open = sc.list.filter(x => x.status === 'pendiente' || x.status === 'abierta').map(x => `${WHO[x.who]} ${x.side} ${fp(x.entry)}`);
    return `Eres el vigilante de un equipo que analiza MNQ (micro Nasdaq, gráfico de 1 minuto). Tu único trabajo es decidir si este momento merece que el equipo (dos IA más potentes) haga una revisión extra AHORA para buscar una entrada. Llamarlos cuesta: solo hazlo cuando el evento pueda dar una operación clara (reacción en un nivel importante, ruptura con volumen, rechazo fuerte). No llames por ruido, por un toque sin fuerza o si el precio está en medio de un rango sin dirección.
Hora ET: ${b.time}. Precio ${fp(b.c)} · EMA 200 ${b.ema == null ? '—' : fp(b.ema)} · VWAP ${b.vwap == null ? '—' : fp(b.vwap)}.
Niveles: ${levelsFor(date).map(L => L.n + ' ' + fp(L.p)).join(' · ') || 'sin datos'}.
Eventos detectados en la última vela: ${ev.map(e => e.text).join('; ')}.
Entradas abiertas o pendientes del equipo: ${open.join(' · ') || 'ninguna'}.
Últimas velas de 5 min (hora apertura máximo mínimo cierre volumen):
${five.slice(-12).map(r => `${r.t} ${fp(r.o)} ${fp(r.h)} ${fp(r.l)} ${fp(r.c)} ${r.v}`).join('\n')}
Responde SOLO con JSON: {"llamar": true o false, "motivo": "una frase corta en español"}`;
  }

  const today = n => vg.log.filter(x => x.date === n.date);
  async function vigilar(n, opts) {
    opts = opts || {};
    const st = getState();
    const rows = [...dayRows(addDays(n.date, -1)).filter(r => r.time >= '18:00'), ...dayRows(n.date)];
    const ev = opts.forceEvent ? [{ key: 'PRUEBA', text: 'prueba manual del vigilante' }] : findEvents(n.date, rows);
    if (!ev.length) return { ev: [] };
    const last = rows[rows.length - 1];
    const T = today(n), alerts = T.filter(x => x.called);
    const fresh = ev.filter(e => !T.some(x => x.keys && x.keys.includes(e.key) && toM(n.time) - toM(x.time) < VG.levelCooldownMin));
    let skip = '';
    if (!fresh.length) skip = 'mismo nivel hace poco';
    else if (alerts.length >= VG.maxDay) skip = 'límite diario de alertas';
    else if (alerts.length && toM(n.time) - toM(alerts[alerts.length - 1].time) < VG.gapMin) skip = 'alerta reciente';
    else if (BASE.concat((st.cfg.schedule || []).filter(s => s.on && /revisi/i.test(s.text)).map(s => s.time))
      .some(t => Math.abs(toM(t) - toM(n.time)) < VG.nearReviewMin)) skip = 'revisión fija cerca';
    else if (st.running) skip = 'el equipo ya está trabajando';
    else {
      const items = await loadCal().catch(() => []);
      if (items.some(x => x.date === n.date && x.impact === 'alto' && Math.abs(toM(x.time) - toM(n.time)) <= 5)) skip = 'noticia de alto impacto';
    }
    const rec = { ts: Date.now(), date: n.date, time: n.time, price: last && last.c, events: fresh.map(e => e.text), keys: fresh.map(e => e.key) };
    if (skip && !opts.dry) { rec.skip = skip; vg.log.push(rec); vgSave(); return rec; }
    let d;
    try { d = await askLocal(contextText(n.date, rows, fresh.length ? fresh : ev)); }
    catch (e) {
      rec.error = e.message; vg.log.push(rec); vgSave();
      if (vgOllamaWarned !== n.date && !opts.dry) { vgOllamaWarned = n.date; push('system', '🔔 El vigilante no pudo usar el modelo local (Ollama): ' + e.message + '. Las revisiones fijas siguen igual.', { error: true }); }
      return rec;
    }
    Object.assign(rec, { model: d.model, llamar: d.llamar, motivo: d.motivo });
    if (opts.dry) return rec;
    rec.called = d.llamar;
    vg.log.push(rec); vgSave();
    if (d.llamar) {
      try { push('system', await mnqSummary('alerta del vigilante'), { kind: 'datos' }); } catch (e) {}
      const text = `🔔 Alerta del vigilante (${d.model}, ${n.time}): ${rec.events.join('; ')}. ${d.motivo} — Revisión extra: miren el gráfico ahora y digan si hay entrada.`;
      push('me', text, { scheduled: true });
      runLoop(text, 'simple');
    }
    return rec;
  }
  function vgBoard() {
    const called = vg.log.filter(x => x.called);
    let withEntry = 0, R = 0, usd = 0, closed = 0;
    for (const a of called) {
      const t0 = a.ts || 0;
      const es = sc.list.filter(e => e.t >= t0 && e.t <= t0 + 15 * 60000);
      if (es.length) withEntry++;
      for (const e of es.filter(e => e.status === 'cerrada')) { closed++; R += e.R; usd += e.usd; }
    }
    return `🔔 Vigilante: ${called.length} alertas (${today({ date: etOf(Date.now() / 1000).date }).filter(x => x.called).length} hoy, máx. ${VG.maxDay}) · ${withEntry} terminaron en entrada · ${closed} cerradas: ${R >= 0 ? '+' : ''}${fp(R)} R · ${usd >= 0 ? '+' : ''}$${fp(usd)}`;
  }
  summaryHooks.push(async () => [vgBoard()]);

  let vgLast = '';
  setInterval(async () => {
    const n = ctx.nyNow();
    if (['Sat', 'Sun'].includes(n.weekday) || n.time < VG.from || n.time > VG.to || n.time === vgLast || vgBusy) return;
    if ((getState().cfg.skipDates || '').split(/[\s,;]+/).includes(n.date) || !tvOn()) return;
    vgLast = n.time; vgBusy = true;
    try { await collectMNQ(); await vigilar(n); } catch (e) { console.error('vigilante:', e.message); }
    finally { vgBusy = false; }
  }, 15 * 1000);

  route('GET', '/api/vigilante', async (req, send) => send(200, { board: vgBoard(), model: vgModel, log: vg.log.slice(-30) }));
  route('POST', '/api/vigilante/prueba', async (req, send) => {   // prueba sin llamar al equipo
    try { return send(200, await vigilar(ctx.nyNow(), { dry: true, forceEvent: true })); }
    catch (e) { return send(500, { error: e.message }); }
  });
};
