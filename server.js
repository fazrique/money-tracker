// Money tracker: a Telegram bot that turns forwarded bank SMS into transactions,
// a web dashboard, categories that learn, budgets and alerts. Node 18+, no packages.
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { parseNotification, parseQuick } = require("./parsers");

// ---------- .env ----------
const ENV_FILE = path.join(__dirname, ".env");
if (fs.existsSync(ENV_FILE)) for (const line of fs.readFileSync(ENV_FILE, "utf8").split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
}
const TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const ALLOWED = new Set((process.env.ALLOWED_CHAT_IDS || "").split(",").map(s => s.trim()).filter(Boolean));
const PORT = Number(process.env.PORT) || 4040;
const LARGE = Number(process.env.LARGE_TXN) || 500;
const WEEKLY_DAY = Number(process.env.WEEKLY_DAY ?? 0), WEEKLY_HOUR = Number(process.env.WEEKLY_HOUR ?? 20);
const INGEST_KEY = (process.env.INGEST_KEY || "").trim();   // secret for /api/ingest (MacroDroid → app)
const TZ = "Asia/Kuala_Lumpur";
// Optional AI fallback when the regex parsers can't read a notification. Any OpenAI-compatible API;
// defaults to Gemini: set LLM_API_KEY (aistudio.google.com key). Override LLM_BASE_URL / LLM_MODEL for others.
const LLM_KEY = (process.env.LLM_API_KEY || "").trim();
const LLM_URL = (process.env.LLM_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai").replace(/\/$/, "");
const LLM_MODEL = process.env.LLM_MODEL || "gemini-3.1-flash-lite";
async function aiParse(text, now = new Date()) {
  if (!LLM_KEY) return null;
  const sys = `You read Malaysian bank / e-wallet notifications and SMS. Reply with JSON only: {"transaction":true|false,"amount":12.34,"dir":"out"|"in","merchant":"...","date":"YYYY-MM-DD"|null,"bank":"..."|null}.
transaction=false for OTPs, promos, login alerts, balance summaries, reminders, anything that is not money actually moving. amount is the transaction amount in RM (ignore balances). dir: out = paid/debited/transferred away/purchase; in = received/credited/refund. merchant = who was paid or who paid, short (no account numbers, no "REF"). Use the date in the text if any, else null.`;
  try {
    const r = await fetch(`${LLM_URL}/chat/completions`, { method: "POST", headers: { Authorization: "Bearer " + LLM_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ model: LLM_MODEL, temperature: 0, max_tokens: 300, response_format: { type: "json_object" }, messages: [{ role: "system", content: sys }, { role: "user", content: text.slice(0, 1500) }] }) });
    if (!r.ok) { console.log("aiParse http", r.status, (await r.text()).slice(0, 120)); return null; }
    let txt = (await r.json()).choices?.[0]?.message?.content || ""; txt = txt.replace(/^```(?:json)?\s*|\s*```$/g, ""); const i = txt.indexOf("{"); if (i > 0) txt = txt.slice(i);
    const o = JSON.parse(txt);
    if (!o || o.transaction === false) return { skip: true };
    const amount = Math.round(Number(String(o.amount).replace(/[^\d.]/g, "")) * 100) / 100;
    if (!(amount > 0)) return null;
    const d = o.date && /^\d{4}-\d{2}-\d{2}$/.test(o.date) ? new Date(o.date + "T12:00:00") : now;
    return { amount, dir: o.dir === "in" ? "in" : "out", merchant: String(o.merchant || "Unknown").slice(0, 60), account: "", date: isNaN(d) ? now : d, bank: o.bank ? String(o.bank).slice(0, 20) : "AI" };
  } catch (e) { console.log("aiParse failed:", e.message); return null; }
}
// Notifications that are never transactions: don't bother the user with them
// Not a transaction: no amount at all, or OTP/promo/reminder wording with none of the transaction verbs.
const TX_VERBS = /\b(?:paid|payment|charged|debited|credited|transferred|transfer of|received|purchase|spent|withdraw(?:al|n)?|reload|refund)/i;
const looksLikeNoise = t => !/(?:RM|MYR)\s*\d|\d+\.\d{2}/i.test(t.replace(/^RM\s?0(?:\.00)?\s+/i, "")) || (/\b(?:OTP|TAC|verification code|one[- ]time|login|log in|logged in|password|promo|voucher|cashback up to|reminder|statement is ready|balance is|available balance)\b/i.test(t) && !TX_VERBS.test(t));

// ---------- storage (one JSON file) ----------
const DATA_DIR = path.join(__dirname, "data"); fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, "db.json");
const DEFAULT_CATS = ["Food", "Transport", "Fuel", "Groceries", "Shopping", "Bills", "Rent", "Health", "Entertainment", "Transfer", "Income", "Other"];
const DEFAULT_RULES = { tealive: "Food", kfc: "Food", mcd: "Food", mcdonald: "Food", nasi: "Food", restoran: "Food", restaurant: "Food", cafe: "Food", kopitiam: "Food", mamak: "Food", pelita: "Food", starbucks: "Food", zus: "Food",
  grab: "Transport", "grab ride": "Transport", rapidkl: "Transport", toll: "Transport", ewallet: "Transfer", "e-wallet": "Transfer", plus: "Transport", parking: "Transport", mrt: "Transport", lrt: "Transport",
  petronas: "Fuel", shell: "Fuel", petron: "Fuel", caltex: "Fuel", bhp: "Fuel",
  shopee: "Shopping", lazada: "Shopping", "mr diy": "Shopping", uniqlo: "Shopping", zalora: "Shopping", tiktok: "Shopping",
  tesco: "Groceries", lotus: "Groceries", aeon: "Groceries", "99 speedmart": "Groceries", speedmart: "Groceries", "jaya grocer": "Groceries", mydin: "Groceries", giant: "Groceries", nsk: "Groceries",
  tnb: "Bills", tenaga: "Bills", "air selangor": "Bills", unifi: "Bills", maxis: "Bills", celcom: "Bills", digi: "Bills", umobile: "Bills", "u mobile": "Bills", astro: "Bills", netflix: "Entertainment", spotify: "Entertainment", youtube: "Entertainment", steam: "Entertainment",
  clinic: "Health", klinik: "Health", pharmacy: "Health", farmasi: "Health", guardian: "Health", watsons: "Health", caring: "Health",
  duitnow: "Transfer", transfer: "Transfer", salary: "Income", gaji: "Income" };
let db = { tx: [], rules: { ...DEFAULT_RULES }, budgets: {}, pending: {}, lastWeekly: "", seen: {} };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, "utf8")) }; } catch { /* fresh */ }
let saveT = null;
const save = () => { clearTimeout(saveT); saveT = setTimeout(() => fs.writeFileSync(DB_FILE, JSON.stringify(db)), 300); };

// ---------- helpers ----------
const rm = n => "RM " + Number(n || 0).toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ymd = d => new Date(d).toLocaleDateString("en-CA", { timeZone: TZ });          // 2026-12-21
const ym = d => ymd(d).slice(0, 7);
const nowKL = () => new Date(new Date().toLocaleString("en-US", { timeZone: TZ }));
function categorize(merchant, dir) {
  if (dir === "in") return "Income";
  const m = String(merchant || "").toLowerCase();
  let best = null;
  for (const [k, c] of Object.entries(db.rules)) if (m.includes(k) && (!best || k.length > best[0].length)) best = [k, c];
  return best ? best[1] : null;
}
function addTx(t, chatId) {
  const key = crypto.createHash("sha1").update(`${ymd(t.date)}|${t.amount}|${(t.merchant || "").toLowerCase()}|${t.dir}`).digest("hex").slice(0, 16);
  if (db.seen[key]) return { dup: true, id: db.seen[key] };
  // same amount + direction recorded in the last 15 min = the same transaction arriving twice (push + SMS, different wording)
  const twin = db.tx.slice(-20).find(x => x.dir === t.dir && Math.abs(x.amount - t.amount) < 0.005 && Date.now() - (x.at || 0) < 15 * 60e3);
  if (twin) return { dup: true, id: twin.id };
  const tx = { id: crypto.randomBytes(5).toString("hex"), date: ymd(t.date), amount: +t.amount, dir: t.dir, merchant: t.merchant || "(unknown)",
    category: categorize(t.merchant, t.dir), bank: t.bank, account: t.account || "", raw: (t.raw || "").slice(0, 400), at: Date.now() };
  db.tx.push(tx); db.seen[key] = tx.id; save();
  return { dup: false, tx };
}
function monthTotals(month) {
  const rows = db.tx.filter(t => t.date.startsWith(month));
  const out = rows.filter(t => t.dir === "out"), inc = rows.filter(t => t.dir === "in");
  const byCat = {}; for (const t of out) byCat[t.category || "Uncategorised"] = (byCat[t.category || "Uncategorised"] || 0) + t.amount;
  const byDay = {}; for (const t of out) byDay[t.date] = (byDay[t.date] || 0) + t.amount;
  const byMer = {}; for (const t of out) byMer[t.merchant] = (byMer[t.merchant] || 0) + t.amount;
  return { month, spent: out.reduce((s, t) => s + t.amount, 0), income: inc.reduce((s, t) => s + t.amount, 0), count: rows.length,
    byCat: Object.entries(byCat).sort((a, b) => b[1] - a[1]), byDay, topMerchants: Object.entries(byMer).sort((a, b) => b[1] - a[1]).slice(0, 10) };
}
function weekSpent(category) {
  const d = nowKL(); const start = new Date(d); start.setDate(d.getDate() - ((d.getDay() + 6) % 7)); // Monday
  const from = ymd(start);
  return db.tx.filter(t => t.dir === "out" && t.date >= from && (!category || t.category === category)).reduce((s, t) => s + t.amount, 0);
}

// ---------- Telegram ----------
const API = `https://api.telegram.org/bot${TOKEN}`;
async function tg(method, body) {
  if (!TOKEN) return null;
  try { const r = await fetch(`${API}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json(); if (!j.ok) console.error("telegram:", method, j.description); return j.result; } catch (e) { console.error("telegram:", e.message); return null; }
}
const send = (chat_id, text, extra = {}) => tg("sendMessage", { chat_id, text, disable_web_page_preview: true, ...extra });
const catKeyboard = id => ({ reply_markup: { inline_keyboard: chunk(DEFAULT_CATS.map(c => ({ text: c, callback_data: `cat|${id}|${c}` })), 4) } });
const chunk = (a, n) => a.reduce((r, x, i) => (i % n ? r[r.length - 1].push(x) : r.push([x]), r), []);
const txLine = t => `${t.dir === "in" ? "💰" : "💸"} ${rm(t.amount)} · ${t.merchant} · ${t.category || "❓"} · ${t.date} · ${t.bank}`;

async function onMessage(msg, opts = {}) {
  const chat = msg.chat.id, text = (msg.text || msg.caption || "").trim();
  if (ALLOWED.size && !ALLOWED.has(String(chat))) return send(chat, "Private bot. Your chat id: " + chat);
  if (!text) return;
  const cmd = text.split(/\s+/)[0].toLowerCase();
  if (cmd === "/start" || cmd === "/help") return send(chat,
    "Forward me any bank / e-wallet SMS and I'll record it.\n\nCommands:\n" +
    "/today · /week · /month — summaries\n/cash 12 nasi lemak — add a cash spend\n/budget Food 150 — weekly budget for a category\n/budgets — show budgets\n" +
    "/undo — delete the last entry\n/last — last 10 entries\n/rule tealive Food — merchant keyword → category\n\nYour chat id: " + chat +
    "\nDashboard: http://localhost:" + PORT);
  if (cmd === "/today" || cmd === "/week" || cmd === "/month") {
    const d = nowKL(); let from;
    if (cmd === "/today") from = ymd(d); else if (cmd === "/month") from = ym(d) + "-01"; else { const s = new Date(d); s.setDate(d.getDate() - ((d.getDay() + 6) % 7)); from = ymd(s); }
    const rows = db.tx.filter(t => t.date >= from);
    const out = rows.filter(t => t.dir === "out"), inc = rows.filter(t => t.dir === "in");
    const byCat = {}; for (const t of out) byCat[t.category || "❓"] = (byCat[t.category || "❓"] || 0) + t.amount;
    const cats = Object.entries(byCat).sort((a, b) => b[1] - a[1]).map(([c, v]) => `  ${c}: ${rm(v)}`).join("\n") || "  nothing yet";
    return send(chat, `📊 ${cmd.slice(1)} since ${from}\nSpent ${rm(out.reduce((s, t) => s + t.amount, 0))} · In ${rm(inc.reduce((s, t) => s + t.amount, 0))} · ${rows.length} entries\n${cats}`);
  }
  if (cmd === "/last") return send(chat, db.tx.slice(-10).reverse().map(txLine).join("\n") || "No entries yet.");
  if (cmd === "/undo") { const t = db.tx.pop(); if (!t) return send(chat, "Nothing to undo."); for (const k in db.seen) if (db.seen[k] === t.id) delete db.seen[k]; save(); return send(chat, "Removed: " + txLine(t)); }
  if (cmd === "/budgets") return send(chat, Object.entries(db.budgets).map(([c, v]) => `${c}: ${rm(weekSpent(c))} / ${rm(v)} this week`).join("\n") || "No budgets. Set one: /budget Food 150");
  if (cmd === "/budget") { const m = text.match(/^\/budget\s+(\w+)\s+(\d+(?:\.\d+)?)/i); if (!m) return send(chat, "Use: /budget Food 150");
    const c = DEFAULT_CATS.find(x => x.toLowerCase() === m[1].toLowerCase()); if (!c) return send(chat, "Categories: " + DEFAULT_CATS.join(", "));
    db.budgets[c] = +m[2]; save(); return send(chat, `Weekly budget ${c} = ${rm(m[2])}`); }
  if (cmd === "/rule") { const m = text.match(/^\/rule\s+(.+?)\s+(\w+)$/i); const c = m && DEFAULT_CATS.find(x => x.toLowerCase() === m[2].toLowerCase());
    if (!c) return send(chat, "Use: /rule <merchant keyword> <Category>"); db.rules[m[1].toLowerCase()] = c; save(); return send(chat, `Rule saved: "${m[1]}" → ${c}`); }

  let parsed = parseNotification(text) || parseQuick(text);
  if (!parsed) {
    if (opts.ingest && looksLikeNoise(text)) { console.log("ingest: ignored (not a transaction)"); return; }
    const ai = await aiParse(text);
    if (ai && ai.skip) { console.log("ingest: AI says not a transaction"); if (!opts.ingest) return send(chat, "That doesn't look like a transaction."); return; }
    parsed = ai;
  }
  if (!parsed) return send(chat, (opts.ingest ? "Couldn't read this notification:\n«" + text.slice(0, 160) + "»\n" : "I couldn't find an amount in that. ") + "Type it instead: 12 nasi lemak");
  const r = addTx(parsed, chat);
  if (r.dup) return send(chat, "Already recorded that one (same date, amount and merchant).");
  const t = r.tx;
  if (!t.category) await send(chat, "Recorded " + txLine(t) + "\nWhich category? (I'll remember this merchant)", catKeyboard(t.id));
  else await send(chat, "Recorded " + txLine(t));
  if (t.dir === "out" && t.amount >= LARGE) await send(chat, `⚠️ Large spend: ${rm(t.amount)} at ${t.merchant}`);
  if (t.dir === "out" && t.category && db.budgets[t.category]) { const s = weekSpent(t.category), b = db.budgets[t.category];
    if (s > b) await send(chat, `🚨 ${t.category} this week ${rm(s)} is over your ${rm(b)} budget`); else if (s > b * 0.8) await send(chat, `⚠️ ${t.category} this week ${rm(s)} of ${rm(b)} (${Math.round(100 * s / b)}%)`); }
}
async function onCallback(q) {
  const [kind, id, cat] = String(q.data || "").split("|");
  if (kind === "cat") { const t = db.tx.find(x => x.id === id); if (t) { t.category = cat; db.rules[t.merchant.toLowerCase()] = cat; save();
    await tg("editMessageText", { chat_id: q.message.chat.id, message_id: q.message.message_id, text: "Recorded " + txLine(t) }); } }
  tg("answerCallbackQuery", { callback_query_id: q.id });
}
async function poll() {
  let offset = 0;
  for (;;) {
    try {
      const r = await fetch(`${API}/getUpdates?timeout=50&offset=${offset}&allowed_updates=${encodeURIComponent('["message","callback_query"]')}`);
      const j = await r.json();
      for (const u of j.result || []) { offset = u.update_id + 1;
        try { if (u.message) await onMessage(u.message); else if (u.callback_query) await onCallback(u.callback_query); } catch (e) { console.error(e); } }
    } catch (e) { console.error("poll:", e.message); await new Promise(r => setTimeout(r, 3000)); }
  }
}
// weekly summary
setInterval(async () => {
  const d = nowKL(); const key = ymd(d);
  if (d.getDay() !== WEEKLY_DAY || d.getHours() !== WEEKLY_HOUR || db.lastWeekly === key) return;
  db.lastWeekly = key; save();
  const m = monthTotals(ym(d));
  const text = `🗓 Weekly summary\nThis week spent ${rm(weekSpent())}\nThis month: spent ${rm(m.spent)} · in ${rm(m.income)}\n` + m.byCat.slice(0, 6).map(([c, v]) => `  ${c}: ${rm(v)}`).join("\n");
  for (const c of ALLOWED) send(c, text);
}, 60000);

// ---------- web ----------
const PUBLIC = path.join(__dirname, "public");
const json = (res, o) => { res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(o)); };
http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/api/summary") { const month = url.searchParams.get("month") || ym(new Date()); const s = monthTotals(month);
    const bud = {}; for (const [c, v] of Object.entries(db.budgets)) bud[c] = { budget: v, week: weekSpent(c) };
    const months = [...new Set(db.tx.map(t => t.date.slice(0, 7)))].sort().reverse();
    return json(res, { ...s, budgets: bud, months, recent: db.tx.filter(t => t.date.startsWith(month)).slice().reverse().slice(0, 200), categories: DEFAULT_CATS }); }
  if (url.pathname.startsWith("/api/tx/") && req.method === "POST") { let body = ""; req.on("data", c => body += c); await new Promise(r => req.on("end", r));
    const id = url.pathname.split("/")[3], t = db.tx.find(x => x.id === id); if (!t) return json(res, { ok: false });
    const b = JSON.parse(body || "{}"); if (b.delete) { db.tx = db.tx.filter(x => x.id !== id); for (const k in db.seen) if (db.seen[k] === id) delete db.seen[k]; }
    else { if (b.category) { t.category = b.category; db.rules[t.merchant.toLowerCase()] = b.category; } if (b.merchant) t.merchant = b.merchant; }
    save(); return json(res, { ok: true }); }
  // MacroDroid / Tasker / anything: GET or POST /api/ingest?key=SECRET&text=<notification text>
  if (url.pathname === "/api/ingest") {
    let body = ""; if (req.method === "POST") { req.on("data", c => body += c); await new Promise(r => req.on("end", r)); }
    let text = url.searchParams.get("text") || "";
    if (!text && body) { try { text = JSON.parse(body).text || ""; } catch { text = new URLSearchParams(body).get("text") || body; } }
    const key = url.searchParams.get("key") || (req.headers["x-key"] || "");
    if (!INGEST_KEY || key !== INGEST_KEY) { res.writeHead(401); return res.end("bad key"); }
    const chat = [...ALLOWED][0];
    if (!chat) { res.writeHead(400); return res.end("set ALLOWED_CHAT_IDS first"); }
    console.log("ingest:", text.slice(0, 80));
    await onMessage({ chat: { id: Number(chat) }, text, message_id: 0 }, { ingest: true });
    return json(res, { ok: true });
  }
  if (url.pathname === "/api/csv") { res.writeHead(200, { "Content-Type": "text/csv", "Content-Disposition": "attachment; filename=transactions.csv" });
    return res.end("date,amount,direction,merchant,category,bank,account\n" + db.tx.map(t => [t.date, t.amount, t.dir, `"${t.merchant.replace(/"/g, '""')}"`, t.category || "", t.bank, t.account].join(",")).join("\n")); }
  const file = path.join(PUBLIC, url.pathname === "/" ? "index.html" : url.pathname);
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file)) { res.writeHead(404); return res.end("not found"); }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); fs.createReadStream(file).pipe(res);
}).listen(PORT, () => {
  console.log(`Money tracker  →  http://localhost:${PORT}`);
  if (TOKEN) { console.log("Telegram bot: polling"); poll(); } else console.log("Telegram bot: off (fill TELEGRAM_BOT_TOKEN in .env)");
  console.log(INGEST_KEY ? `Ingest endpoint: /api/ingest?key=***&text=...` : "Ingest endpoint: off (set INGEST_KEY in .env for MacroDroid)");
  console.log(LLM_KEY ? `AI fallback: on (${LLM_MODEL})` : "AI fallback: off (set LLM_API_KEY to read unknown notification formats)");
});
