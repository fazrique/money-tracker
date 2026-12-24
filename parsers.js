// Bank / e-wallet notification parsers. Each returns {amount, dir:'out'|'in', merchant, account, date, bank}
// or null. The generic one at the end catches most things with "RM 12.34".
"use strict";

const toNum = s => Number(String(s).replace(/,/g, ""));
function dateFrom(text, now) {
  // dd/mm/yy, dd/mm/yyyy, dd-mm-yy, "21 Dec 2026", "21 Dec"
  let m = text.match(/\b(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?\b/);
  if (m) {
    let y = m[3] ? Number(m[3]) : now.getFullYear(); if (y < 100) y += 2000;
    const d = new Date(y, Number(m[2]) - 1, Number(m[1]), 12);
    if (!isNaN(d)) return d;
  }
  m = text.match(/\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s*(\d{4})?/i);
  if (m) {
    const mo = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"].indexOf(m[2].slice(0,3).toLowerCase());
    const d = new Date(m[3] ? Number(m[3]) : now.getFullYear(), mo, Number(m[1]), 12);
    if (!isNaN(d)) return d;
  }
  return now;
}
const clean = s => String(s || "").replace(/\s+/g, " ")
  .replace(/\s+(?:with|using|via)\s+(?:card|acct|account|debit|credit).*$/i, "")
  .replace(/\s+(?:account|acct|a\/c)?\s*ending\s+[*\dxX]+.*$/i, "")        // "…'s TNG account ending ****0795. REF: …"
  .replace(/\.?\s*REF:?\s*\S+.*$/i, "").replace(/\s+(?:is|was)\s+successful.*$/i, "")
  .replace(/'s$/i, "").replace(/[.,;:]+$/, "").trim();
// the merchant is the last "at|to|from X" phrase, so "credited to acct 1234 from HG SERVICES" → HG SERVICES
function merchantOf(t) {
  const re = /\b(?:at|to|from|for)\s+(.+?)(?=\s+on\s+\d|\s+\d{1,2}[\/\-]\d|\s+via\s|\s+(?:with|using)\s+(?:card|acct)|\.\s|,\s|\.$|$)/gi;
  let m, last = "";
  while ((m = re.exec(t))) {
    let v = m[1];
    // "acct ending 5678 at SHOPEE" → keep the part after the inner at/from
    const inner = v.match(/^(?:acct|account|card|a\/c)\b.*?\b(?:at|from|to)\s+(.+)$/i);
    if (inner) v = inner[1];
    else if (/^(?:acct|account|card|a\/c|your)\b/i.test(v)) continue;
    last = v;
  }
  return clean(last);
}
const acct = text => { const m = text.match(/(?:ending|end(?:ing)? with|a\/c|acct|account|card)\D{0,12}(\d{4})\b/i) || text.match(/\*{2,}(\d{4})\b/); return m ? m[1] : ""; };
const IN_WORDS = /\b(credited|received|refund(?:ed)?|deposit(?:ed)?|reload(?:ed)?|cash ?back|incoming|salary|transferred\s+RM\s?[\d,.]+\s+to you|transfer(?:red)? (?:in|to you)|to you\b)/i;

const PARSERS = [
  { bank: "Maybank", test: /\bmaybank|\bmae\b|m2u/i,
    parse(t, now) {
      const a = t.match(/RM\s?([\d,]+\.\d{2})/i); if (!a) return null;
      return { amount: toNum(a[1]), dir: IN_WORDS.test(t) ? "in" : "out", merchant: merchantOf(t), account: acct(t), date: dateFrom(t, now) };
    } },
  { bank: "CIMB", test: /\bcimb\b/i,
    parse(t, now) {
      const a = t.match(/RM\s?([\d,]+\.\d{2})/i); if (!a) return null;
      return { amount: toNum(a[1]), dir: /debited|paid|purchase|withdraw/i.test(t) && !IN_WORDS.test(t) ? "out" : (IN_WORDS.test(t) ? "in" : "out"), merchant: merchantOf(t), account: acct(t), date: dateFrom(t, now) };
    } },
  { bank: "TnG eWallet", test: /touch\s?'?n\s?go|\btng\b|ewallet/i,
    parse(t, now) {
      const a = t.match(/RM\s?([\d,]+\.\d{2})/i); if (!a) return null;
      const mer = t.match(/\b(?:paid|payment)\s+(?:RM\s?[\d,.]+\s+)?(?:to|at)\s+(.+?)(?=\s+on\s|\.\s|,|\s+your\b|$)/i) || t.match(/\bto\s+(.+?)(?=\s+on\s|\.\s|,|$)/i);
      return { amount: toNum(a[1]), dir: /reload|received|refund/i.test(t) ? "in" : "out", merchant: clean(mer && mer[1]) || "TnG", account: "", date: dateFrom(t, now) };
    } },
  { bank: "GrabPay", test: /\bgrab(?:pay)?\b/i,
    parse(t, now) {
      const a = t.match(/RM\s?([\d,]+\.\d{2})/i); if (!a) return null;
      const mer = t.match(/\b(?:paid|payment)\s+(?:RM\s?[\d,.]+\s+)?(?:to|at|for)\s+(.+?)(?=\s+on\s|\.\s|,|$)/i);
      return { amount: toNum(a[1]), dir: IN_WORDS.test(t) ? "in" : "out", merchant: clean(mer && mer[1]) || "Grab", account: "", date: dateFrom(t, now) };
    } },
  { bank: "Public Bank", test: /public bank|\bpbe\b|pbebank/i,
    parse(t, now) {
      const a = t.match(/RM\s?([\d,]+\.\d{2})/i); if (!a) return null;
      return { amount: toNum(a[1]), dir: IN_WORDS.test(t) ? "in" : "out", merchant: merchantOf(t), account: acct(t), date: dateFrom(t, now) };
    } },
  { bank: "Other", test: /RM\s?[\d,]+\.\d{2}/i,
    parse(t, now) {
      const a = t.match(/RM\s?([\d,]+\.\d{2})/i); if (!a) return null;
      return { amount: toNum(a[1]), dir: IN_WORDS.test(t) ? "in" : "out", merchant: merchantOf(t), account: acct(t), date: dateFrom(t, now) };
    } }
];

function parseNotification(text, now = new Date()) {
  let t = String(text || "").replace(/\s+/g, " ").replace(/\s+text$/i, "").trim();   // MacroDroid may append the literal word "text"
  t = t.replace(/^RM\s?0(?:\.00)?\s+/i, "");                                          // Malaysian bank SMS start with "RM0.00" (free SMS tag): not the amount
  if (!t) return null;
  // "AHMAD BIN ALI has transferred RM 1.00 to you." → money in from AHMAD BIN ALI
  const inFrom = t.match(/^(?:[A-Za-z0-9 ]+?:\s*)?(.+?)\s+has transferred\s+RM\s?([\d,]+\.\d{2})\s+to you/i);
  if (inFrom) return { amount: toNum(inFrom[2]), dir: "in", merchant: clean(inFrom[1]), account: "", date: dateFrom(t, now), bank: /tng|touch/i.test(t) ? "TnG eWallet" : "Maybank", raw: t };
  for (const p of PARSERS) if (p.test.test(t)) { const r = p.parse(t, now); if (r && r.amount > 0) return { ...r, bank: p.bank, raw: t }; }
  return null;
}

// "/cash 12 nasi lemak" or "12.50 teh ais" → quick manual entry
function parseQuick(text, now = new Date()) {
  const m = String(text || "").trim().match(/^(?:\/cash\s+)?(?:rm\s?)?(\d+(?:[.,]\d{1,2})?)\s+(.+)$/i);
  if (!m) return null;
  return { amount: toNum(m[1]), dir: "out", merchant: clean(m[2]), account: "cash", date: now, bank: "Cash", raw: text };
}

module.exports = { parseNotification, parseQuick };

if (require.main === module && process.argv.includes("--test")) {
  const now = new Date(2026, 11, 21);
  const samples = [
    "Maybank: RM45.90 was charged on your card ending 1234 at TEALIVE SETIA ALAM on 21/12/26 10:15. Not you? Call 1300886688",
    "MAE: Payment of RM12.00 to NASI KANDAR PELITA on 20/12/26 via DuitNow QR is successful.",
    "Maybank2u: RM1,500.00 credited to acct 1234 from HG SERVICES SDN BHD on 19/12/26. Salary.",
    "CIMB: RM 23.50 was debited from acct ending 5678 at SHOPEE MALAYSIA on 21/12. Call 1300880900 if not you.",
    "Touch 'n Go eWallet: You have paid RM 5.00 to KFC SETIA CITY. Your balance is RM 20.00.",
    "TNG eWallet: Reload of RM 50.00 successful. Balance RM 70.00.",
    "GrabPay: You paid RM 15.20 to Grab Ride on 21 Dec 2026.",
    "Public Bank: RM88.00 purchase at PETRONAS SG BULOH with card ending 9999 on 18/12/26.",
    "Your TNB bill RM 142.30 is paid to TENAGA NASIONAL on 15/12/2026.",
    "/cash 12 nasi lemak",
    "FAZRIQUE ISYRAF BIN ABU B has transferred RM 1.00 to you. Tap here to check the transaction details. text",
    "You've transferred RM 1.00 to FAZRIQUE ISYRAF BIN ABU BAKAR's TOUCH N GO eWALLET account ending ****0795. REF: 619603238M text",
    "MAE: Transfer of RM 50.00 to ALI BIN AHMAD via DuitNow is successful. Ref 12345",
    "TNG eWallet: You have received RM 1.00 from FAZRIQUE ISYRAF. Your balance is RM 21.00.",
    "RM0.00 Maybank: Payment of RM12.00 via DuitNow QR to ABC ENTERPRISE on 24/12/26 10:15 is successful. Avail bal RM1,234.56",
    "RM0 Maybank2u: Fund transfer of RM100.00 to AHMAD BIN ALI on 24/12/26 is successful. Ref 1234567",
    "RM0.00 Maybank: RM1,000.00 credited into your acct ending 1234 from DUITNOW AHMAD ALI on 24/12/26 09:01. Avail bal RM2,234.56",
    "RM0.00 Maybank: RM45.90 spent on your card ending 1234 at TEALIVE SETIA ALAM on 24/12/26 10:15. Not you? Call 1300886688"
  ];
  for (const s of samples) {
    const r = parseNotification(s, now) || parseQuick(s, now);
    console.log(r ? `${r.bank.padEnd(12)} ${r.dir.padEnd(3)} RM${String(r.amount).padStart(8)}  ${r.date.toISOString().slice(0,10)}  ${r.merchant}` : "NO PARSE: " + s);
  }
}
