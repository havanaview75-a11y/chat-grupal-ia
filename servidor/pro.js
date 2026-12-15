// pro.js — Herramientas de trading del equipo (las carga server.js).
// 1) Calendario de noticias de EE. UU. en cada resumen del servidor.
// 2) Backtest: reglas del documento del equipo + estrategias publicadas (ruptura del rango de apertura
//    de Zarattini y Aziz, momentum intradía de Gao, Han, Li y Zhou), con reglas de riesgo diario.
// Solo lee datos: nunca opera.
module.exports = function (ctx) {
  const { fs, path, DATA_DIR, MNQ_DIR, dayRows, addDays, etOf, push, readBody, summaryHooks, route } = ctx;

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

  // ---------- 2. Backtest ----------
  const BT_DIR = path.join(DATA_DIR, 'backtest');
  fs.mkdirSync(BT_DIR, { recursive: true });
  const BT_COST = 1.25, TICK = 0.25, PT_USD = 2;
  const RISK = { maxTrades: 3, maxLosses: 2 };     // reglas de riesgo diario (propuesta, ver documento)
const BT_NOTES = [
    'Retest (continuación): la vela anterior cerró del lado correcto del nivel y la vela de confirmación lo toca y cierra del mismo lado; además cierra por encima (largo) o por debajo (corto) de la EMA 200 y del VWAP.',
    'Stop de la continuación: un tick más allá del extremo de la vela de confirmación.',
    'Rechazo: la vela supera el nivel y cierra del otro lado en esa vela o en la siguiente; contra la tendencia (cierre por encima de EMA y VWAP en un corto, por debajo en un largo) exige que la vela siguiente cierre más allá del extremo de la vela de rechazo.',
    'Gatillo: un tick más allá de la vela de confirmación, desde la vela siguiente y hasta las 11:30; se anula si el precio toca el stop antes.',
    'Una sola operación abierta a la vez por regla; si dos setups se activan a la vez, cuenta el primero detectado.',
    'Si en la misma vela se tocan stop y objetivo, cuenta el stop (criterio conservador). Sin salida a las 15:59, se cierra al cierre de esa vela.',
    'Cada nivel se evalúa por separado aunque dos niveles estén cerca.',
    'Costos de 1,25 pts por operación ($2 por punto); EMA 200 y VWAP de sesión (desde las 18:00 ET) calculados con las velas guardadas.'
  ];
  
  function btLoadAll() {
    const files = fs.readdirSync(MNQ_DIR).filter(f => /^mnq_\d{4}-\d{2}-\d{2}\.csv$/.test(f)).sort();
    const bars = [];
    for (const f of files) { const date = f.slice(4, 14); for (const r of dayRows(date)) bars.push(Object.assign({ date }, r)); }
    bars.sort((a, b) => a.ts - b.ts);
    // EMA 200 de cierre y VWAP de sesión (la sesión de CME empieza a las 18:00 ET).
    const a = 2 / 201; let e = null, pv = 0, vv = 0, ses = '';
    for (const b of bars) {
      e = e == null ? b.c : a * b.c + (1 - a) * e; b.ema = e;
      const s = b.time >= '18:00' ? b.date : addDays(b.date, -1);
      if (s !== ses) { ses = s; pv = 0; vv = 0; }
      pv += (b.h + b.l + b.c) / 3 * b.v; vv += b.v; b.vwap = vv ? pv / vv : b.c; b.ses = s;
    }
    return bars;
  }
  
  function btRun() {
    const bars = btLoadAll();
    const byDate = {};
    bars.forEach((b, i) => { b.i = i; (byDate[b.date] = byDate[b.date] || []).push(b); });
    const rth = (d, from, to) => (byDate[d] || []).filter(b => b.time >= from && b.time <= to);
    const days = Object.keys(byDate).sort().filter(d => rth(d, '09:30', '15:59').length > 0);
    const rules = ['vigente', 'v2', 'v3'];
    const trades = { vigente: [], v2: [], v3: [] }, skipped = [], sessions = [];
    let candidates = 0;
  
    for (const D of days) {
      const prevD = days.filter(d => d < D).pop();
      const pd = prevD ? rth(prevD, '09:30', '15:59') : [];
      const on = bars.filter(b => (b.date === addDays(D, -1) && b.time >= '18:00') || (b.date === D && b.time <= '09:29'));
      const orr = rth(D, '09:30', '09:44');
      const win = rth(D, '09:30', '11:30');
      if (!pd.length || pd.length < 300 || orr.length < 15 || win.length < 110) {
        skipped.push(`${D} (${!pd.length ? 'sin sesión anterior' : pd.length < 300 ? 'sesión anterior incompleta: ' + pd.length + ' velas' : 'faltan velas de la mañana'})`);
        continue;
      }
      const onPartial = on.length < 900;
      const hi = rs => Math.max(...rs.map(b => b.h)), lo = rs => Math.min(...rs.map(b => b.l));
      const levels = [
        { n: 'PDH', p: hi(pd), side: 'high', from: '09:30' }, { n: 'PDL', p: lo(pd), side: 'low', from: '09:30' },
        { n: 'ORH', p: hi(orr), side: 'high', from: '09:45' }, { n: 'ORL', p: lo(orr), side: 'low', from: '09:45' }
      ];
      if (on.length) levels.push({ n: 'ONH', p: hi(on), side: 'high', from: '09:30' }, { n: 'ONL', p: lo(on), side: 'low', from: '09:30' });
      sessions.push({ D, onPartial });
      const live = t => levels.filter(L => t >= L.from);
      const day = rth(D, '09:30', '15:59');
      const first = day[0].i, lastI = day[day.length - 1].i;
  
      // 1) Setups confirmados en la ventana.
      const setups = [];
      for (let i = first + 1; i <= lastI && bars[i].time <= '11:29'; i++) {
        const b = bars[i], p = bars[i - 1];
        for (const L of live(b.time)) {
          if (p.c > L.p && b.l <= L.p && b.c > L.p && b.c > b.ema && b.c > b.vwap)
            setups.push({ dir: 1, type: 'continuación', L, conf: i, stop: b.l - TICK });
          if (p.c < L.p && b.h >= L.p && b.c < L.p && b.c < b.ema && b.c < b.vwap)
            setups.push({ dir: -1, type: 'continuación', L, conf: i, stop: b.h + TICK });
          const dir = L.side === 'high' ? -1 : 1;
          const pierce = x => dir < 0 ? x.h > L.p : x.l < L.p, back = x => dir < 0 ? x.c < L.p : x.c > L.p;
          let rej = null, ext = null;
          if (pierce(b) && back(b) && !(pierce(p) && !back(p))) { rej = i; ext = dir < 0 ? b.h : b.l; }
          else if (pierce(p) && !back(p) && back(b)) { rej = i; ext = dir < 0 ? Math.max(p.h, b.h) : Math.min(p.l, b.l); }
          if (rej == null) continue;
          const counter = dir < 0 ? (b.c > b.ema && b.c > b.vwap) : (b.c < b.ema && b.c < b.vwap);
          let conf = rej;
          if (counter) {
            const n = bars[i + 1];
            if (!n || n.date !== D || !(dir < 0 ? n.c < b.l : n.c > b.h)) continue;
            conf = i + 1;
            ext = dir < 0 ? Math.max(ext, n.h) : Math.min(ext, n.l);
          }
          if (setups.some(x => x.L === L && x.dir === dir && x.conf === conf)) continue;
          setups.push({ dir, type: counter ? 'rechazo (contra tendencia)' : 'rechazo', L, conf, stop: ext + dir * -1 * TICK });
        }
      }
      candidates += setups.length;
  
      // Objetivos de cada regla, calculados al activarse.
      const pivots1 = (dir, upto) => {                 // pivotes de 1 min ya formados antes del gatillo
        const out = [];
        for (let j = bars.findIndex(x => x.ses === bars[first].ses); j >= 0 && j + 1 < upto; j++) {
          if (j < 1) continue;
          const a = bars[j - 1], m = bars[j], c = bars[j + 1];
          if (dir > 0 && m.h > a.h && m.h > c.h) out.push(m.h);
          if (dir < 0 && m.l < a.l && m.l < c.l) out.push(m.l);
        }
        return out;
      };
      const pivots5 = (dir, confI) => {                // pivotes de 5 min confirmados al evaluar la entrada
        const endTs = bars[confI].ts + 60, blocks = [];
        for (const b of bars) {
          if (b.ses !== bars[first].ses || b.ts >= endTs) continue;
          const k = Math.floor(b.ts / 300);
          const g = blocks[blocks.length - 1];
          if (g && g.k === k) { g.h = Math.max(g.h, b.h); g.l = Math.min(g.l, b.l); }
          else blocks.push({ k, h: b.h, l: b.l });
        }
        const out = [];
        for (let j = 1; j + 1 < blocks.length; j++) {
          if ((blocks[j + 1].k + 1) * 300 > endTs) continue;   // la vela de 5 min siguiente aún no cerró
          if (dir > 0 && blocks[j].h > blocks[j - 1].h && blocks[j].h > blocks[j + 1].h) out.push(blocks[j].h);
          if (dir < 0 && blocks[j].l < blocks[j - 1].l && blocks[j].l < blocks[j + 1].l) out.push(blocks[j].l);
        }
        return out;
      };
      const nearest = (dir, entry, list) => {
        const c = list.filter(x => dir > 0 ? x > entry : x < entry);
        return c.length ? (dir > 0 ? Math.min(...c) : Math.max(...c)) : null;
      };
      const rr = (s, entry, target) => (Math.abs(target - entry) - BT_COST) / (Math.abs(entry - s.stop) + BT_COST);
      function targetFor(rule, s, entry, trigI) {
        const lv = live(bars[trigI].time).map(L => L.p);
        if (rule === 'v3') {
          const t = entry + s.dir * (2 * Math.abs(entry - s.stop) + 3.75);
          if (lv.some(p => s.dir > 0 ? p > entry && p < t : p < entry && p > t)) return { skip: 'nivel en medio' };
          return { t };
        }
        if (rule === 'v2') {
          const b = bars[s.conf], b5 = bars[s.conf - 5];
          const ok = s.dir > 0 ? b.c > b.ema && b.c > b.vwap && b.ema > b5.ema && b.vwap > b5.vwap
                               : b.c < b.ema && b.c < b.vwap && b.ema < b5.ema && b.vwap < b5.vwap;
          if (ok) {
            const pv = pivots5(s.dir, s.conf);
            const t = nearest(s.dir, entry, pv.concat(lv));
            if (t == null) return { skip: 'sin objetivo' };
            const r = rr(s, entry, t);
            if (r < 1.5) return { skip: 'R:B < 1,5' };
            if (!pv.some(x => s.dir > 0 ? x > entry : x < entry) && r > 3) return { skip: 'R:B > 3 sin pivote' };
            return { t };
          }
        }
        const t = nearest(s.dir, entry, pivots1(s.dir, trigI).concat(lv));
        if (t == null) return { skip: 'sin objetivo' };
        if (rr(s, entry, t) < 1.5) return { skip: 'R:B < 1,5' };
        return { t };
      }
  
      // 2) Simulación por regla: una operación a la vez.
      for (const rule of rules) {
        let busyUntil = -1;
        const pend = setups.map(s => Object.assign({}, s, { trig: s.dir > 0 ? bars[s.conf].h + TICK : bars[s.conf].l - TICK, dead: false }));
        for (let i = first; i <= lastI; i++) {
          const b = bars[i];
          for (const s of pend) {
            if (s.dead || i <= s.conf) continue;
            if (b.time > '11:30') { s.dead = true; continue; }
            const hitStop = s.dir > 0 ? b.l <= s.stop : b.h >= s.stop;
            const hitTrig = s.dir > 0 ? b.h >= s.trig : b.l <= s.trig;
            if (!hitTrig) { if (hitStop) s.dead = true; continue; }
            s.dead = true;
            if (i <= busyUntil) continue;
            const entry = s.trig;
            const tg = targetFor(rule, s, entry, i);
            if (tg.skip) continue;
            let exit = null, exitI = i, how = '';
            for (let k = i; k <= lastI; k++) {
              const x = bars[k];
              const st = s.dir > 0 ? x.l <= s.stop : x.h >= s.stop;
              const tp = s.dir > 0 ? x.h >= tg.t : x.l <= tg.t;
              if (st) { exit = s.stop; exitI = k; how = 'stop'; break; }
              if (tp) { exit = tg.t; exitI = k; how = 'objetivo'; break; }
            }
            if (exit == null) { exitI = lastI; exit = bars[lastI].c; how = 'cierre 15:59'; }
            const risk = Math.abs(entry - s.stop) + BT_COST;
            const net = (exit - entry) * s.dir - BT_COST;
            trades[rule].push({ D, time: bars[i].time, dir: s.dir > 0 ? 'largo' : 'corto', type: s.type, level: s.L.n, entry, stop: s.stop,
              target: tg.t, exit, exitTime: bars[exitI].time, how, net, R: net / risk, onPartial });
            busyUntil = exitI;
          }
        }
      }
    }
  
    // 3) Resultados.
    const stats = {};
    for (const rule of rules) {
      const t = trades[rule];
      let eq = 0, peak = 0, dd = 0, streak = 0, worst = 0;
      for (const x of t) { eq += x.R; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); streak = x.R < 0 ? streak + 1 : 0; worst = Math.max(worst, streak); }
      const wins = t.filter(x => x.R > 0).length;
      stats[rule] = { n: t.length, wins, winRate: t.length ? wins / t.length : 0, totalR: eq, avgR: t.length ? eq / t.length : 0,
        usd: t.reduce((s, x) => s + x.net * PT_USD, 0), maxDD: dd, worstStreak: worst,
        excl: t.filter(x => !x.onPartial).reduce((s, x) => s + x.R, 0) };
    }
    return { at: new Date().toISOString(), sessions, skipped, candidates, stats, trades, notes: BT_NOTES,
             from: sessions.length ? sessions[0].D : null, to: sessions.length ? sessions[sessions.length - 1].D : null };
  }
  
  
  // Estrategias publicadas, adaptadas a MNQ con los mismos costos.
  function btPublished() {
    const bars = btLoadAll();
    const byDate = {};
    bars.forEach(b => (byDate[b.date] = byDate[b.date] || []).push(b));
    const rth = (d, a, z) => (byDate[d] || []).filter(b => b.time >= a && b.time <= z);
    const days = Object.keys(byDate).sort().filter(d => rth(d, '09:30', '15:59').length >= 380);
    const out = { orb5: [], orb15: [], momentum: [] };
    for (const D of days) {
      const day = rth(D, '09:30', '15:59');
      const close = day[day.length - 1];
      // Ruptura del rango de apertura (Zarattini y Aziz): dirección de la primera vela de N minutos,
      // entrada a la apertura siguiente, stop en el otro extremo del rango, objetivo 10R o cierre del día.
      for (const [key, mins] of [['orb5', 5], ['orb15', 15]]) {
        const or = day.slice(0, mins), next = day[mins];
        if (or.length < mins || !next) continue;
        const o = or[0].o, c = or[or.length - 1].c, hi = Math.max(...or.map(b => b.h)), lo = Math.min(...or.map(b => b.l));
        if (c === o) continue;
        const dir = c > o ? 1 : -1, entry = next.o, stop = dir > 0 ? lo - TICK : hi + TICK;
        if ((entry - stop) * dir <= 0) continue;
        const target = entry + dir * 10 * Math.abs(entry - stop);
        let exit = close.c, how = 'cierre 15:59', exitTime = close.time;
        for (const x of day.slice(mins)) {
          if (dir > 0 ? x.l <= stop : x.h >= stop) { exit = stop; how = 'stop'; exitTime = x.time; break; }
          if (dir > 0 ? x.h >= target : x.l <= target) { exit = target; how = 'objetivo 10R'; exitTime = x.time; break; }
        }
        const net = (exit - entry) * dir - BT_COST, risk = Math.abs(entry - stop) + BT_COST;
        out[key].push({ D, time: next.time, dir: dir > 0 ? 'largo' : 'corto', type: key.toUpperCase(), level: 'OR' + mins, entry, stop, target, exit, exitTime, how, net, R: net / risk, onPartial: false });
      }
      // Momentum intradía (Gao, Han, Li y Zhou): el rendimiento del cierre anterior a las 10:00 marca la
      // dirección de la última media hora; entrada a las 15:30, salida al cierre. Sin stop: se mide en puntos.
      const prev = days.filter(d => d < D).pop();
      const pc = prev ? rth(prev, '15:59', '15:59')[0] : null, b10 = rth(D, '09:59', '09:59')[0], b1530 = rth(D, '15:30', '15:30')[0];
      if (pc && b10 && b1530 && b10.c !== pc.c) {
        const dir = b10.c > pc.c ? 1 : -1, net = (close.c - b1530.o) * dir - BT_COST;
        out.momentum.push({ D, time: '15:30', dir: dir > 0 ? 'largo' : 'corto', type: 'MOMENTUM', level: '-', entry: b1530.o, stop: '', target: '', exit: close.c, exitTime: close.time, how: 'cierre 15:59', net, R: null, onPartial: false });
      }
    }
    return out;
  }

  // Reglas de riesgo diario: como máximo RISK.maxTrades operaciones y se para tras RISK.maxLosses pérdidas.
  function withRisk(trades) {
    const out = [], perDay = {};
    for (const t of trades) {
      const d = perDay[t.D] = perDay[t.D] || { n: 0, losses: 0 };
      if (d.n >= RISK.maxTrades || d.losses >= RISK.maxLosses) continue;
      d.n++; if (t.net < 0) d.losses++;
      out.push(t);
    }
    return out;
  }
  function stats(t) {
    let eq = 0, peak = 0, dd = 0, streak = 0, worst = 0, pts = 0;
    for (const x of t) {
      const r = x.R == null ? 0 : x.R; eq += r; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq);
      streak = x.net < 0 ? streak + 1 : 0; worst = Math.max(worst, streak); pts += x.net;
    }
    const wins = t.filter(x => x.net > 0).length, hasR = t.some(x => x.R != null);
    return { n: t.length, winRate: t.length ? wins / t.length : 0, totalR: hasR ? eq : null, avgR: hasR && t.length ? eq / t.length : null,
             usd: pts * PT_USD, maxDD: hasR ? dd : null, worstStreak: worst };
  }
  const f2 = x => (Math.round(x * 100) / 100).toString();
  function line(name, s) {
    return `• ${name}: ${s.n} operaciones · aciertos ${Math.round(s.winRate * 100)}%` +
      (s.totalR != null ? ` · total ${f2(s.totalR)} R (${f2(s.avgR)} R por operación) · peor caída ${f2(s.maxDD)} R` : '') +
      ` · ${s.usd >= 0 ? '+' : ''}$${f2(s.usd)} con 1 contrato · peor racha ${s.worstStreak} pérdidas`;
  }
  function runAll() {
    const team = btRun(), pub = btPublished();
    const all = { vigente: team.trades.vigente, v2: team.trades.v2, v3: team.trades.v3, orb5: pub.orb5, orb15: pub.orb15, momentum: pub.momentum };
    const names = { vigente: 'Regla vigente del equipo', v2: 'Variante v2 del equipo', v3: 'Variante v3 del equipo',
      orb5: 'Ruptura del rango de 5 min (Zarattini y Aziz)', orb15: 'Ruptura del rango de 15 min (misma idea)', momentum: 'Momentum de la última media hora (Gao y otros)' };
    const L = [`🧪 Backtest del servidor · ${team.sessions.length} sesiones (${team.from} a ${team.to}) · costos de 1,25 pts por operación`,
      `Reglas de riesgo aplicadas: como máximo ${RISK.maxTrades} operaciones al día y parar tras ${RISK.maxLosses} pérdidas.`];
    for (const k of Object.keys(all)) L.push(line(names[k], stats(withRisk(all[k]))));
    L.push(`⚠️ Son solo ${team.sessions.length} sesiones: sirve para detectar errores y descartar ideas claramente malas, no para declarar ganadora a ninguna. Hacen falta muchas más sesiones antes de operar en real.`);
    if (team.skipped.length) L.push('Sesiones omitidas: ' + team.skipped.join('; '));
    L.push('Interpretaciones del backtest de las reglas del equipo (revísenlas): ' + BT_NOTES.map((n, i) => `(${i + 1}) ${n}`).join(' '));
    const rows = ['estrategia,fecha,hora,direccion,tipo,nivel,entrada,stop,objetivo,salida,hora_salida,motivo,neto_pts,R'];
    for (const k of Object.keys(all)) for (const t of all[k])
      rows.push([k, t.D, t.time, t.dir, t.type, t.level, t.entry, t.stop, t.target, t.exit, t.exitTime, t.how, f2(t.net), t.R == null ? '' : f2(t.R)].join(','));
    fs.writeFileSync(path.join(BT_DIR, 'operaciones.csv'), rows.join('\n') + '\n');
    return L.join('\n');
  }
  route('POST', '/api/backtest', async (req, send) => {
    const b = await readBody(req);
    const text = runAll();
    if (b.post) push('system', text, { kind: 'backtest' });
    return send(200, text, 'text/plain');
  });
  route('GET', '/api/backtest/operaciones.csv', async (req, send) => {
    try { return send(200, fs.readFileSync(path.join(BT_DIR, 'operaciones.csv'), 'utf8'), 'text/plain'); }
    catch (e) { return send(404, { error: 'todavía no hay backtest' }); }
  });
};
