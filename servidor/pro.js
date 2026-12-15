// pro.js — Herramientas de trading del equipo (las carga server.js).
// 1) Calendario de noticias de EE. UU. en cada resumen del servidor.
// 2) Marcador: anota las entradas que proponen Claude y ChatGPT y las puntúa con las velas guardadas.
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
};
