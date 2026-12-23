// Alarme Dropping Odds — Cloudflare Worker
// Ruleaza singur la fiecare 6 minute (Cron Trigger: */6 * * * *).
// Citeste panoul MoviOdds o data per rulare, compara cu citirea anterioara
// si cu cea de acum ~1 ora (salvate in KV), iar la scadere brusca trimite
// alarma pe Telegram. Fara telefon deschis, fara consum Muse.
//
// Secrete necesare (Settings -> Variables and Secrets, tip Secret):
//   MOVIODDS_KEY        cheia MoviOdds
//   TELEGRAM_BOT_TOKEN  tokenul botului Telegram (de la BotFather)
//   TELEGRAM_CHAT_ID    id-ul chatului tau cu botul
// Binding KV necesar: numele exact STATE

const BUDGET_CAP = 4800;     // plafon siguranta sub cele 5.000 cereri/luna
const WINDOW_H = 12;         // doar meciuri care incep in urmatoarele 12h
const THRESH_PP = 3.0;       // scadere brusca intre citiri (puncte procentuale)
const HOUR_PP = 5.0;         // miscare mare intr-o ora
const WATCH_PP = 2.0;        // miscare moderata (doar in status, nu pe Telegram)
const COOLDOWN_SEC = 3600;   // aceeasi selectie, maxim o alarma pe ora
const SPORTS = {
  soccer: "⚽", tennis: "🎾", darts: "🎯", handball: "🤾", mma: "🥊",
  ice_hockey: "🏒", basketball: "🏀", american_football: "🏈",
  baseball: "⚾", rugby_union: "🏉", rugby_league: "🏉", cricket: "🏏",
  australian_rules: "🏉", table_tennis: "🏓", volleyball: "🏐",
  badminton: "🏸", boxing: "🥊", snooker: "🎱", futsal: "⚽",
  bandy: "🏒", floorball: "🏑", field_hockey: "🏑", gaelic_sports: "🏐",
}; // fara esports si meciuri virtuale
const VIRTUAL = /esoccer|e-soccer|efootball|ebasketball|virtual|gt leagues/i;
const YOUTH = /\bU1[4-9]\b|\bU2[0-3]\b|under[- ]?(1[4-9]|2[0-3])\b|youth/i; // echipe U19, U21 etc.

function ppDrop(oldO, newO) {
  return (1 / newO - 1 / oldO) * 100;
}

function bucharestHour(now) {
  const h = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Bucharest", hour: "numeric", hour12: false,
  }).format(now);
  return parseInt(h, 10) % 24;
}

function fmtKickoff(koSec) {
  return new Intl.DateTimeFormat("ro-RO", {
    timeZone: "Europe/Bucharest", weekday: "short", hour: "2-digit", minute: "2-digit",
  }).format(new Date(koSec * 1000));
}

function selName(q, m) {
  const parts = [(q.group_name || "Piata").replace(/\s*Over\/Under\s*/g, " ").trim() || "Piata"];
  const side = q.side || "";
  const isOver = side === "Over" || side === "O";
  const isUnder = side === "Under" || side === "U";
  if (isOver || isUnder) {
    // Totals: side = Over/Under, line = numarul (ex. Goals Over/Under, 2.5)
    parts.push((isOver ? "Peste " : "Sub ") + (q.line ?? ""));
  } else if (q.label) {
    let label = { Draw: "Egal", Yes: "Da", No: "Nu" }[q.label] || q.label;
    label = label.replace(/^Over\b/, "Peste").replace(/^Under\b/, "Sub");
    // Team Total Goals: side = echipa, label = Over/Under + linia
    if (side && side !== "H" && side !== "A" && !label.includes(side)) {
      parts.push(side);
    }
    parts.push(label);
  } else if (side === "H" || side === "A") {
    parts.push((side === "H" ? m.home : m.away) + " " + (q.handicap ?? q.line ?? ""));
  } else if (side) {
    parts.push(side + (q.line ? " " + q.line : "") + (q.handicap ? " " + q.handicap : ""));
  } else if (q.line) {
    parts.push(String(q.line));
  }
  if (q.n2 && !parts.join(" ").includes(q.n2)) parts.push(q.n2);
  return parts.join(" · ");
}

// Construieste harta cheie -> cota (x1000, intreg, compact pentru KV)
// plus meta doar pentru selectiile care chiar se misca (economie de CPU).
function buildBoard(data, nowSec) {
  const board = {};
  const kept = [];
  let matches = 0;
  for (const m of data.matches || []) {
    if (m.in_play) continue;
    if (m.sport && !SPORTS[m.sport]) continue;   // toate sporturile reale din API
    if (VIRTUAL.test(m.league || "")) continue;  // fara meciuri virtuale
    if (YOUTH.test((m.league || "") + " " + m.home + " " + m.away)) continue; // fara tineret
    let ko = null;
    if (m.kickoff_utc) {
      const t = Date.parse(m.kickoff_utc);
      if (!Number.isNaN(t)) ko = t / 1000;
    }
    if (ko !== null && (ko < nowSec + 300 || ko > nowSec + WINDOW_H * 3600)) continue;
    let counted = false;
    for (const q of m.quotes || []) {
      const o = q.odds_dec;
      if (q.suspended || !o || o < 1.15 || o > 6) continue;
      const gs = m.group_status && m.group_status[String(q.group_id)];
      if (gs && gs.stale) continue;
      const key = m.id + "|" + q.group_id + "|" + (q.market_id || "") + "|" + q.sel_id;
      board[key] = Math.round(o * 1000);
      if (!counted) { matches++; counted = true; kept.push({ m, ko }); }
    }
  }
  return { board, kept, matches };
}

function detect(board, kept, st, nowSec) {
  const meta = {};
  function resolveMeta(keys) {
    const want = new Set(keys);
    for (const { m, ko } of kept) {
      for (const q of m.quotes || []) {
        const key = m.id + "|" + q.group_id + "|" + (q.market_id || "") + "|" + q.sel_id;
        if (want.has(key)) meta[key] = { m, q, ko };
      }
    }
  }
  const moves = {};
  function compare(snap, label, tierFn) {
    if (!snap) return;
    const ageMin = (nowSec - snap.t) / 60;
    for (const key in board) {
      const oldInt = snap.map[key];
      if (!oldInt) continue;
      const oldO = oldInt / 1000;
      const newO = board[key] / 1000;
      if (newO >= oldO || newO < 1.20 || newO > 5.50) continue;
      const pp = ppDrop(oldO, newO);
      const rel = ((oldO - newO) / oldO) * 100;
      const tier = tierFn(pp, rel, ageMin);
      if (tier && (!moves[key] || tier > moves[key].tier)) {
        moves[key] = { key, oldO, newO, pp, rel, ageMin, label, tier };
      }
    }
  }
  compare(st.prev, "brusc", (pp, rel, age) =>
    pp >= (age > 20 ? THRESH_PP + 1 : THRESH_PP) && rel >= 3.5 ? 3
    : pp >= WATCH_PP && rel >= 2.5 ? 1 : 0);
  if (st.hour && st.hour !== st.prev) {
    compare(st.hour, "1 ora", (pp, rel) => (pp >= HOUR_PP && rel >= 6 ? 2 : 0));
  }

  resolveMeta(Object.keys(moves));
  const byMatch = {};
  for (const key in moves) {
    const mv = moves[key];
    if (mv.tier >= 2) {
      const la = st.lastAlarm[key];
      if (la && nowSec - la.t <= COOLDOWN_SEC && mv.pp < la.pp + 2) continue;
    }
    const mid = meta[key].m.id;
    (byMatch[mid] = byMatch[mid] || []).push(mv);
  }

  const alarms = [];
  let watches = 0;
  for (const mid in byMatch) {
    const group = byMatch[mid].sort((a, b) => b.pp - a.pp);
    const top = group[0];
    if (top.tier < 2) { watches++; continue; }
    const m = meta[top.key].m;
    alarms.push({
      icon: SPORTS[m.sport] || "⚽",
      home: m.home, away: m.away, league: m.league || "",
      ko: meta[top.key].ko,
      sels: group.filter((x) => x.tier >= 2).slice(0, 4).map((x) => ({
        name: selName(meta[x.key].q, m),
        oldO: x.oldO, newO: x.newO, pp: x.pp, ageMin: x.ageMin, label: x.label,
      })),
    });
    for (const x of group) {
      if (x.tier >= 2) st.lastAlarm[x.key] = { t: nowSec, pp: x.pp };
    }
  }
  return { alarms, watches };
}

async function sendTelegram(env, text) {
  const r = await fetch(
    "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: env.TELEGRAM_CHAT_ID,
        text,
        disable_web_page_preview: true,
      }),
    }
  );
  return r.ok;
}

function alarmText(a) {
  const lines = [
    a.icon + " " + a.home + " – " + a.away,
    (a.league ? a.league + " · " : "") + (a.ko ? "start " + fmtKickoff(a.ko) : ""),
    "",
  ];
  for (const s of a.sels) {
    lines.push(
      "📉 " + s.name + ": " + s.oldO.toFixed(2) + " → " + s.newO.toFixed(2) +
      "  (−" + s.pp.toFixed(1) + " pp, " + s.label + ", acum " + Math.round(s.ageMin) + " min)"
    );
  }
  const best = a.sels[0];
  lines.push(
    "",
    "Merita doar daca Superbet mai are aproape de " + best.oldO.toFixed(2) +
    ". Daca a scazut si acolo spre " + best.newO.toFixed(2) + ", valoarea a disparut.",
    "Superbet: https://superbet.ro/cautare?query=" +
      encodeURIComponent(a.home + " " + a.away)
  );
  return lines.join("\n");
}

async function loadState(env) {
  try {
    const raw = await env.STATE.get("state");
    if (raw) return JSON.parse(raw);
  } catch (e) { /* stare noua */ }
  return { prev: null, hour: null, lastAlarm: {}, counter: {}, status: {} };
}

async function runOnce(env, nowMs) {
  const now = new Date(nowMs);
  const nowSec = Math.floor(nowMs / 1000);
  const st = await loadState(env);
  st.status = st.status || {};

  const hourRO = bucharestHour(now);
  if (hourRO >= 23 || hourRO < 9) {
    st.status.last = "pauza de noapte (" + hourRO + ":00 RO), nicio cerere consumata";
    st.status.at = now.toISOString();
    await env.STATE.put("state", JSON.stringify(st));
    return st.status;
  }

  const month = now.toISOString().slice(0, 7);
  if (st.counter.month !== month) st.counter = { month, used: 0 };
  st.counter.used++;
  if (st.counter.used > BUDGET_CAP) {
    st.status.last = "plafon buget " + BUDGET_CAP + " atins luna asta, oprit pana luna viitoare";
    st.status.at = now.toISOString();
    await env.STATE.put("state", JSON.stringify(st));
    return st.status;
  }

  let data;
  try {
    const r = await fetch("https://moviodds.com/odds?sport=all", {
      headers: { "X-API-Key": env.MOVIODDS_KEY, Accept: "application/json" },
    });
    if (!r.ok) {
      st.status.last = "HTTP " + r.status + " de la MoviOdds" +
        (r.status === 401 ? " (cheie gresita sau lipsa?)" : "") + ", fara reincercare";
      st.status.at = now.toISOString();
      const today = now.toISOString().slice(0, 10);
      if (st.status.errAlertDay !== today) {
        st.status.errAlertDay = today;
        await sendTelegram(env, "⚠️ Dropping Odds: " + st.status.last);
      }
      await env.STATE.put("state", JSON.stringify(st));
      return st.status;
    }
    data = await r.json();
  } catch (e) {
    st.status.last = "eroare retea la citire, fara reincercare";
    st.status.at = now.toISOString();
    await env.STATE.put("state", JSON.stringify(st));
    return st.status;
  }

  if (data.warming) {
    st.status.last = "MoviOdds se incalzeste, reincerc la citirea urmatoare";
    st.status.at = now.toISOString();
    await env.STATE.put("state", JSON.stringify(st));
    return st.status;
  }

  const { board, kept, matches } = buildBoard(data, nowSec);
  const hadPrev = !!st.prev;
  const { alarms, watches } = detect(board, kept, st, nowSec);

  for (const a of alarms) {
    await sendTelegram(env, alarmText(a));
  }

  // Rotatie snapshot-uri: prev = citirea curenta; hour = citirea de acum ~1h
  if (st.prev && (!st.hour || st.prev.t - st.hour.t >= 54 * 60)) {
    st.hour = st.prev;
  }
  st.prev = { t: nowSec, map: board };
  // Curata cooldown-urile vechi
  for (const k in st.lastAlarm) {
    if (nowSec - st.lastAlarm[k].t > 6 * 3600) delete st.lastAlarm[k];
  }

  st.status = {
    ...st.status,
    last: hadPrev
      ? "OK · " + matches + " meciuri urmarite · " + alarms.length +
        " alarme trimise · " + watches + " miscari moderate"
      : "prima citire (referinta) · " + matches + " meciuri urmarite",
    at: now.toISOString(),
    matches,
    used: st.counter.used,
    month,
  };
  await env.STATE.put("state", JSON.stringify(st));
  return st.status;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runOnce(env, Date.now()));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/test") {
      const ok = await sendTelegram(
        env,
        "✅ Dropping Odds: test reusit. Alarmele vor veni aici, la scadere brusca de cota."
      );
      return new Response(ok ? "Mesaj de test trimis pe Telegram." : "Trimiterea a esuat — verifica tokenul si chat id-ul.", {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    const st = await loadState(env);
    const s = st.status || {};
    const body = [
      "Alarme Dropping Odds — status",
      "",
      "Ultima rulare: " + (s.at || "niciodata inca"),
      "Rezultat: " + (s.last || "-"),
      "Cereri MoviOdds luna asta: " + (st.counter.used || 0) + " / " + BUDGET_CAP,
      "",
      "Program: citire la 6 minute, 09:00-23:00 ora Romaniei.",
      "Alarma pe Telegram la scadere >= 3 pp intre citiri sau >= 5 pp intr-o ora.",
      "Test Telegram: deschide adresa asta cu /test la final.",
    ].join("\n");
    return new Response(body, {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  },
};

// Exportat doar pentru testul local (nu afecteaza rularea pe Cloudflare)
export { runOnce, buildBoard, detect, alarmText };
