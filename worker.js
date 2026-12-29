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
const WINDOW_H = 24;         // doar meciuri care incep in urmatoarele 12h
const THRESH_PP = 6.0;       // scadere brusca intre citiri, o singura piata (pp)
const HOUR_PP = 8.0;         // miscare mare intr-o ora (pp)
const CORROB_PP = 4.5;       // de la 4,5 pp in sus, daca scad corelat >=2 piete ale meciului
const MID_PP = 7.0;          // scadere in fereastra de ~25 min (steam: bani care intra treptat)
const WATCH_PP = 2.0;        // miscare moderata (doar in status, nu pe Telegram)
const COOLDOWN_SEC = 3600;   // aceeasi selectie, maxim o alarma pe ora
const SPORTS = {
  soccer: "⚽", tennis: "🎾", darts: "🎯", handball: "🤾", mma: "🥊",
  ice_hockey: "🏒", basketball: "🏀", american_football: "🏈",
  baseball: "⚾", rugby_union: "🏉", rugby_league: "🏉", cricket: "🏏",
  australian_rules: "🏉", volleyball: "🏐",
  badminton: "🏸", boxing: "🥊", snooker: "🎱", futsal: "⚽",
  bandy: "🏒", esports: "🎮", floorball: "🏑", field_hockey: "🏑", gaelic_sports: "🏐",
}; // fara esports si meciuri virtuale
// Logica proiectului vechi "Scanner cote" (adus de utilizator 2026-12-27):
// doar piete lichide, doar linia principala, salt relativ >=15%.
const LIQ = /^(full time result|match result|1x2|result|draw no bet|double chance|both teams to score|(match |total )?goals over\/under|match goals|total goals|asian handicap|handicap|goal line|money ?line|match winner|winner|to win|to win match|match handicap( \(games\))?|set handicap|game handicap|total points|total games|total sets|points over\/under|games over\/under|sets over\/under|match lines?|game lines?|team total( goals| points)?|game|game 3-way|game total|match total|alternative (total|handicap)|map winner|total maps|map handicap|match handicap maps|2.?way( result)?|spread|point spread|total|totals|over\/under|run line|puck line|(1st half|first half|half ?time) (result|full time result|match result|handicap|asian handicap|goals over\/under|goal line|total goals|goals)|((1st half |first half )?(total |asian )?corners?( over\/under| handicap| asian handicap)?|corner (handicap|match bet)))$/i;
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
    if (ko !== null && (ko < nowSec + 12 * 60 || ko > nowSec + WINDOW_H * 3600)) continue; // sub 12 min nu mai apuci sa reactionezi
    // Linia principala per piata: linia cu cotele cele mai apropiate de 1,90
    const mainLine = {};
    const byGroup = {};
    for (const q of m.quotes || []) {
      const g = (q.group_name || "").trim();
      if (!LIQ.test(g)) continue;
      const ln = q.line ?? q.handicap;
      if (ln === undefined || ln === null || ln === "") continue;
      const k = g + "|" + Math.abs(parseFloat(ln));
      (byGroup[k] = byGroup[k] || []).push(q.odds_dec || 9);
    }
    const bestScore = {};
    for (const k in byGroup) {
      const g = k.split("|")[0], ln = k.split("|")[1];
      const sc = byGroup[k].reduce((u, o) => u + Math.abs(o - 1.9), 0) / byGroup[k].length;
      if (bestScore[g] === undefined || sc < bestScore[g]) { bestScore[g] = sc; mainLine[g] = ln; }
    }
    let counted = false;
    for (const q of m.quotes || []) {
      const o = q.odds_dec;
      if (q.suspended || !o || o < 1.15 || o > 6) continue;
      const gname = (q.group_name || "").trim();
      if (!LIQ.test(gname)) continue;
      const ln2 = q.line ?? q.handicap;
      if (ln2 !== undefined && ln2 !== null && ln2 !== "" && mainLine[gname] !== undefined &&
          String(Math.abs(parseFloat(ln2))) !== mainLine[gname]) continue;
      const gs = m.group_status && m.group_status[String(q.group_id)];
      if (gs && gs.stale) continue;
      const key = m.id + "|" + q.group_id + "|" + (q.market_id || "") + "|" + q.sel_id;
      board[key] = Math.round(o * 1000);
      if (!counted) { matches++; counted = true; kept.push({ m, ko }); }
    }
  }
  return { board, kept, matches };
}


// Traduce miscarile corelate ale aceluiasi meci intr-o singura poveste:
// banii mari pe o informatie de ultima ora misca simultan 1X, X2, sub 2,5 etc.
function storyOf(sels, m) {
  const b = { home: 0, away: 0, draw: 0, up: 0, down: 0 };
  for (const x of sels) {
    const q = x.q, g = (q.group_name || "").toLowerCase();
    const label = q.label || "", side = q.side || "", w = Math.min(x.pp, 8);
    if (side === "Over" || side === "O" || /^Over\b/.test(label)) b.up += w;
    else if (side === "Under" || side === "U" || /^Under\b/.test(label)) b.down += w;
    else if (/both teams|ambele/.test(g)) { if (label === "Yes") b.up += w; else if (label === "No") b.down += w; }
    else if (label === "Draw" || label === "Egal" || label === "X") b.draw += w;
    else if (label === "1X" || (label.includes(m.home) && /draw|egal/i.test(label))) { b.home += w / 2; b.draw += w / 2; }
    else if (label === "X2" || (label.includes(m.away) && /draw|egal/i.test(label))) { b.away += w / 2; b.draw += w / 2; }
    else if (label === "12") { b.home += w / 2; b.away += w / 2; }
    else if (label === m.home || side === "H" || side === m.home) b.home += w;
    else if (label === m.away || side === "A" || side === m.away) b.away += w;
  }
  if (b.up > 2 && b.down > 2) return "⚠️ semnale contradictorii pe total (peste si sub scad simultan) — probabil miscare de linie, prudenta";
  if (b.home > 3 && b.away > 3) return "⚠️ semnale contradictorii pe rezultat (ambele echipe scad) — probabil miscare de linie, prudenta";
  const phrases = {
    home: "banii merg pe gazde (" + m.home + ")",
    away: "banii merg pe oaspeti (" + m.away + ")",
    draw: "spre egal, meci strans",
    up: "meci mai deschis, mai multe goluri/puncte",
    down: "meci mai inchis, mai putine goluri/puncte",
  };
  const ranked = Object.keys(b).filter((k) => b[k] > 0).sort((x, y) => b[y] - b[x]);
  if (!ranked.length) return "";
  const top = b[ranked[0]];
  return ranked.filter((k) => b[k] >= top * 0.4).slice(0, 2).map((k) => phrases[k]).join(" + ");
}

// Directia dominanta a miscarii, pentru a prinde rasturnarile:
// daca intai scad gazdele, apoi oaspetii, nu e informatie, e linie instabila.
function dirOf(sels, m) {
  const b = { home: 0, away: 0, up: 0, down: 0 };
  for (const x of sels) {
    const q = x.q, label = q.label || "", side = q.side || "", w = Math.min(x.pp, 8);
    if (side === "Over" || /^Over\b/.test(label)) b.up += w;
    else if (side === "Under" || /^Under\b/.test(label)) b.down += w;
    else if (label === m.home || side === m.home) b.home += w;
    else if (label === m.away || side === m.away) b.away += w;
  }
  const ranked = Object.keys(b).filter((k) => b[k] > 0).sort((x, y) => b[y] - b[x]);
  return ranked.length ? ranked[0] : "";
}

// Confirmare Pinnacle (PinnFeed, plan gratuit): casa sharp misca prima.
// Daca si Pinnacle a cazut in acelasi sens, semnalul e informatie;
// daca doar bet365 a cazut, probabil e corectie locala.
function normName(x) {
  return (x || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 2);
}
function pinnConfirm(drops, m, dir) {
  if (!drops) return null;
  const ht = normName(m.home), at = normName(m.away);
  for (const d of drops) {
    const dh = normName(d.home), da = normName(d.away);
    const sameMatch = ht.some((w) => dh.includes(w)) && at.some((w) => da.includes(w));
    if (!sameMatch) continue;
    const out = (d.outcome || "").toLowerCase();
    const outTokens = normName(d.outcome);
    if (dir === "home" && ht.some((w) => outTokens.includes(w))) return d;
    if (dir === "away" && at.some((w) => outTokens.includes(w))) return d;
    if (dir === "up" && /over/.test(out)) return d;
    if (dir === "down" && /under/.test(out)) return d;
    if (!dir) return d;
  }
  return false;
}

async function fetchPinnDrops(env) {
  if (!env.PINNFEED_KEY) return null;
  try {
    const r = await fetch(
      "https://pinnfeed.io/v1/drops?sport=soccer,basketball&minutes=15&min_pct=3&limit=100",
      { headers: { "x-api-key": env.PINNFEED_KEY, Accept: "application/json" } }
    );
    if (!r.ok) return null;
    const data = await r.json();
    return Array.isArray(data.drops) ? data.drops.filter((d) => !d.live) : null;
  } catch (e) { return null; }
}

function detect(board, kept, st, nowSec, pinnDrops) {
  st.lastAlarmMatch = st.lastAlarmMatch || {};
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
  const jumpTier = (pp, rel) =>
    (pp >= 8 && rel >= 10) || (rel >= 20 && pp >= 6) ? 3
    : pp >= 5 && rel >= 8 ? 2 : rel >= 6 ? 1 : 0;
  compare(st.prev, "brusc", jumpTier);
  // Ca in Scanner: miscarea totala de la deschidere (prima cota vazuta)
  // pana acum, nu doar intre doua citiri. Asa apar meciurile de fotbal
  // care s-au miscat treptat in ultimele ore.
  if (st.open) {
    compare({ t: nowSec, map: st.open }, "deschidere", jumpTier);
  }
  // Ferestrele lente NU mai dau alarma: doar se inregistreaza tacut in status.
  // Alarma vine numai din caderea brusca dintre doua citiri (~6 min),
  // adica banii care intra dintr-o data, nu deriva lenta a cotei.
  if (st.mid && st.mid !== st.prev) {
    compare(st.mid, "~25 min", (pp, rel, age) =>
      age >= 18 && pp >= MID_PP && rel >= 5 ? 1 : 0);
  }
  if (st.hour && st.hour !== st.prev) {
    compare(st.hour, "1 ora", (pp, rel) => (pp >= HOUR_PP && rel >= 6 ? 1 : 0));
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
    // O singura alarma per meci: miscarile corelate (1X, apoi X2, apoi sub)
    // sunt aceeasi poveste, nu alarme noi. Re-alarma doar la miscare mult mai mare.
    const lam = st.lastAlarmMatch[mid];
    if (lam && nowSec - lam.t <= 7200 && top.pp < lam.pp + 3) { watches++; continue; }
    if (lam && top.label === "deschidere" && nowSec - lam.t <= 12 * 3600) { watches++; continue; }
    // Scaderi peste 15 pp sunt aproape mereu corectii de pret neactualizat
    // (cota veche fantoma, ex. tenis de masa 3,00 -> 1,44), nu bani reali.
    const strong = group.filter((x) => x.tier >= 2 && x.pp <= 15);
    if (!strong.length) { watches++; continue; }
    // Semnale contradictorii (peste+sub sau ambele echipe scad): fara alarma.
    const story = storyOf(strong.map((x) => ({ q: meta[x.key].q, pp: x.pp })), m);
    if (story.startsWith("⚠️")) { watches++; continue; }
    // Rasturnare: alarma anterioara pe acelasi meci, in ultimele 2 ore,
    // era in directia opusa (gazde vs oaspeti, peste vs sub). A doua
    // miscare nu e informatie noua, e linie instabila: fara alarma.
    const dir = dirOf(strong.map((x) => ({ q: meta[x.key].q, pp: x.pp })), m);
    const opposite = { home: "away", away: "home", up: "down", down: "up" };
    // Daca a mai fost o alarma pe meciul asta in ultimele 2 ore, noua
    // alarma o mentioneaza explicit: cand a fost, in ce sens, ce selectie.
    let prevAlarm = null;
    if (lam && lam.name && nowSec - lam.t <= 7200) {
      prevAlarm = {
        t: lam.t, name: lam.name, oldO: lam.oldO, newO: lam.newO,
        pp: lam.pp, score: lam.score,
        reversed: !!(lam.dir && dir && opposite[lam.dir] === dir),
      };
    }
    // Alarma doar la miscare mare pe o piata (>=6 pp brusc sau >=8 pp/ora)
    // sau la confirmare corelata: >=2 piete ale meciului scad >=4,5 pp.
    if (!group.some((x) => x.tier >= 3) && strong.length < 2) { watches++; continue; }
    // Logica Scanner cote: toate sporturile reale, start in 12 min - 12h,
    // salt relativ >=15% pe piata lichida, linia principala.
    const minsToKo = meta[top.key].ko ? Math.round((meta[top.key].ko - nowSec) / 60) : null;
    if (minsToKo === null) { watches++; continue; }
    if (!strong.some((x) => x.tier >= 3)) { watches++; continue; }
    // Scor /100 ca in proiectul vechi, cu bugul de viteza reparat:
    let score = Math.min(60, top.pp * 5);
    const marketsHit = new Set(strong.map((x) => meta[x.key].q.group_name));
    if (marketsHit.size > 1) score += 10;
    if (minsToKo <= 180) score += 10;
    if (/\b(u1\d|u2\d|reserve|youth|friendl|women|amateur|junior)/i.test(m.league || "")) score -= 15;
    let pinn = null;
    if (pinnDrops && (m.sport === "soccer" || m.sport === "basketball")) {
      const conf = pinnConfirm(pinnDrops, m, dir);
      if (conf) { score += 10; pinn = { from: conf.from, to: conf.to, dropPct: conf.dropPct }; }
      else { score -= 5; pinn = false; }
    }
    score = Math.max(0, Math.min(100, Math.round(score)));
    // Prag diferentiat (28 dec: 50-59 a pierdut -5,59u, peste 60 a
    // castigat; 45min-3h cea mai slaba categorie; deschidere mai
    // zgomotoasa decat brusc)
    let prag = minsToKo <= 45 ? 50 : minsToKo <= 180 ? 65 : 60;
    if (top.label === "deschidere") prag += 5;
    if (score < prag) { watches++; continue; }
    alarms.push({
      icon: SPORTS[m.sport] || "⚽", sport: m.sport || "soccer",
      home: m.home, away: m.away, league: m.league || "",
      ko: meta[top.key].ko,
      minsToKo, score,
      story, prevAlarm, pinn,
      sels: strong.slice(0, 4).map((x) => ({
        name: selName(meta[x.key].q, m),
        oldO: x.oldO, newO: x.newO, pp: x.pp, rel: x.rel, ageMin: x.ageMin, label: x.label,
      })),
    });
    st.lastAlarmMatch[mid] = {
      t: nowSec, pp: top.pp, dir, score,
      name: selName(meta[top.key].q, m), oldO: top.oldO, newO: top.newO,
    };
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
      "  (−" + (s.rel ? s.rel.toFixed(0) + "%, " : "") + s.pp.toFixed(1) + " pp, " + s.label + ", acum " + Math.round(s.ageMin) + " min)"
    );
  }
  if (a.story) lines.push("", "🧭 Povestea: " + a.story);
  if (a.score) lines.push("⭐ Scor semnal: " + a.score + "/100");
  if (a.prevAlarm) {
    const p = a.prevAlarm;
    const hhmm = new Date(p.t * 1000).toLocaleTimeString("ro-RO", {
      timeZone: "Europe/Bucharest", hour: "2-digit", minute: "2-digit", hour12: false,
    });
    lines.push(
      (p.reversed ? "↩️ RASTURNARE: " : "↩️ A mai fost o alarma pe meciul asta, in acelasi sens, ") +
      "la " + hhmm + ": " + p.name + " " + p.oldO.toFixed(2) + " → " + p.newO.toFixed(2) +
      " (−" + p.pp.toFixed(1) + " pp" + (p.score ? ", scor " + p.score + "/100" : "") + ")." +
      (p.reversed ? " Directia s-a intors — linie instabila, prudenta mare." : "")
    );
  }
  if (a.pinn) {
    lines.push("✅ Confirmat Pinnacle: " + a.pinn.from + " → " + a.pinn.to +
      " (−" + Math.round(a.pinn.dropPct) + "%), casa sharp a cazut in acelasi sens.");
  } else if (a.pinn === false) {
    lines.push("⚠️ Pinnacle nu a miscat in sensul asta — posibila corectie locala bet365, prudenta.");
  }
  if (a.minsToKo !== null && a.minsToKo <= 45) {
    lines.push("⏰ Incepe in " + a.minsToKo + " min — miscare tarzie, de obicei cea mai informata (echipe de start / informatie de ultima ora). Daca Superbet mai are cota veche, acum sau deloc.");
  }
  const best = a.sels[0];
  lines.push(
    "",
    "Merita doar daca Superbet mai are aproape de " + best.oldO.toFixed(2) +
    ". Pret minim util: ~" + (best.newO * 1.03).toFixed(2) +
    " (cota noua +3%). Sub el, valoarea a disparut.",
    "Superbet: https://superbet.ro/cautare?query=" +
      encodeURIComponent(a.home + " " + a.away),
    "SofaScore: https://www.google.com/search?q=" +
      encodeURIComponent("site:sofascore.com " + a.home + " " + a.away)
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
  st.open = st.open || {};
  for (const k in board) if (!st.open[k]) st.open[k] = board[k];
  for (const k in st.open) if (!board[k]) delete st.open[k];
  const pinnDrops = await fetchPinnDrops(env);
  const { alarms, watches } = detect(board, kept, st, nowSec, pinnDrops);

  // Toate alarmele mari se trimit, fara limita per citire (decizia utilizatorului).
  const ranked = [...alarms].sort((a, b) => b.sels[0].pp - a.sels[0].pp);
  for (const a of ranked) {
    await sendTelegram(env, alarmText(a));
  }
  // Jurnal pentru masurare: fiecare alarma, cu contextul ei, ultimele 300
  st.log = st.log || [];
  for (const a of alarms) {
    st.log.push({
      t: nowSec, sent: true, sport: a.sport, home: a.home, away: a.away, league: a.league,
      ko: a.ko, minsToKo: a.minsToKo, story: a.story, score: a.score, pinn: a.pinn,
      sels: a.sels.map((x) => ({ name: x.name, oldO: x.oldO, newO: x.newO,
        pp: Math.round(x.pp * 10) / 10, fereastra: x.label })),
    });
  }
  if (st.log.length > 300) st.log = st.log.slice(-300);

  // Rotatie snapshot-uri: prev = citirea curenta; mid = acum ~25 min; hour = acum ~1h
  if (!st.mid || nowSec - st.mid.t >= 30 * 60) {
    st.mid = { t: nowSec, map: board };
  }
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
    if (url.pathname === "/log") {
      const st = await loadState(env);
      return new Response(JSON.stringify(st.log || []), {
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }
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
      "Alarma pe Telegram doar la cadere brusca intre citiri: >= 6 pp pe o piata sau >= 4,5 pp corelat pe >=2 piete (tenis de masa >= 10 pp).",
      "Test Telegram: deschide adresa asta cu /test la final.",
    ].join("\n");
    return new Response(body, {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  },
};

// Exportat doar pentru testul local (nu afecteaza rularea pe Cloudflare)
export { runOnce, buildBoard, detect, alarmText };
