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
const DASH_KEY = (process.env.DASH_KEY || "").trim();       // password for the web dashboard (empty = open, not recommended on the internet)
const WEB_CHAT = -1; let webOut = [];                      // replies for the dashboard's bot panel are collected here instead of going to Telegram
const owner = c => c === WEB_CHAT ? (Number([...ALLOWED][0]) || c) : c;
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
let db = { tx: [], rules: { ...DEFAULT_RULES }, budgets: {}, pending: {}, lastWeekly: "", seen: {}, reminders: [], settings: {}, lastBrief: "" };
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
const API = `${process.env.TELEGRAM_API || "https://api.telegram.org"}/bot${TOKEN}`;
async function tg(method, body) {
  if (!TOKEN) return null;
  try { const r = await fetch(`${API}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json(); if (!j.ok) console.error("telegram:", method, j.description); return j.result; } catch (e) { console.error("telegram:", e.message); return null; }
}
const send = (chat_id, text, extra = {}) => { if (chat_id === WEB_CHAT) { webOut.push({ text, keyboard: extra.reply_markup && extra.reply_markup.inline_keyboard || null }); return Promise.resolve({ message_id: 0 }); } return tg("sendMessage", { chat_id, text, disable_web_page_preview: true, ...extra }); };
const catKeyboard = id => ({ reply_markup: { inline_keyboard: chunk(DEFAULT_CATS.map(c => ({ text: c, callback_data: `cat|${id}|${c}` })), 4) } });
const chunk = (a, n) => a.reduce((r, x, i) => (i % n ? r[r.length - 1].push(x) : r.push([x]), r), []);
const txLine = t => `${t.dir === "in" ? "💰" : "💸"} ${rm(t.amount)} · ${t.merchant} · ${t.category || "❓"} · ${t.date} · ${t.bank}`;

async function onMessage(msg, opts = {}) {
  const chat = msg.chat.id, text = (msg.text || msg.caption || "").trim();
  if (chat !== WEB_CHAT && ALLOWED.size && !ALLOWED.has(String(chat))) return send(chat, "Private bot. Your chat id: " + chat);
  const img = (msg.photo && msg.photo[msg.photo.length - 1]) || (msg.document && /^image\//.test(msg.document.mime_type || "") && msg.document);
  if (img) return readScreenshot(chat, img.file_id, text);
  if (msg.document && /pdf/i.test(msg.document.mime_type || "")) return send(chat, "PDFs not yet — send a screenshot of the transaction list instead.");
  if (!text) return;
  const cmd = text.split(/\s+/)[0].toLowerCase();
  if (cmd === "/start" || cmd === "/help") return send(chat,
    "Forward me any bank / e-wallet SMS and I'll record it.\n\nCommands:\n" +
    "/today · /week · /month — summaries\n/cash 12 nasi lemak — add a cash spend\n/budget Food 150 — weekly budget for a category\n/budgets — show budgets\n" +
    "/undo — delete the last entry\n/last — last 10 entries\n/rule tealive Food — merchant keyword → category\n\n" +
    "📸 Send a screenshot of MAE / TnG / any transaction list or receipt — I read and record every transaction on it\n" +
    "remind me to pay Ali RM50 friday 5pm — natural-language reminder\n/reminders · /cancel 2 · /snooze 15\n" +
    "/brief — morning brief now (auto at " + briefTime() + ")\n/brief 07:30 — change the time · /city Shah Alam — weather city · /trip CODE — trip countdown\n\nYour chat id: " + chat +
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

  // ---- reminders & brief ----
  if (/^(?:\/remind(?:me)?\b|remind me\b|reminder\b)/i.test(text)) return addReminder(chat, text);
  if (cmd === "/reminders") { const l = db.reminders.filter(r => r.chat === owner(chat) && !r.done).sort((a, b) => a.at - b.at); return send(chat, l.length ? l.map((r, i) => `${i + 1}. ${r.text} — ${whenText(r.at)}`).join("\n") + "\n\n/cancel N to remove" : "No reminders. Try: remind me to call mum tomorrow 7pm"); }
  if (cmd === "/cancel") { const n = Number(text.split(/\s+/)[1]); const l = db.reminders.filter(r => r.chat === owner(chat) && !r.done).sort((a, b) => a.at - b.at); const r = l[n - 1]; if (!r) return send(chat, "Use /cancel N (see /reminders)"); r.done = true; save(); return send(chat, "Cancelled: " + r.text); }
  if (cmd === "/snooze") { const mins = Number(text.split(/\s+/)[1]) || 10; const r = db.reminders.filter(x => x.chat === owner(chat) && x.done && x.fired).sort((a, b) => b.fired - a.fired)[0]; if (!r) return send(chat, "Nothing to snooze."); r.done = false; r.at = Date.now() + mins * 60e3; save(); return send(chat, `Snoozed ${mins} min: ${r.text}`); }
  if (cmd === "/brief") { const t = text.match(/(\d{1,2})[:.](\d{2})/); if (t) { db.settings.briefTime = `${String(t[1]).padStart(2, "0")}:${t[2]}`; save(); return send(chat, `Morning brief at ${db.settings.briefTime} daily.`); } return send(chat, await brief(owner(chat))); }
  if (cmd === "/city") { const c = text.replace(/^\/city\s*/i, "").trim(); if (!c) return send(chat, "Weather city: " + (db.settings.city || "Shah Alam")); db.settings.city = c; db.settings.geo = null; save(); const g = await geo(); return send(chat, g ? `Weather city set: ${g.label}` : `Saved "${c}" but couldn't find it on the map — check spelling.`); }
  if (cmd === "/trip") { const c = text.split(/\s+/)[1]; if (!c) return send(chat, "Use /trip CODE (the code after # in your trip link) or /trip off"); db.settings.trip = c.toLowerCase() === "off" ? "" : c.replace(/^#/, ""); save(); const t = await tripInfo(); return send(chat, db.settings.trip ? (t ? `Trip linked: ${t.name || db.settings.trip}` : "Saved, but couldn't load that trip right now.") : "Trip countdown off."); }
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
// ---------- screenshot / receipt reading (Gemini vision) ----------
async function readScreenshot(chat, fileId, caption) {
  if (!LLM_KEY) return send(chat, "Screenshot reading needs LLM_API_KEY set on the server.");
  const f = await tg("getFile", { file_id: fileId }); if (!f || !f.file_path) return send(chat, "Couldn't fetch that image from Telegram.");
  let b64, mime = /\.png$/i.test(f.file_path) ? "image/png" : "image/jpeg";
  try { const r = await fetch(`${API.replace("/bot" + TOKEN, "")}/file/bot${TOKEN}/${f.file_path}`); b64 = Buffer.from(await r.arrayBuffer()).toString("base64"); } catch (e) { return send(chat, "Download failed: " + e.message); }
  return readImage(chat, b64, mime, caption);
}
async function readImage(chat, b64, mime, caption) {
  if (!LLM_KEY) return send(chat, "Screenshot reading needs LLM_API_KEY set on the server.");
  const p = klParts(new Date());
  const sys = `You read screenshots of Malaysian banking / e-wallet apps (Maybank MAE, Maybank2u, TnG eWallet, CIMB, GrabPay, Shopee Pay, Boost, receipts). List EVERY money transaction visible. Reply JSON only: {"transactions":[{"amount":12.34,"dir":"out"|"in","merchant":"short name","date":"YYYY-MM-DD","bank":"MAE"}],"note":"anything unclear"}.
Rules: amount in RM, positive number (ignore balances, limits, totals). dir: out = paid/debit/transfer out/purchase (often shown with a minus sign or red); in = credited/received/refund/salary (plus sign or green). date: the transaction's date; today is ${p.year}-${p.month}-${p.day}, use that year when the year is not shown, and today's date for "Today"; "Yesterday" = the day before. merchant = the payee/description without reference numbers. If the image has no transactions, return an empty list and say why in note.${caption ? " The user added this caption: " + caption.slice(0, 200) : ""}`;
  const think = await send(chat, "Reading…");
  try {
    const r = await fetch(`${LLM_URL}/chat/completions`, { method: "POST", headers: { Authorization: "Bearer " + LLM_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ model: LLM_MODEL, temperature: 0, max_tokens: 1500, response_format: { type: "json_object" }, messages: [{ role: "system", content: sys }, { role: "user", content: [{ type: "text", text: "Extract the transactions." }, { type: "image_url", image_url: { url: `data:${mime};base64,${b64}` } }] }] }) });
    if (!r.ok) { const e = (await r.text()).slice(0, 160); console.log("vision http", r.status, e); return send(chat, "AI couldn't read it (" + r.status + "). Try a clearer screenshot."); }
    let txt = (await r.json()).choices?.[0]?.message?.content || ""; txt = txt.replace(/^```(?:json)?\s*|\s*```$/g, ""); const o = JSON.parse(txt.slice(txt.indexOf("{")));
    const list = Array.isArray(o.transactions) ? o.transactions : [];
    if (!list.length) return send(chat, "No transactions found on that screenshot." + (o.note ? "\n" + String(o.note).slice(0, 200) : ""));
    const added = [], dups = [];
    for (const x of list.slice(0, 40)) {
      const amount = Math.round(Number(String(x.amount).replace(/[^\d.]/g, "")) * 100) / 100; if (!(amount > 0)) continue;
      const dir = x.dir === "in" ? "in" : "out"; const date = /^\d{4}-\d{2}-\d{2}$/.test(x.date || "") ? x.date : ymd(new Date());
      const merchant = String(x.merchant || "Unknown").slice(0, 60);
      // same date + amount + direction already recorded (from a notification or an earlier screenshot) → skip
      const twin = db.tx.find(t => t.date === date && t.dir === dir && Math.abs(t.amount - amount) < 0.005);
      if (twin) { dups.push(twin); continue; }
      const res = addTx({ amount, dir, merchant, date: new Date(date + "T12:00:00+08:00"), bank: String(x.bank || "Screenshot").slice(0, 20), raw: "screenshot" }, chat);
      if (res.dup) dups.push(res); else added.push(res.tx);
    }
    const lines = added.map(txLine);
    const msgText = (added.length ? `Added ${added.length}:\n` + lines.join("\n") : "Nothing new") + (dups.length ? `\nSkipped ${dups.length} already recorded.` : "") + (o.note ? `\n(${String(o.note).slice(0, 120)})` : "");
    const unc = added.filter(t => !t.category);
    await send(chat, msgText.slice(0, 3900));
    for (const t of unc.slice(0, 5)) await send(chat, `Category for ${t.merchant} ${rm(t.amount)}?`, catKeyboard(t.id));
  } catch (e) { console.log("vision failed:", e.message); return send(chat, "Couldn't read that image. Try cropping to the transaction list."); }
}
// ---------- reminders ----------
const klParts = d => { const p = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hour12: false }).formatToParts(d); const o = {}; for (const x of p) o[x.type] = x.value; return o; };
const klDate = (y, m, d, hh = 9, mm = 0) => new Date(`${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00+08:00`).getTime();
const whenText = at => { const d = new Date(at), p = klParts(d), t = klParts(new Date()); const day = p.day === t.day && p.month === t.month ? "today" : `${p.weekday} ${p.day}/${p.month}`; return `${day} ${p.hour}:${p.minute}`; };
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
// "remind me to X tomorrow 9am" / "in 20 min" / "friday 5pm" / "25/12 10:00" / "at 17:30" → {text, at}
function parseReminder(raw) {
  let t = raw.replace(/^\/remind(?:me)?\s*/i, "").replace(/^remind me\s*(?:to\s+)?/i, "").replace(/^reminder\s*(?:to\s+)?/i, "").trim();
  const now = new Date(), p = klParts(now); let y = +p.year, mo = +p.month, d = +p.day, hh = null, mm = 0, found = false;
  const eat = re => { const m = t.match(re); if (m) { t = (t.slice(0, m.index) + " " + t.slice(m.index + m[0].length)).replace(/\s+/g, " ").trim(); found = true; } return m; };
  let m;
  if ((m = eat(/\bin\s+(\d+)\s*(min(?:ute)?s?|h(?:ou)?rs?|days?)\b/i))) { const n = +m[1], u = m[2][0].toLowerCase(); const at = now.getTime() + n * (u === "m" ? 60e3 : u === "h" ? 3600e3 : 86400e3); return { text: t.replace(/\b(?:at|on)\s*$/i, "").trim(), at }; }
  if ((m = eat(/\b(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?\b/))) { d = +m[1]; mo = +m[2]; if (m[3]) y = +m[3] < 100 ? 2000 + +m[3] : +m[3]; }
  else if (eat(/\btomorrow\b/i)) { const n = new Date(klDate(y, mo, d) + 86400e3); const q = klParts(n); y = +q.year; mo = +q.month; d = +q.day; }
  else if (eat(/\btoday\b|\btonight\b/i)) { if (/tonight/i.test(raw)) hh = 20; }
  else if ((m = eat(/\b(?:on\s+|next\s+|this\s+)?(sun|mon|tue|wed|thu|fri|sat)[a-z]*\b/i))) { const want = DAYS.indexOf(m[1].toLowerCase()); const cur = DAYS.indexOf(p.weekday.toLowerCase().slice(0, 3)); let diff = (want - cur + 7) % 7; if (diff === 0 && !/this/i.test(m[0])) diff = 7; const n = new Date(klDate(y, mo, d) + diff * 86400e3); const q = klParts(n); y = +q.year; mo = +q.month; d = +q.day; }
  if ((m = eat(/\b(?:at\s+)?(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)\b/i))) { hh = +m[1] % 12 + (m[3].toLowerCase() === "pm" ? 12 : 0); mm = +(m[2] || 0); }
  else if ((m = eat(/\b(?:at\s+)?(\d{1,2})[:.](\d{2})\b/))) { hh = +m[1]; mm = +m[2]; }
  else if (eat(/\b(?:in the\s+)?morning\b/i)) hh = 8; else if (eat(/\b(?:in the\s+)?afternoon\b/i)) hh = 14; else if (eat(/\b(?:in the\s+)?evening\b/i)) hh = 18; else if (eat(/\bnoon\b/i)) hh = 12; else if (eat(/\bmidnight\b/i)) hh = 0;
  if (!found) return null;
  if (hh == null) hh = 9;
  let at = klDate(y, mo, d, hh, mm);
  if (at < now.getTime() - 60e3 && !/\d{1,2}[\/\-]\d{1,2}/.test(raw)) at += 86400e3;          // "at 5pm" when it's already 6pm → tomorrow
  return { text: t.replace(/^(?:to|that)\s+/i, "").replace(/\s*\b(?:at|on)\s*$/i, "").trim() || "Reminder", at };
}
async function aiReminder(raw) {
  if (!LLM_KEY) return null;
  const p = klParts(new Date());
  const sys = `Extract a reminder. Now is ${p.weekday} ${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} (Asia/Kuala_Lumpur). Reply JSON only: {"text":"what to remind, short, imperative","at":"YYYY-MM-DDTHH:MM"} in local time. Default 09:00 if no time; if the time already passed today, use tomorrow. Keep names and amounts in text. Malay/Manglish is fine.`;
  try {
    const r = await fetch(`${LLM_URL}/chat/completions`, { method: "POST", headers: { Authorization: "Bearer " + LLM_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ model: LLM_MODEL, temperature: 0, max_tokens: 120, response_format: { type: "json_object" }, messages: [{ role: "system", content: sys }, { role: "user", content: raw.slice(0, 300) }] }) });
    if (!r.ok) return null; let txt = (await r.json()).choices?.[0]?.message?.content || ""; txt = txt.replace(/^```(?:json)?\s*|\s*```$/g, ""); const o = JSON.parse(txt.slice(txt.indexOf("{")));
    const m = String(o.at || "").match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/); if (!m || !o.text) return null;
    return { text: String(o.text).slice(0, 200), at: klDate(+m[1], +m[2], +m[3], +m[4], +m[5]) };
  } catch (e) { console.log("aiReminder failed:", e.message); return null; }
}
async function addReminder(chat, raw) {
  const r = parseReminder(raw) || await aiReminder(raw);
  if (!r) return send(chat, "When? e.g. “remind me to pay Ali RM50 friday 5pm”, “… tomorrow 9am”, “… in 30 min”, “… 25/12 10:00”");
  db.reminders.push({ id: crypto.randomBytes(4).toString("hex"), chat: owner(chat), text: r.text, at: r.at, done: false }); save();
  return send(chat, `⏰ Got it: ${r.text} — ${whenText(r.at)}`);
}
setInterval(() => { const now = Date.now(); for (const r of db.reminders) if (!r.done && r.at <= now) { r.done = true; r.fired = now; save(); send(r.chat, `⏰ ${r.text}\n\n/snooze 10 · /snooze 60`); }
  if (db.reminders.length > 500) db.reminders = db.reminders.filter(r => !r.done || now - (r.fired || 0) < 7 * 86400e3); }, 30000);

// ---------- morning brief ----------
const briefTime = () => db.settings.briefTime || process.env.BRIEF_TIME || "07:30";
const TRIP_API = (process.env.TRIP_API || "https://trip-sync-01l7.onrender.com").replace(/\/$/, "");
async function geo() {
  if (db.settings.geo) return db.settings.geo;
  const city = db.settings.city || process.env.BRIEF_CITY || "Shah Alam";
  try { const j = await (await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=en`)).json(); const h = j.results && j.results[0]; if (!h) return null;
    db.settings.geo = { lat: h.latitude, lon: h.longitude, label: [h.name, h.country].filter(Boolean).join(", ") }; save(); return db.settings.geo; } catch { return null; }
}
const WXI = { 0: "☀️", 1: "🌤️", 2: "⛅", 3: "☁️", 45: "🌫️", 48: "🌫️", 51: "🌦️", 53: "🌦️", 55: "🌧️", 61: "🌧️", 63: "🌧️", 65: "🌧️", 80: "🌦️", 81: "🌧️", 82: "⛈️", 95: "⛈️", 96: "⛈️", 99: "⛈️" };
async function weatherLine() {
  const g = await geo(); if (!g) return "";
  try { const j = await (await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${g.lat}&longitude=${g.lon}&daily=weather_code,temperature_2m_max,temperature_2m_min&hourly=precipitation_probability&timezone=${encodeURIComponent(TZ)}&forecast_days=1`)).json();
    const pp = j.hourly.precipitation_probability || []; const am = Math.max(...pp.slice(6, 12)), pm = Math.max(...pp.slice(12, 19)), eve = Math.max(...pp.slice(19, 24));
    const rain = [am >= 50 && "morning", pm >= 50 && "afternoon", eve >= 50 && "night"].filter(Boolean);
    return `${WXI[j.daily.weather_code[0]] || "🌥️"} ${g.label.split(",")[0]} ${Math.round(j.daily.temperature_2m_max[0])}°/${Math.round(j.daily.temperature_2m_min[0])}°${rain.length ? ` · rain ${rain.join(" + ")}` : " · dry"}`; } catch { return ""; }
}
async function tripInfo() {
  if (!db.settings.trip) return null;
  try { const j = await (await fetch(`${TRIP_API}/t/${encodeURIComponent(db.settings.trip)}`)).json(); return j && j.state ? j.state : null; } catch { return null; }
}
async function brief(chat) {
  const d = nowKL(), p = klParts(new Date()), today = ymd(d), yd = ymd(new Date(d.getTime() - 86400e3));
  const lines = [`☀️ ${p.weekday} ${p.day}/${p.month}`];
  const w = await weatherLine(); if (w) lines[0] += "  " + w;
  const yt = db.tx.filter(t => t.date === yd && t.dir === "out"); const yin = db.tx.filter(t => t.date === yd && t.dir === "in").reduce((a, t) => a + t.amount, 0);
  if (yt.length) { const byCat = {}; for (const t of yt) byCat[t.category || "Other"] = (byCat[t.category || "Other"] || 0) + t.amount;
    lines.push(`💸 Yesterday ${rm(yt.reduce((a, t) => a + t.amount, 0))} (${Object.entries(byCat).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c, v]) => `${c.toLowerCase()} ${v.toFixed(0)}`).join(", ")})${yin ? ` · in ${rm(yin)}` : ""}`); }
  else lines.push(`💸 Yesterday: nothing recorded${yin ? ` · in ${rm(yin)}` : ""}`);
  const m = monthTotals(ym(d)); const daysLeft = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate() - d.getDate();
  lines.push(`📊 ${p.month}/${p.year}: spent ${rm(m.spent)} · ${daysLeft} day${daysLeft === 1 ? "" : "s"} left`);
  const over = Object.entries(db.budgets).map(([c, v]) => [c, weekSpent(c), v]).filter(([, s, v]) => s / v >= 0.8); if (over.length) lines.push(`⚠️ Budget: ` + over.map(([c, s, v]) => `${c} ${rm(s)}/${rm(v)}`).join(", "));
  const trip = await tripInfo();
  if (trip && trip.from) { const days = Math.round((new Date(trip.from + "T00:00:00+08:00") - new Date(today + "T00:00:00+08:00")) / 86400e3);
    if (days > 0) lines.push(`✈️ ${trip.name || "Trip"} in ${days} day${days === 1 ? "" : "s"}`);
    else if (today <= (trip.to || trip.from)) { const st = (trip.stops || []).filter(s => s.day === today).sort((a, b) => (a.time || "99").localeCompare(b.time || "99")); lines.push(`✈️ ${trip.name || "Trip"} · today: ` + (st.slice(0, 4).map(s => `${s.time || ""} ${s.name}`.trim()).join(" → ") || "nothing planned")); } }
  const rem = db.reminders.filter(r => r.chat === chat && !r.done && ymd(new Date(r.at)) === today).sort((a, b) => a.at - b.at);
  if (rem.length) lines.push(`⏰ Today: ` + rem.map(r => `${r.text} (${klParts(new Date(r.at)).hour}:${klParts(new Date(r.at)).minute})`).join(" · "));
  return lines.join("\n");
}
setInterval(async () => {
  const p = klParts(new Date()); const key = `${p.year}-${p.month}-${p.day}`;
  if (`${p.hour}:${p.minute}` !== briefTime() || db.lastBrief === key) return;
  db.lastBrief = key; save();
  for (const c of ALLOWED) { try { send(Number(c), await brief(Number(c))); } catch (e) { console.log("brief failed:", e.message); } }
}, 20000);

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
const readBody = req => new Promise(r => { const c = []; req.on("data", d => c.push(d)); req.on("end", () => r(Buffer.concat(c))); });
http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/api/") && url.pathname !== "/api/ingest" && DASH_KEY) {
    const k = req.headers["x-key"] || url.searchParams.get("key") || "";
    if (k !== DASH_KEY) { res.writeHead(401, { "Content-Type": "application/json" }); return res.end('{"error":"key"}'); }
  }
  if (url.pathname === "/api/chat" && req.method === "POST") {                        // the dashboard's bot panel: same commands as Telegram
    let text = ""; try { text = JSON.parse((await readBody(req)).toString("utf8") || "{}").text || ""; } catch {}
    webOut = []; try { await onMessage({ chat: { id: WEB_CHAT }, text: String(text).slice(0, 2000), message_id: 0 }); } catch (e) { webOut.push({ text: "Error: " + e.message }); }
    return json(res, { replies: webOut }); }
  if (url.pathname === "/api/shot" && req.method === "POST") {                        // screenshot upload from the dashboard
    const mime = (req.headers["content-type"] || "image/jpeg").split(";")[0]; const buf = await readBody(req);
    if (!/^image\//.test(mime) || !buf.length || buf.length > 8e6) return json(res, { replies: [{ text: "Send an image under 8 MB." }] });
    webOut = []; try { await readImage(WEB_CHAT, buf.toString("base64"), mime, url.searchParams.get("caption") || ""); } catch (e) { webOut.push({ text: "Error: " + e.message }); }
    return json(res, { replies: webOut }); }
  if (url.pathname === "/api/cat" && req.method === "POST") {                         // category button from the panel
    let b = {}; try { b = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch {}
    const t = db.tx.find(x => x.id === b.id); if (t && DEFAULT_CATS.includes(b.cat)) { t.category = b.cat; db.rules[t.merchant.toLowerCase()] = b.cat; save(); return json(res, { ok: true, text: "Recorded " + txLine(t) }); }
    return json(res, { ok: false }); }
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
  console.log(DASH_KEY ? "Dashboard: password protected (DASH_KEY)" : "Dashboard: OPEN — set DASH_KEY in env to protect it");
  console.log(INGEST_KEY ? `Ingest endpoint: /api/ingest?key=***&text=...` : "Ingest endpoint: off (set INGEST_KEY in .env for MacroDroid)");
  console.log(LLM_KEY ? `AI fallback: on (${LLM_MODEL})` : "AI fallback: off (set LLM_API_KEY to read unknown notification formats)");
});
