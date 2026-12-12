// נויה במתנה – אתר בחירת מתנות לעובדים (גרסה אמיתית).
// Storage: the builder's own Vercel Blob store, under gift/. Every campaign lives under a secret folder
// (gift/c/<id>.<secret>/), and everything personal in it (employees, orders) is AES-GCM encrypted with a key
// derived from the server's secret, so a leaked address shows nothing.
//
// Employees (cookie noya_gift, signed):
//   GET  ?a=pub&c=<slug>              → the campaign's public page data + catalogue with live stock
//   POST ?a=login {c, emp, pin}       → signs in → {name, budget, order, hearts}
//   GET  ?a=me&c=<slug>               → same, from the cookie
//   POST ?a=order {c, items, donateRest, ship}  → saves / replaces the employee's choice → {no}
//   POST ?a=famlink {c}               → a view-only link for the family
//   GET  ?a=fam&c&f                   → what the family link shows (first name and hearts only)
//   POST ?a=heart {c, f|cookie, ids}  → saves the hearts
//   POST ?a=logout
// Owner (back-office session, see _auth.js), or the committee's manager link (?m=) for reading only:
//   POST ?a=create {campaign, rows, budgets}   → {slug, link, manage}
//   GET  ?a=list                               → all campaigns
//   GET  ?a=stats&c=<slug>[&m=]                → progress, top choices, who has not chosen yet
//   GET  ?a=export&c=<slug>[&m=]               → CSV of all choices (for packing and shipping)
//   POST ?a=status {c, status: draft|open|closed}
import { put, list } from "@vercel/blob";
import { blobHost, readCatalog } from "./catalog.js";
import { adminOk, sessionOk } from "./_auth.js";
import { readFile } from "node:fs/promises";
import pathMod from "node:path";
import crypto from "node:crypto";

const ENGRAVE = 8;                 // ₪ to the employee, incl. VAT (₪7 + VAT)
const COOKIE = "noya_gift";
const LOW_STOCK_HOLD = 5;
const TALLY_WHEN_BELOW = 500;     // items with less stock than this keep a running count of what the gift site took          // keep a few units back, since counts from parallel orders can lag a little
const secretBase = () => process.env.GIFT_KEY || process.env.OFFICE_KEY || process.env.BLOB_READ_WRITE_TOKEN || "";
const keyOf = tag => crypto.createHash("sha256").update("noya-gift-v1:" + tag + ":" + secretBase()).digest();
const hmac = (tag, s) => crypto.createHmac("sha256", keyOf(tag)).update(String(s)).digest("base64url");

/* ---------- encryption ---------- */
function seal(obj) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", keyOf("data"), iv);
  const body = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]);
  return "g1:" + Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}
function open(txt) {
  if (!txt || !txt.startsWith("g1:")) return null;
  const b = Buffer.from(txt.slice(3), "base64"), d = crypto.createDecipheriv("aes-256-gcm", keyOf("data"), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString());
}

/* ---------- blob ---------- */
async function readText(path, fresh = 30000) {
  const host = blobHost();
  if (!host) throw new Error("no blob store");
  const r = await fetch(host + path + "?t=" + Math.floor(Date.now() / fresh), { cache: "no-store" });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("blob read " + r.status);
  return r.text();
}
async function write(path, text, extra = {}) {   // retries: Blob allows 75 writes a second on Pro, a busy minute can touch that
  for (let i = 0; ; i++) {
    try { return await put(path, text, { access: "public", contentType: "text/plain", addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60, ...extra }); }
    catch (e) { if (i >= 3) throw e; await new Promise(r => setTimeout(r, 300 * (i + 1) + Math.random() * 400)); }
  }
}
const readSealed = async (path, fresh) => open(await readText(path, fresh));

/* ---------- small caches (per server instance) ---------- */
const cache = new Map();
function cached(key, ms, fn) {   // keeps the promise, so a crowd arriving together reads the file once
  const h = cache.get(key);
  if (h && h.until > Date.now()) return h.p;
  const p = Promise.resolve().then(fn);
  cache.set(key, { p, until: Date.now() + ms });
  p.catch(() => cache.delete(key));
  return p;
}
const forget = key => cache.delete(key);

/* ---------- campaigns ---------- */
const INDEX = "gift/index.txt";
const readIndex = () => cached("index", 20000, async () => (await readSealed(INDEX, 5000)) || { list: [] });
async function findCampaign(slug) {
  slug = String(slug || "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40);
  if (!slug) return null;
  const ix = await readIndex(); const row = ix.list.find(x => x.slug === slug);
  if (!row) return null;
  const camp = await cached("camp:" + row.dir, 20000, () => readSealed(row.dir + "/campaign.txt", 10000));
  return camp ? { ...camp, dir: row.dir } : null;
}
const readEmps = camp => cached("emp:" + camp.dir, 60000, async () => (await readSealed(camp.dir + "/emp.txt", 30000)) || {});
const orderPath = (camp, e) => `${camp.dir}/o/${e}.txt`;
const heartPath = (camp, e) => `${camp.dir}/h/${e}.txt`;
/* Excel drops leading zeros (0042 → 42), so campaigns made from now on (nz) compare numbers without them */
const nz0 = (camp, v) => { const t = String(v).trim().toLowerCase(); return camp.nz && /^\d+$/.test(t) ? t.replace(/^0+(?=\d)/, "") : t; };
const empKey = (camp, emp) => hmac("emp", camp.id + ":" + nz0(camp, emp));
const pinKey = (camp, emp, pin) => hmac("pin", camp.id + ":" + nz0(camp, emp) + ":" + (camp.nz ? nz0(camp, pin) : String(pin).trim()));
const isOpen = c => c.status === "open" && (!c.close || Date.now() <= new Date(c.close + "T23:59:59+02:00").getTime());

/* ---------- catalogue and stock ---------- */
async function giftCatalog() {
  return cached("giftcat", 300000, async () => JSON.parse(await readFile(pathMod.join(process.cwd(), "gift", "catalog.json"), "utf8")));
}
const TALLY = "gift/tally.txt";   // units the gift site already took, per builder product id
async function liveStock() {
  return cached("stock", 30000, async () => {
    const [cat, tally] = await Promise.all([readCatalog().catch(() => null), readSealed(TALLY, 15000).catch(() => null)]);
    const s = {};
    if (cat) [...(cat.products || []), ...(cat.packs || [])].forEach(p => { if (p && p.id) s[p.id] = Number(p.stock) || 0; });
    const t = tally?.n || {};
    for (const id of Object.keys(t)) if (id in s) s[id] -= t[id];
    return s;
  });
}
function withStock(items, s) {
  return items.map(p => {
    const v = (p.ids || []).filter(i => i in s).map(i => s[i]);
    return v.length ? { ...p, stock: Math.max(0, Math.min(...v) - LOW_STOCK_HOLD) } : p;
  });
}
// units per builder id that one choice takes (a box takes one of each of its parts)
function unitsOf(order, by) {
  const n = {};
  for (const l of order?.items || []) { const p = by[l.id]; if (!p) continue;
    const u = p.u || Object.fromEntries((p.ids || []).map(i => [i, 1]));
    for (const [id, k] of Object.entries(u)) n[id] = (n[id] || 0) + k; }
  return n;
}
async function moveTally(add, sub) {   // best effort; the owner's "count again" fixes any drift
  const t = (await readSealed(TALLY, 1000).catch(() => null)) || { n: {} };
  for (const [id, k] of Object.entries(add)) t.n[id] = (t.n[id] || 0) + k;
  for (const [id, k] of Object.entries(sub)) t.n[id] = Math.max(0, (t.n[id] || 0) - k);
  t.at = new Date().toISOString();
  await write(TALLY, seal(t)); forget("stock");
}

/* ---------- employee session ---------- */
function signTok(obj) { const body = Buffer.from(JSON.stringify(obj)).toString("base64url"); return body + "." + hmac("tok", body); }
function readTok(t) {
  try {
    const [body, sig] = String(t || "").split(".");
    if (!body || !sig) return null;
    const good = hmac("tok", body);
    if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
    const o = JSON.parse(Buffer.from(body, "base64url").toString());
    return o.exp > Date.now() ? o : null;
  } catch (e) { return null; }
}
const cookieTok = req => (String(req.headers.cookie || "").split(";").map(x => x.trim()).find(x => x.startsWith(COOKIE + "=")) || "").slice(COOKIE.length + 1);
const setCookie = (res, v, maxAge) => res.setHeader("Set-Cookie", `${COOKIE}=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`);
function sessionFor(req, camp) { const t = readTok(cookieTok(req)); return t && t.c === camp.id && t.k === "emp" ? t.e : null; }

/* ---------- login throttling (per instance; see note in the plan) ---------- */
const fails = new Map();
function throttled(key) { const f = fails.get(key); return f && f.n >= 5 && Date.now() - f.at < 15 * 60e3; }
function failed(key) { const f = fails.get(key) || { n: 0, at: 0 }; if (Date.now() - f.at > 15 * 60e3) f.n = 0; f.n++; f.at = Date.now(); fails.set(key, f); if (fails.size > 50000) fails.clear(); }

/* ---------- helpers ---------- */
async function readBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body || "{}");
  const chunks = []; for await (const c of req) chunks.push(c);
  const s = Buffer.concat(chunks).toString(); return s ? JSON.parse(s) : {};
}
const clip = (v, n = 120) => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
const first = n => clip(n, 60).split(/\s+/)[0] || "";
/* how employees choose: "price" (budget and prices shown) or "noprice" (one gift, a pair, or an upgrade that shows only its extra) */
function normPick(x) {
  const ids = a => [...new Set((Array.isArray(a) ? a : []).map(i => clip(i, 20)).filter(Boolean))].slice(0, 200);
  if (!x || x.mode !== "noprice") return { mode: "price" };
  const up = {}; for (const [id, v] of Object.entries(x.up && typeof x.up === "object" ? x.up : {}).slice(0, 200)) { const n = Math.round(Number(v)); if (clip(id, 20) && n > 0 && n < 100000) up[clip(id, 20)] = n; }
  if (x.byBudget) return { mode: "noprice", byBudget: true, one: [], pair: [], up: {}, pay: "payroll" };
  return { mode: "noprice", one: ids(x.one), pair: ids(x.pair), up, pay: "payroll" };
}
const isNoPrice = c => c.pick?.mode === "noprice";
const isByBudget = c => isNoPrice(c) && !!c.pick.byBudget;
/* by budget: every gift in the sections; what fits the employee's budget is free, every dearer gift costs only the difference */
function empPick(camp, b, cat) {
  if (!isByBudget(camp)) return camp.pick;
  const ps = cat.filter(p => (camp.sections || []).includes(p.g) && p.price > 0 && p.stock > 0);
  const one = ps.filter(p => p.price <= b).sort((x, y) => x.price - y.price).map(p => p.id);
  const up = {}; ps.filter(p => p.price > b).sort((x, y) => x.price - y.price).forEach(p => { up[p.id] = Math.round(p.price - b); });
  return { mode: "noprice", byBudget: true, one, pair: [], up, pay: "payroll" };
}
const pubCamp = c => ({ slug: c.slug, org: c.org, orgType: c.orgType, logo: c.logo || "", sig: c.sig || "", event: c.event, close: c.close, status: c.status,
  open: isOpen(c), sections: c.sections, delivery: c.delivery, offices: c.offices || [], donateTo: c.donateTo || "", intro: c.intro || null, pick: c.pick || { mode: "price" }, fallback: c.fallback || null });
const orderNo = (camp, e) => "NG-" + parseInt(hmac("no", camp.id + e).replace(/[^0-9a-f]/gi, "").slice(0, 8) || "1", 16).toString().slice(-6).padStart(6, "0");

async function empView(camp, e, emp) {
  const [ord, h] = await Promise.all([readSealed(orderPath(camp, e), 1000).catch(() => null), readSealed(heartPath(camp, e), 1000).catch(() => null)]);
  const pick = isByBudget(camp) ? empPick(camp, emp.b, withStock(await giftCatalog(), await liveStock())) : undefined;
  return { ...(pick ? { pick } : {}), name: first(emp.n), budget: emp.b, group: emp.g, order: ord ? { no: ord.no, items: ord.items, donateRest: ord.donateRest, onlyDonate: ord.onlyDonate, ship: ord.ship, at: ord.at, tier: ord.tier || "", pay: ord.pay || null } : null, hearts: h?.ids || [] };
}

function validateOrder(body, camp, emp, cat) {
  const by = Object.fromEntries(cat.map(p => [p.id, p]));
  const onlyDonate = !!body.onlyDonate;
  const items = onlyDonate ? [] : (Array.isArray(body.items) ? body.items : []).slice(0, 20).map(l => ({ id: clip(l.id, 20), eng: by[l.id]?.engrave && l.eng ? clip(l.eng, 24) : "" }));
  if (!onlyDonate && !items.length) return { error: "לא נבחרה מתנה." };
  if (onlyDonate && !(camp.sections || []).includes("donate")) return { error: "תרומה לא פתוחה באירוע הזה." };
  for (const l of items) {
    const p = by[l.id];
    if (!p) return { error: "אחת המתנות כבר לא קיימת. כדאי לרענן את הדף." };
    if (!(camp.sections || []).includes(p.g)) return { error: `"${p.name}" לא חלק מהמבחר של האירוע הזה.` };
    if (!(p.stock > 0)) return { error: `"${p.name}" אזל במלאי. אפשר לבחור מתנה אחרת.` };
  }
  let cost = items.reduce((s, l) => s + by[l.id].price + (l.eng ? ENGRAVE : 0), 0), tier = "", pay = null;
  if (isNoPrice(camp) && !onlyDonate) {
    const P = isByBudget(camp) ? empPick(camp, emp.b, Object.values(by)) : camp.pick; tier = ["one", "pair", "up"].includes(body.tier) ? body.tier : "";
    const inTier = id => tier === "up" ? id in P.up : (P[tier] || []).includes(id);
    if (!tier || !items.every(l => inTier(l.id))) return { error: "הבחירה לא מתאימה לאפשרויות באירוע הזה. כדאי לרענן את הדף." };
    const want = tier === "pair" ? 2 : 1;
    if (items.length !== want || new Set(items.map(l => l.id)).size !== want) return { error: tier === "pair" ? "בזוג מתנות בוחרים 2 מתנות שונות." : "בוחרים מתנה אחת." };
    items.forEach(l => { l.eng = ""; }); cost = items.reduce((s, l) => s + by[l.id].price, 0);
    if (tier === "up") {
      const extra = P.up[items[0].id];
      if (body.consent !== true) return { error: `צריך לאשר את הניכוי של ${extra} ₪ מהשכר.` };
      pay = { mode: "payroll", extra, consent: new Date().toISOString() };
    }
  } else if (cost > emp.b) return { error: `הבחירה עולה ${cost} ₪, יותר מהתקציב שלך (${emp.b} ₪). אפשר להוריד משהו מהסל.` };
  const S = body.ship || {}; let ship = null;
  if (!onlyDonate) {
    const type = S.type === "office" ? "office" : "home";
    if (!(camp.delivery || {})[type]) return { error: "שיטת המשלוח הזאת לא פתוחה באירוע הזה." };
    if (type === "home") {
      ship = { type, city: clip(S.city, 60), street: clip(S.street, 80), apt: clip(S.apt, 40), phone: clip(S.phone, 20).replace(/[\s-]/g, ""), notes: clip(S.notes, 200), who: clip(S.who, 60) };
      if (!ship.city || !ship.street) return { error: "חסרה כתובת למשלוח." };
      if (!/^0\d{8,9}$/.test(ship.phone)) return { error: "מספר הטלפון לא נראה תקין." };
    } else {
      ship = { type, office: clip(S.office, 80) };
      if ((camp.offices || []).length && !camp.offices.includes(ship.office)) return { error: "צריך לבחור משרד מהרשימה." };
    }
  }
  return { items, onlyDonate, donateRest: !onlyDonate && !isNoPrice(camp) && !!body.donateRest, ship, cost, by, tier, pay };
}

/* ---------- owner: create a campaign ---------- */
function slugify(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30); }
async function createCampaign(body) {
  const c = body.campaign || {};
  const rows = Array.isArray(body.rows) ? body.rows : [];
  const budgets = body.budgets || {};
  if (!clip(c.org)) return { error: "חסר שם הארגון." };
  if (!rows.length) return { error: "חסרה רשימת עובדים." };
  if (rows.length > 20000) return { error: "עד 20,000 עובדים באירוע אחד." };
  const ix = await readSealed(INDEX, 1000) || { list: [] };
  let slug = slugify(c.slug) || "g" + crypto.randomBytes(3).toString("hex");
  if (ix.list.some(x => x.slug === slug)) slug = slug.slice(0, 24) + "-" + crypto.randomBytes(2).toString("hex");
  const id = crypto.randomBytes(8).toString("hex"), dir = `gift/c/${id}.${crypto.randomBytes(16).toString("hex")}`;
  const camp = {
    id, slug, org: clip(c.org, 80), orgType: c.orgType === "committee" ? "committee" : "company", logo: /^data:image\/(png|jpeg|webp);base64,/.test(c.logo || "") && c.logo.length < 400000 ? c.logo : "",
    sig: clip(c.sig, 120), event: clip(c.event, 80), open: clip(c.open, 10), close: clip(c.close, 10), status: "draft",
    sections: (Array.isArray(c.sections) ? c.sections : ["box", "gift", "home"]).filter(x => ["box", "gift", "home", "donate"].includes(x)),
    delivery: { home: c.delivery?.home !== false, office: !!c.delivery?.office }, offices: (c.offices || []).map(x => clip(x, 80)).filter(Boolean).slice(0, 50),
    donateTo: clip(c.donateTo, 80), sms: clip(c.sms, 600), contact: { name: clip(c.contact?.name, 60), email: okMail(c.contact?.email) ? clip(c.contact.email, 120) : "" }, remindDays: Math.max(0, Math.min(14, Number(c.remindDays ?? 3) || 0)), intro: c.intro && c.intro.on ? { on: true, text: clip(c.intro.text, 40) || "חג שמח." } : null, pick: normPick(c.pick), mgr: crypto.randomBytes(12).toString("base64url"), created: new Date().toISOString(), nz: true
  };
  const emps = {}, groups = {}; let dup = 0, bad = 0;
  for (const r of rows) {
    const emp = clip(r.emp, 30), pin = clip(r.code, 12), grp = clip(r.grp, 40) || "עובדים";
    const b = Number(r.budget) > 0 ? Math.round(Number(r.budget)) : Math.round(Number(budgets[grp]) || 0);
    if (!emp || !pin || !(b > 0)) { bad++; continue; }
    const e = empKey(camp, emp);
    if (emps[e]) { dup++; continue; }
    emps[e] = { n: clip(r.name, 60), g: grp, b, p: pinKey(camp, emp, pin), ph: clip(r.phone, 20).replace(/[\s-]/g, ""), x: emp };
    groups[grp] = (groups[grp] || 0) + 1;
  }
  if (!Object.keys(emps).length) return { error: "אף שורה ברשימה לא שלמה (צריך מספר עובד, קוד ותקציב)." };
  { // default gift for whoever doesn't choose by closing: one per group, sent to the office
    const cat = await giftCatalog(), byId = Object.fromEntries(cat.map(p => [p.id, p])), fb = {};
    for (const [g, id0] of Object.entries(c.fallback && typeof c.fallback.by === "object" ? c.fallback.by : {}).slice(0, 100)) {
      const id = clip(id0, 20), p = byId[id], grp = clip(g, 40);
      if (!p || !camp.sections.includes(p.g) || !groups[grp]) continue;
      if ((!isNoPrice(camp) || isByBudget(camp)) && Object.values(emps).some(x => x.g === grp && x.b < p.price)) return { error: `מתנת ברירת המחדל של ${grp} יקרה מהתקציב שלה.` };
      fb[grp] = id;
    }
    camp.fallback = Object.keys(fb).length ? { by: fb } : null;
    if (camp.fallback && !camp.offices.length) return { error: "למתנת ברירת המחדל צריך כתובת משרד." };
  }
  if (!isNoPrice(camp) || isByBudget(camp)) { // a budget that fits no gift leaves those employees stuck
    const ps = (await giftCatalog()).filter(p => camp.sections.includes(p.g) && p.price > 0).map(p => p.price);
    const mn = ps.length ? Math.min(...ps) : 0;
    const low = [...new Set(Object.values(emps).filter(x => x.b < mn).map(x => x.g))];
    if (mn && low.length) return { error: `אין אף מתנה בתקציב של ${low.join(", ")}. המתנה הזולה עולה ${mn} ₪. אפשר להעלות את התקציב${isByBudget(camp) ? "" : `, או לבחור "בלי מחירים"`}.` };
  }
  await write(dir + "/emp.txt", seal(emps));
  await write(dir + "/campaign.txt", seal(camp));
  ix.list.push({ slug, dir, org: camp.org, event: camp.event, created: camp.created });
  await write(INDEX, seal(ix)); forget("index");
  return { ok: true, slug, mgr: camp.mgr, count: Object.keys(emps).length, groups, dup, bad };
}

/* ---------- owner / committee: progress ---------- */
async function allOrders(camp) {
  const out = []; let cursor;
  do {
    const r = await list({ prefix: camp.dir + "/o/", cursor, limit: 1000 });
    for (const b of r.blobs) out.push(b);
    cursor = r.hasMore ? r.cursor : undefined;
  } while (cursor);
  const orders = [];
  for (let i = 0; i < out.length; i += 50) {
    const part = await Promise.all(out.slice(i, i + 50).map(b => fetch(b.url + "?t=" + Date.now(), { cache: "no-store" }).then(r => r.ok ? r.text() : null).then(open).catch(() => null)));
    orders.push(...part.filter(Boolean));
  }
  return orders;
}
async function stats(camp) {
  const [emps, orders, cat] = await Promise.all([readEmps(camp), allOrders(camp), giftCatalog()]);
  const by = Object.fromEntries(cat.map(p => [p.id, p]));
  const chosen = new Set(orders.map(o => o.e));
  const groups = {};
  for (const [e, x] of Object.entries(emps)) { const g = groups[x.g] ||= { name: x.g, total: 0, chosen: 0, budget: x.b }; g.total++; if (chosen.has(e)) g.chosen++; }
  const top = {};
  for (const o of orders) { if (o.onlyDonate) top.donate = (top.donate || 0) + 1; for (const l of o.items || []) top[l.id] = (top[l.id] || 0) + 1; }
  const notChosen = Object.entries(emps).filter(([e]) => !chosen.has(e)).map(([, x]) => ({ emp: x.x, name: x.n, group: x.g, phone: x.ph }));
  // what the choices so far cost the company (prices include VAT); a donation counts at the employee's full budget, a donated remainder at what was left
  let spentGross = 0;
  for (const o of orders) { const b = emps[o.e]?.b || 0;
    if (o.onlyDonate) { spentGross += b; continue; }
    const c = (o.items || []).reduce((a, l) => a + (by[l.id]?.price || 0) + (l.eng ? ENGRAVE : 0), 0);
    spentGross += (o.donateRest ? Math.max(c, b) : c) - (o.pay?.extra || 0); }
  const ded = orders.filter(o => o.pay?.mode === "payroll" && o.pay.extra > 0).map(o => { const x = emps[o.e] || {}; return [x.x || "", x.n || "", x.g || "", (o.items || []).map(l => by[l.id]?.name || l.id).join(" + "), o.pay.extra, String(o.pay.consent || "").slice(0, 10)]; });
  const maxGross = Object.values(emps).reduce((a, x) => a + (x.b || 0), 0);
  return {
    spentGross, spentNet: Math.round(spentGross / 1.18), ded, dedSum: ded.reduce((a, r) => a + r[4], 0), maxGross, maxNet: Math.round(maxGross / 1.18),
    camp: pubCamp(camp), total: Object.keys(emps).length, chosen: chosen.size, groups: Object.values(groups),
    top: Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([id, n]) => ({ id, name: id === "donate" ? "תרומה" : by[id]?.name || id, n })),
    byDay: Object.entries(orders.reduce((m, o) => { const d = new Date(o.first || o.at || 0); if (!isNaN(d)) { const k = new Date(d.getTime() + 2 * 3600e3).toISOString().slice(0, 10); m[k] = (m[k] || 0) + 1; } return m; }, {})),
    notChosen, home: orders.filter(o => o.ship?.type === "home").length, office: orders.filter(o => o.ship?.type === "office").length, orders
  };
}
const csvCell = v => { const s = String(v ?? ""); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
async function exportCsv(camp) {
  const [emps, s, cat] = await Promise.all([readEmps(camp), stats(camp), giftCatalog()]);
  const by = Object.fromEntries(cat.map(p => [p.id, p]));
  const rows = [["מספר בחירה", "מספר עובד", "שם", "קבוצה", "מתנות", "חריטה", "תרומה", "משלוח", "עיר", "כתובת", "דירה", "טלפון", "משרד", "הערות", "תאריך"]];
  for (const o of s.orders) {
    const x = emps[o.e] || {};
    rows.push([o.no, x.x, x.n, x.g, (o.items || []).map(l => by[l.id]?.name || l.id).join(" + "), (o.items || []).filter(l => l.eng).map(l => l.eng).join(" | "),
      o.onlyDonate ? "כל התקציב" : o.donateRest ? "היתרה" : "", o.ship?.type === "office" ? "משרד" : o.ship ? "בית" : "", o.ship?.city, o.ship?.street, o.ship?.apt, o.ship?.phone, o.ship?.office, o.ship?.notes, o.at?.slice(0, 10)]);
  }
  return "﻿" + rows.map(r => r.map(csvCell).join(",")).join("\r\n");
}
async function recount() {   // exact units taken across every campaign → gift/tally.txt
  const ix = await readSealed(INDEX, 1000) || { list: [] }; const cat = await giftCatalog(); const by = Object.fromEntries(cat.map(p => [p.id, p]));
  const n = {};
  for (const row of ix.list) for (const o of await allOrders({ dir: row.dir })) for (const [id, k] of Object.entries(unitsOf(o, by))) n[id] = (n[id] || 0) + k;
  await write(TALLY, seal({ n, at: new Date().toISOString(), exact: true })); forget("stock");
  return n;
}

/* ---------- closing day: orders to suppliers, to Noya's back office, and the list of who did not choose ----------
   Settings (owner, encrypted): suppliers, which supplier sends which part of each gift, the e-mail employees write to about a
   broken or faulty product, and whether e-mails may go to suppliers and organizations at all ("live"). Until live is on, every
   e-mail goes only to the owner, with a line saying who it would have gone to, and the order to the back office is a practice order. */
const SETTINGS = "gift/settings.txt";
const readSettings = () => cached("settings", 15000, async () => ({ suppliers: [], assign: {}, help: "", live: false, ...((await readSealed(SETTINGS, 2000).catch(() => null)) || {}) }));
const okMail = s => /^[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]+$/.test(String(s || "").trim());
const ilToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
const fmtIl = d => { if (!d) return ""; const [Y, M, D] = String(d).slice(0, 10).split("-"); return `${+D}.${+M}.${Y}`; };
const OWNER_MAIL = () => process.env.NOTIFY_EMAIL || "moshe@noyaglobal.com";
const mailState = () => ({ key: !!process.env.RESEND_API_KEY, domain: !!process.env.CUSTOMER_FROM });

/* a small .xlsx writer: one right-to-left sheet, bold header, widths that fit */
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = b => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function zip(files) {   // stored (no compression): small files, and every spreadsheet program opens it
  const parts = [], dir = []; let off = 0;
  for (const [name, data] of files) {
    const n = Buffer.from(name), d = Buffer.from(data), c = crc32(d), h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(0, 8); h.writeUInt32LE(0, 10);
    h.writeUInt32LE(c, 14); h.writeUInt32LE(d.length, 18); h.writeUInt32LE(d.length, 22); h.writeUInt16LE(n.length, 26); h.writeUInt16LE(0, 28);
    const e = Buffer.alloc(46); e.writeUInt32LE(0x02014b50, 0); e.writeUInt16LE(20, 4); e.writeUInt16LE(20, 6); e.writeUInt16LE(0x0800, 8); e.writeUInt16LE(0, 10); e.writeUInt32LE(0, 12);
    e.writeUInt32LE(c, 16); e.writeUInt32LE(d.length, 20); e.writeUInt32LE(d.length, 24); e.writeUInt16LE(n.length, 28); e.writeUInt32LE(off, 42);
    parts.push(h, n, d); dir.push(e, n); off += 30 + n.length + d.length;
  }
  const cd = Buffer.concat(dir), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}
const xEsc = v => String(v ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const colName = i => { let s = ""; i++; while (i) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
function xlsx(rows, sheet = "גיליון1") {
  const w = rows[0].map((_, i) => Math.min(60, Math.max(8, ...rows.slice(0, 2000).map(r => String(r[i] ?? "").length + 2))));
  const cell = (v, r, c, h) => { const ref = colName(c) + (r + 1);
    if (typeof v === "number" && isFinite(v)) return `<c r="${ref}"${h ? ' s="1"' : ""}><v>${v}</v></c>`;
    return `<c r="${ref}" t="inlineStr"${h ? ' s="1"' : ""}><is><t xml:space="preserve">${xEsc(v)}</t></is></c>`; };
  const sh = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView rightToLeft="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${w.map((x, i) => `<col min="${i + 1}" max="${i + 1}" width="${x}" customWidth="1"/>`).join("")}</cols><sheetData>${rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => cell(v, ri, ci, ri === 0)).join("")}</row>`).join("")}</sheetData></worksheet>`;
  return zip([
    ["[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets><sheet name="${xEsc(sheet).slice(0, 31)}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
    ["xl/worksheets/sheet1.xml", sh],
    ["xl/styles.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Arial"/></font><font><b/><sz val="11"/><name val="Arial"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF3EDE4"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`]
  ]);
}

/* e-mail through Resend (the builder's own key). Until "live" is on, or while no sending domain is set, it goes only to the owner. */
const escM = v => String(v ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const mailHtml = body => `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;line-height:1.7;color:#1d1d1f">${body}<p style="color:#6e6e73;font-size:13px;margin-top:22px">נויה במתנה · 054-3219070</p></div>`;
async function sendMail({ to, subject, html, files = [], outside }) {
  const key = process.env.RESEND_API_KEY; if (!key) return { ok: false, error: "חסר RESEND_API_KEY" };
  const s = await readSettings(), real = outside && s.live && !!process.env.CUSTOMER_FROM && okMail(to);
  const dest = outside ? (real ? to : OWNER_MAIL()) : OWNER_MAIL();
  const note = outside && !real ? `<p style="background:#fff4dc;border:1px solid #c9a24f;padding:8px 10px;border-radius:8px"><b>בדיקה: המייל הזה נשלח רק אליך.</b> כשהשליחה תופעל, הוא ייצא ל־${escM(to || "(חסר מייל)")}.</p>` : "";
  const from = outside && real ? process.env.CUSTOMER_FROM : (process.env.NOTIFY_FROM || "נויה במתנה <onboarding@resend.dev>");
  try {
    const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [dest], ...(real ? { reply_to: OWNER_MAIL() } : {}), subject: (outside && !real ? "[בדיקה] " : "") + subject, html: mailHtml(note + html),
        attachments: files.map(f => ({ filename: f.name, content: Buffer.from(f.data).toString("base64") })) }) });
    const j = await r.json().catch(() => ({}));
    return r.ok ? { ok: true, real, to: dest } : { ok: false, error: j.message || "status " + r.status };
  } catch (e) { return { ok: false, error: String(e.message || e) }; }
}

/* who sends what: each part of a gift is Noya's unless a supplier is set for it */
function splitItem(p, s) {
  const a = s.assign?.[p.id] || {}, parts = p.parts?.length ? p.parts : [p.name], out = { noya: [], sup: {} };
  parts.forEach((t, i) => { const sid = a.all || a[i]; if (sid && s.suppliers.some(x => x.id === sid)) (out.sup[sid] ||= []).push(t); else out.noya.push(t); });
  return out;
}
const shipCols = (o, x) => o.ship?.type === "office" ? [x.n, x.ph || "", "", "", "", "", "", "איסוף מהמשרד", o.ship.office || ""]
  : [x.n, o.ship?.phone || x.ph || "", o.ship?.city || "", o.ship?.street || "", o.ship?.apt || "", o.ship?.who || "", o.ship?.notes || "", "עד הבית", ""];
const SHIP_HEAD = ["שם העובד", "טלפון", "עיר", "רחוב ומספר", "דירה / קומה", "מקבל אחר", "הערות למשלוח", "משלוח", "משרד"];

async function buildClose(camp) {
  const [emps, orders, cat, s] = await Promise.all([readEmps(camp), allOrders(camp), giftCatalog(), readSettings()]);
  const by = Object.fromEntries(cat.map(p => [p.id, p])), supOf = Object.fromEntries(s.suppliers.map(x => [x.id, x]));
  const sup = {}, noyaRows = [], all = [], noyaCount = {};
  const chosen = new Set(orders.map(o => o.e)), fbBy = camp.fallback?.by || {};
  const fbOrders = Object.entries(emps).filter(([e, x]) => !chosen.has(e) && by[fbBy[x.g]])
    .map(([e, x]) => ({ e, no: orderNo(camp, e), items: [{ id: fbBy[x.g], eng: "" }], ship: { type: "office", office: (camp.offices || [])[0] || "" }, fallback: true }));
  for (const o of [...orders, ...fbOrders].sort((a, b) => String(a.no).localeCompare(String(b.no)))) {
    const x = emps[o.e] || {};
    if (o.onlyDonate) { all.push([o.no, x.x || "", x.n || "", "", "", "", "", "", "", "", "", "", "", "", "", "כל התקציב לתרומה"]); continue; }
    // one delivery per employee: everything one sender ships to this employee goes on one row
    const nd = { o, x, gifts: [], parts: [], eng: [], boxes: 0, gross: 0, mixed: false }, sd = {};
    for (const l of o.items || []) {
      const p = by[l.id]; if (!p) continue;
      const sp = splitItem(p, s), supNames = Object.keys(sp.sup).map(id => supOf[id]?.name).join(", ");
      for (const [sid, parts] of Object.entries(sp.sup)) {
        const g = sup[sid] ||= { rows: [], count: {} }, d = sd[sid] ||= { gifts: [], parts: [], eng: [] };
        d.gifts.push(p.name); d.parts.push(parts.join(" + ")); if (l.eng) d.eng.push(l.eng); g.count[p.name] = (g.count[p.name] || 0) + 1;
      }
      if (sp.noya.length) { nd.gifts.push(p.name); nd.parts.push(sp.noya.join(" + ")); if (l.eng) nd.eng.push(l.eng); nd.boxes++; nd.gross += p.price || 0; if (supNames) nd.mixed = true; noyaCount[p.id] = (noyaCount[p.id] || 0) + 1; }
      all.push([o.no, x.x || "", ...shipCols(o, x), p.name, sp.noya.length ? (supNames ? sp.noya.join(" + ") : "הכול") : "", supNames ? Object.entries(sp.sup).map(([id, t]) => `${supOf[id]?.name}: ${t.join(" + ")}`).join(" | ") : "", l.eng || "", o.donateRest ? "היתרה לתרומה" : "", o.pay?.extra ? `${o.pay.extra} ₪ בניכוי מהשכר` : "", o.fallback ? "לא בחר, מתנת ברירת מחדל" : ""]);
    }
    if (nd.boxes) noyaRows.push(nd);
    for (const [sid, d] of Object.entries(sd)) sup[sid].rows.push([o.no, ...shipCols(o, x), d.gifts.join(" + "), d.parts.join(" | "), d.eng.join(" | "), d.gifts.length]);
  }
  const notChosen = Object.entries(emps).filter(([e]) => !chosen.has(e)).map(([, x]) => [x.x, x.n, x.g, x.ph || "", by[fbBy[x.g]] ? by[fbBy[x.g]].name + ", למשרד" : ""]);
  const ded = orders.filter(o => o.pay?.mode === "payroll" && o.pay.extra > 0).map(o => { const x = emps[o.e] || {}; return [x.x || "", x.n || "", x.g || "", (o.items || []).map(l => by[l.id]?.name || l.id).join(" + "), o.pay.extra, String(o.pay.consent || "").slice(0, 10)]; });
  const billGross = [...orders, ...fbOrders].filter(o => !o.onlyDonate).reduce((a, o) => a + (o.items || []).reduce((t, l) => t + (by[l.id]?.price || 0), 0), 0);
  return { s, by, supOf, sup, noyaRows, noyaCount, all, notChosen, ded, billGross, fallback: fbOrders.length, total: Object.keys(emps).length, chosen: chosen.size, orders: orders.length };
}
const FILES = {
  sup: (b, sid) => xlsx([["מספר בחירה", ...SHIP_HEAD, "מתנה", "מה הספק שולח", "חריטה", "כמות"], ...b.sup[sid].rows], "הזמנה"),
  noya: b => xlsx([["מספר בחירה", ...SHIP_HEAD, "מתנה", "פריטים מנויה", "חריטה", "כמות מארזים"], ...b.noyaRows.map(r => [r.o.no, ...shipCols(r.o, r.x), r.gifts.join(" + "), r.parts.join(" | "), r.eng.join(" | "), r.boxes])], "נויה"),
  all: b => xlsx([["מספר בחירה", "מספר עובד", ...SHIP_HEAD, "מתנה", "נויה שולחת", "ספק שולח", "חריטה", "תרומה", "תוספת שדרוג", "הערה"], ...b.all], "כל הבחירות"),
  not: b => xlsx([["מספר עובד", "שם", "קבוצה", "נייד", "מתנת ברירת מחדל"], ...b.notChosen], "לא בחרו"),
  ded: b => xlsx([["מספר עובד", "שם", "קבוצה", "מתנה", "סכום לניכוי (₪, כולל מע״מ)", "העובד אישר בתאריך"], ...b.ded], "ניכויים")
};
const fileName = (camp, k, sname) => `${{ sup: "הזמנה-" + (sname || "ספק"), noya: "משלוחים-מנויה", all: "כל-הבחירות", not: "לא-בחרו", ded: "ניכויים-מהשכר" }[k]}-${camp.slug}.xlsx`.replace(/[\\/:*?"<>|\s]+/g, "-");
const countLines = c => Object.entries(c).map(([n, k]) => `<li>${escM(n)}: <b>${k.toLocaleString("he-IL")}</b></li>`).join("");

// the order to Noya's own back office: one order, one box type per gift, every address in the attached file
async function noyaOrder(camp, b, base, test) {
  if (!b.noyaRows.length) return { ok: true, skipped: true };
  let builder = null; try { builder = await readCatalog(); } catch (e) {}
  const prod = Object.fromEntries((builder?.products || []).map(p => [p.id, p])), pack = Object.fromEntries((builder?.packs || []).map(p => [p.id, p]));
  const types = Object.entries(b.noyaCount).map(([id, n]) => { const p = b.by[id], u = p.u || Object.fromEntries((p.ids || []).map(i => [i, 1]));
    const pk = Object.keys(u).find(i => pack[i]);
    return { name: p.name, boxes: n, perBox: Math.round(p.price / 1.18 * 100) / 100, items: Object.entries(u).filter(([i]) => i !== pk).map(([i, q]) => [i, prod[i]?.name || i, q, 0]),
      pack: pk ? { id: pk, name: pack[pk].name || pk, price: 0 } : null }; });
  const boxes = types.reduce((a, t) => a + t.boxes, 0), office = b.noyaRows.filter(r => r.o.ship?.type === "office").length;
  const gross = b.noyaRows.reduce((a, r) => a + r.gross, 0), dlvs = b.noyaRows.length;
  const ref = (test ? "NOYA-GT-" : "NOYA-G-") + String(camp.slug).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12) + (test ? "-" + crypto.randomBytes(2).toString("hex").toUpperCase() : "");
  const file = `${base}/api/gift?a=outfile&c=${encodeURIComponent(camp.slug)}&f=noya`;
  const o = { ref, via: "gift", ...(test ? { test: true } : {}), customer: { name: camp.contact?.name || "", org: camp.org }, types, items: types.flatMap(t => t.items), pack: null, boxes,
    perBox: Math.round(gross / 1.18 / (boxes || 1) * 100) / 100, total: gross, totalNet: Math.round(gross / 1.18 * 100) / 100,
    dlv: { mode: "indiv", name: `משלוח עד הבית לכל עובד · ${dlvs - office} כתובות${office ? ` · ${office} לאיסוף מהמשרד` : ""}`, total: 0, files: [{ name: fileName(camp, "noya"), url: file, count: dlvs }] },
    date: "", notes: [`אתר מתנות לעובדים: ${camp.org} · ${camp.event}`, `הבחירה נסגרה ב־${fmtIl(camp.close)}. המחיר כולל מע״מ, משלוח ו־₪18 לארוחה חמה.`, b.noyaRows.some(r => r.mixed) ? "יש מארזים משולבים: חלק מהפריטים יוצאים מהספק." : ""].filter(Boolean).join("\n"),
    text: `אתר מתנות · ${camp.org} · ${camp.event}\n` + types.map(t => `${t.name}: ${t.boxes} מארזים`).join("\n") + `\nהכתובות בקובץ המצורף.` };
  try { const r = await fetch(base + "/api/office?a=inbox", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(o) });
    return r.ok ? { ok: true, ref, boxes, dlvs } : { ok: false, ref, error: "status " + r.status }; } catch (e) { return { ok: false, ref, error: String(e.message || e) }; }
}

async function saveCamp(camp, patch) {
  const { dir, ...rest } = camp; const cur = (await readSealed(dir + "/campaign.txt", 1000)) || rest;
  const next = { ...cur, ...patch }; await write(dir + "/campaign.txt", seal(next)); forget("camp:" + dir); return { ...next, dir };
}
async function saveOut(camp, k, data) { await write(`${camp.dir}/out/${k}.txt`, seal({ b64: Buffer.from(data).toString("base64") })); }

// closes the event and sends everything. Suppliers that already got the order are not sent again unless `again`.
async function closeOut(camp, { base, again = false } = {}) {
  const s = await readSettings(), test = !(s.live && !!process.env.CUSTOMER_FROM);
  const prev = again ? {} : (camp.out || {}), b = await buildClose(camp);
  if (camp.status !== "closed") camp = await saveCamp(camp, { status: "closed" });
  const out = { at: new Date().toISOString(), test, sup: [], chosen: b.chosen, total: b.total, orders: b.orders };
  const head = `<p>${escM(camp.org)} · ${escM(camp.event)}</p>`;
  const files = { all: FILES.all(b), not: FILES.not(b), noya: FILES.noya(b) };
  await Promise.all(Object.entries(files).map(([k, d]) => saveOut(camp, k, d)));
  for (const [sid, g] of Object.entries(b.sup)) {
    const sp = b.supOf[sid], data = FILES.sup(b, sid), was = (prev.sup || []).find(x => x.id === sid && x.ok);
    await saveOut(camp, "sup-" + sid, data);
    if (was) { out.sup.push(was); continue; }
    const r = await sendMail({ outside: true, to: sp.email, subject: `הזמנה מנויה במתנה · ${camp.org} · ${g.rows.length.toLocaleString("he-IL")} משלוחים`,
      html: `<p>שלום ${escM(sp.contact || sp.name)},</p><p>מצורפת הזמנה מנויה במתנה: <b>${g.rows.length.toLocaleString("he-IL")} משלוחים</b> לעובדי ${escM(camp.org)}.</p><ul>${countLines(g.count)}</ul><p>בקובץ יש שורה לכל משלוח, עם שם העובד, טלפון, כתובת ומה לשלוח. כל משלוח יוצא ישירות לעובד, עד הבית, אלא אם כתוב איסוף מהמשרד.</p><p>על כל שאלה אפשר לענות למייל הזה.</p><p>תודה,<br>משה, נויה במתנה</p>`,
      files: [{ name: fileName(camp, "sup", sp.name), data }] });
    out.sup.push({ id: sid, name: sp.name, n: g.rows.length, ok: r.ok, real: !!r.real, error: r.error || "" });
  }
  out.noya = { n: b.noyaRows.length, ...(prev.noya?.ok && !again ? prev.noya : await noyaOrder(camp, b, base, test)) };
  // the organization: who did not choose (only if someone did not)
  out.org = prev.org?.ok && !again ? prev.org : !b.notChosen.length ? { ok: true, none: true } : !okMail(camp.contact?.email) ? { ok: false, error: "אין מייל של איש קשר בארגון" }
    : await sendMail({ outside: true, to: camp.contact.email, subject: `${camp.event}: הבחירה נסגרה, ${b.notChosen.length.toLocaleString("he-IL")} עובדים לא בחרו`,
      html: `<p>שלום${camp.contact.name ? " " + escM(camp.contact.name) : ""},</p><p>הבחירה במתנות של ${escM(camp.org)} נסגרה ב־${fmtIl(camp.close)}.</p><p><b>${b.chosen.toLocaleString("he-IL")}</b> מתוך <b>${b.total.toLocaleString("he-IL")}</b> עובדים בחרו מתנה. מצורפת רשימת <b>${b.notChosen.length.toLocaleString("he-IL")}</b> העובדים שלא בחרו.</p>${b.fallback ? `<p><b>${b.fallback.toLocaleString("he-IL")}</b> מהם יקבלו את מתנת ברירת המחדל שבחרתם, למשרד: ${escM((camp.offices || [])[0] || "")}. ברשימה מופיע מה כל אחד מקבל.</p>` : ""}<p>המתנות של מי שבחר כבר בדרך לאריזה ולמשלוח.</p><p>תודה,<br>נויה במתנה</p>`,
      files: [{ name: fileName(camp, "not"), data: files.not }] });
  // payslip deductions for upgrades: the organization deducts them itself
  out.ded = !b.ded.length ? { ok: true, none: true } : prev.ded?.ok && !again ? prev.ded : !okMail(camp.contact?.email) ? { ok: false, error: "אין מייל של איש קשר בארגון" }
    : await sendMail({ outside: true, to: camp.contact.email, subject: `${camp.event}: ניכויים מהשכר על שדרוג מתנה (${b.ded.length === 1 ? "עובד אחד" : b.ded.length.toLocaleString("he-IL") + " עובדים"})`,
      html: `<p>שלום${camp.contact.name ? " " + escM(camp.contact.name) : ""},</p><p>${b.ded.length === 1 ? "עובד אחד" : b.ded.length.toLocaleString("he-IL") + " עובדים"} בחרו מתנה משודרגת ואישרו ניכוי של התוספת מהשכר, בסך הכול <b>${b.ded.reduce((a, r) => a + r[4], 0).toLocaleString("he-IL")} ₪</b>.</p><p>התוספות נכללות בחשבון שנשלח אליכם על ההזמנה. מצורף קובץ עם מספר העובד, הסכום ותאריך האישור של כל עובד, כדי לנכות מהתלוש.</p><p>תודה,<br>נויה במתנה</p>`,
      files: [{ name: fileName(camp, "ded"), data: FILES.ded(b) }] });
  // the owner: what went where
  const supTxt = out.sup.map(x => `<li>${escM(x.name)}: ${x.n.toLocaleString("he-IL")} משלוחים · ${x.ok ? (x.real ? "✓ עבר לספק" : "✓ נשלח אליך בלבד (בדיקה)") : "✗ לא נשלח: " + escM(x.error)}</li>`).join("");
  out.owner = await sendMail({ subject: `${test ? "🧪 בדיקה · " : ""}נסגרה הבחירה: ${camp.org} · ${camp.event}`,
    html: `<p style="font-size:17px"><b>נסגרה הבחירה באתר המתנות</b></p>${head}<p>${b.chosen.toLocaleString("he-IL")} מתוך ${b.total.toLocaleString("he-IL")} עובדים בחרו.</p>
      ${out.sup.length ? `<p><b>הזמנות לספקים:</b></p><ul>${supTxt}</ul>` : ""}
      <p><b>המשלוחים מנויה:</b> ${b.noyaRows.length.toLocaleString("he-IL")} ${out.noya.ok ? (out.noya.skipped ? "" : `· נכנסו לניהול כהזמנה ${escM(out.noya.ref)}${test ? " (הזמנת תרגול)" : ""}, ממתינה לאישור שלך`) : "· ✗ לא נכנסו לניהול: " + escM(out.noya.error)}</p>
      ${b.ded.length ? `<p><b>ניכויים מהשכר על שדרוג:</b> ${b.ded.length === 1 ? "עובד אחד" : b.ded.length.toLocaleString("he-IL") + " עובדים"}, ${b.ded.reduce((a, r) => a + r[4], 0).toLocaleString("he-IL")} ₪ ${out.ded.ok ? (out.ded.real ? "· הדוח נשלח לארגון" : "· הדוח נשלח אליך בלבד (בדיקה)") : "· ✗ לא נשלח לארגון: " + escM(out.ded.error || "")}</p>` : ""}
      ${b.ded.length ? `<p><b>לחיוב החברה:</b> כל המתנות שנבחרו ${b.billGross.toLocaleString("he-IL")} ₪ כולל מע״מ. מתוך הסכום הזה, תוספות שדרוג של ${b.ded.reduce((a, r) => a + r[4], 0).toLocaleString("he-IL")} ₪ שהחברה מנכה מהתלוש של העובדים.</p>` : ""}
      <p><b>מי שלא בחר:</b> ${b.notChosen.length.toLocaleString("he-IL")}${b.fallback ? ` (${b.fallback.toLocaleString("he-IL")} מקבלים מתנת ברירת מחדל למשרד)` : ""} ${b.notChosen.length ? (out.org.ok ? (out.org.real ? "· הרשימה נשלחה לארגון" : "· הרשימה נשלחה אליך בלבד (בדיקה)") : "· ✗ לא נשלחה לארגון: " + escM(out.org.error)) : ""}</p>
      ${test ? `<p style="background:#fff4dc;border:1px solid #c9a24f;padding:8px 10px;border-radius:8px">השליחה לספקים ולארגונים עוד לא מופעלת, אז שום מייל לא יצא אליהם. מפעילים אותה בבונה ← אתרי מתנות לעובדים ← ספקים ושליחה.</p>` : ""}
      <p>הקבצים מצורפים.</p>`,
    files: [{ name: fileName(camp, "all"), data: files.all }, ...(b.ded.length ? [{ name: fileName(camp, "ded"), data: FILES.ded(b) }] : []), { name: fileName(camp, "noya"), data: files.noya }, ...Object.keys(b.sup).map(sid => ({ name: fileName(camp, "sup", b.supOf[sid].name), data: FILES.sup(b, sid) })), ...(b.notChosen.length ? [{ name: fileName(camp, "not"), data: files.not }] : [])] });
  camp = await saveCamp(camp, { out });
  return out;
}

// a few days before closing: the organization gets the list of who has not chosen yet
async function remindOrg(camp) {
  const b = await buildClose(camp); if (!b.notChosen.length) return { ok: true, none: true };
  if (!okMail(camp.contact?.email)) return { ok: false, error: "אין מייל של איש קשר בארגון" };
  return sendMail({ outside: true, to: camp.contact.email, subject: `${camp.event}: עוד ${b.notChosen.length.toLocaleString("he-IL")} עובדים לא בחרו מתנה`,
    html: `<p>שלום${camp.contact.name ? " " + escM(camp.contact.name) : ""},</p><p>הבחירה במתנות של ${escM(camp.org)} נסגרת ב־<b>${fmtIl(camp.close)}</b>.</p><p>עד עכשיו בחרו <b>${b.chosen.toLocaleString("he-IL")}</b> מתוך <b>${b.total.toLocaleString("he-IL")}</b> עובדים. מצורפת רשימת <b>${b.notChosen.length.toLocaleString("he-IL")}</b> העובדים שעוד לא בחרו, כדי שתוכלו להזכיר להם.</p>${camp.fallback ? "<p>מי שלא יבחר עד הסגירה יקבל את מתנת ברירת המחדל למשרד.</p>" : ""}<p>תודה,<br>נויה במתנה</p>`,
    files: [{ name: fileName(camp, "not"), data: FILES.not(b) }] });
}

// the daily run: reminders, and closing every event whose last day has passed
async function tick(base) {
  const ix = await readSealed(INDEX, 1000) || { list: [] }, today = ilToday(), done = [];
  for (const row of ix.list) {
    try {
      let camp = await readSealed(row.dir + "/campaign.txt", 1000); if (!camp) continue; camp = { ...camp, dir: row.dir };
      if (camp.status === "draft" || !camp.close || camp.out) continue;
      if (today > camp.close) { const o = await closeOut(camp, { base }); done.push({ slug: camp.slug, closed: true, sup: o.sup.length }); continue; }
      const rd = camp.remindDays ?? 3, left = Math.round((new Date(camp.close + "T12:00Z") - new Date(today + "T12:00Z")) / 864e5);
      if (camp.status === "open" && rd > 0 && left === rd && camp.reminded !== today && okMail(camp.contact?.email)) {
        const r = await remindOrg(camp); await saveCamp(camp, { reminded: today, remindRes: { at: new Date().toISOString(), ok: r.ok, real: !!r.real, error: r.error || "" } }); done.push({ slug: camp.slug, reminded: r.ok });
      }
    } catch (e) { console.error("gift tick", row.slug, e); done.push({ slug: row.slug, error: String(e.message || e) }); }
  }
  return done;
}
const baseOf = req => "https://" + String(req.headers["x-forwarded-host"] || req.headers.host || "build.noyaglobal.com").split(",")[0].trim();

/* ---------- handler ---------- */
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  const a = String(req.query?.a || "");
  try {
    const body = req.method === "POST" ? await readBody(req) : {};
    const slug = req.query?.c || body.c;

    if (a === "pub" && req.method === "GET") {
      const camp = await findCampaign(slug);
      if (!camp || camp.status === "draft" && !sessionOk(req)) { res.status(404).json({ error: "לא מצאנו את האירוע. כדאי לבדוק את הקישור מההודעה." }); return; }
      const cat = withStock(await giftCatalog(), await liveStock());
      if (camp.status !== "draft") res.setHeader("Cache-Control", "public, max-age=0, s-maxage=30, stale-while-revalidate=120");
      const help = (await readSettings().catch(() => ({}))).help || "";
      res.status(200).json({ camp: pubCamp(camp), catalog: cat.filter(p => (camp.sections || []).includes(p.g)), engrave: ENGRAVE, help });
      return;
    }

    if (a === "login" && req.method === "POST") {
      const camp = await findCampaign(slug);
      if (!camp || camp.status === "draft" && !sessionOk(req)) { res.status(404).json({ error: "לא מצאנו את האירוע." }); return; }
      const emp = clip(body.emp, 30), pin = clip(body.pin, 12);
      if (!emp || !pin) { res.status(400).json({ error: "צריך למלא את שני השדות." }); return; }
      const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
      const e = empKey(camp, emp);
      if (throttled("e:" + e) || throttled("ip:" + ip)) { res.status(429).json({ error: "יותר מדי ניסיונות. אפשר לנסות שוב בעוד רבע שעה." }); return; }
      const emps = await readEmps(camp), x = emps[e];
      const good = x && x.p.length === pinKey(camp, emp, pin).length && crypto.timingSafeEqual(Buffer.from(x.p), Buffer.from(pinKey(camp, emp, pin)));
      if (!good) { failed("e:" + e); failed("ip:" + ip); await new Promise(r => setTimeout(r, 700)); res.status(401).json({ error: "לא מצאנו את הפרטים. כדאי לבדוק את מספר העובד בתלוש." }); return; }
      setCookie(res, signTok({ k: "emp", c: camp.id, e, exp: Date.now() + 12 * 3600e3 }), 12 * 3600);
      res.status(200).json({ ok: true, ...(await empView(camp, e, x)) });
      return;
    }

    if (a === "me") {
      const camp = await findCampaign(slug); const e = camp && sessionFor(req, camp);
      const x = e && (await readEmps(camp))[e];
      if (!x) { res.status(200).json({ ok: false }); return; }
      res.status(200).json({ ok: true, ...(await empView(camp, e, x)) });
      return;
    }

    if (a === "logout") { setCookie(res, "", 0); res.status(200).json({ ok: true }); return; }

    if (a === "order" && req.method === "POST") {
      const camp = await findCampaign(slug); const e = camp && sessionFor(req, camp);
      if (!e) { res.status(401).json({ error: "צריך להיכנס מחדש." }); return; }
      if (!isOpen(camp)) { res.status(409).json({ error: "הבחירה באירוע הזה כבר נסגרה." }); return; }
      const x = (await readEmps(camp))[e];
      if (!x) { res.status(401).json({ error: "צריך להיכנס מחדש." }); return; }
      const stock = await liveStock(), cat = withStock(await giftCatalog(), stock);
      const v = validateOrder(body, camp, x, cat);
      if (v.error) { res.status(400).json({ error: v.error }); return; }
      const prev = await readSealed(orderPath(camp, e), 1000).catch(() => null);
      const no = prev?.no || orderNo(camp, e);
      const ord = { no, e, items: v.items, onlyDonate: v.onlyDonate, donateRest: v.donateRest, ship: v.ship, cost: v.cost, budget: x.b, ...(v.tier ? { tier: v.tier } : {}), ...(v.pay ? { pay: v.pay } : {}), at: new Date().toISOString(), first: prev?.first || new Date().toISOString() };
      await write(orderPath(camp, e), seal(ord));
      // the running count is written only when an item gets low, so a big event costs one write per choice;
      // the owner's dashboard and the nightly recount keep the exact numbers
      const add = unitsOf(ord, v.by), sub = unitsOf(prev, v.by);
      if ([...Object.keys(add), ...Object.keys(sub)].some(id => (stock[id] ?? 1e9) < TALLY_WHEN_BELOW)) await moveTally(add, sub).catch(() => {});
      res.status(200).json({ ok: true, no, changed: !!prev });
      return;
    }

    if (a === "famlink" && req.method === "POST") {
      const camp = await findCampaign(slug); const e = camp && sessionFor(req, camp);
      if (!e) { res.status(401).json({ error: "צריך להיכנס מחדש." }); return; }
      const until = camp.close ? new Date(camp.close + "T23:59:59+02:00").getTime() + 7 * 86400e3 : Date.now() + 60 * 86400e3;
      res.status(200).json({ ok: true, f: signTok({ k: "fam", c: camp.id, e, exp: until }) });
      return;
    }

    if (a === "fam") {
      const camp = await findCampaign(slug); const t = camp && readTok(req.query.f);
      if (!t || t.k !== "fam" || t.c !== camp.id) { res.status(404).json({ error: "הקישור לא תקף." }); return; }
      const x = (await readEmps(camp))[t.e]; const h = await readSealed(heartPath(camp, t.e), 1000).catch(() => null);
      res.status(200).json({ ok: true, name: x ? first(x.n) : "", hearts: h?.ids || [] });
      return;
    }

    if (a === "heart" && req.method === "POST") {
      const camp = await findCampaign(slug); if (!camp) { res.status(404).json({ error: "לא מצאנו את האירוע." }); return; }
      const t = body.f ? readTok(body.f) : null;
      const e = t && t.k === "fam" && t.c === camp.id ? t.e : sessionFor(req, camp);
      if (!e) { res.status(401).json({ error: "הקישור לא תקף." }); return; }
      const ids = (Array.isArray(body.ids) ? body.ids : []).map(x => clip(x, 20)).slice(0, 60);
      await write(heartPath(camp, e), seal({ ids, at: new Date().toISOString() }));
      res.status(200).json({ ok: true });
      return;
    }

    /* manager link (read only) or the owner */
    if (a === "recount" && req.method === "GET") {   // nightly Vercel Cron
      const cronOk = process.env.CRON_SECRET ? req.headers.authorization === `Bearer ${process.env.CRON_SECRET}` : /vercel-cron/i.test(req.headers["user-agent"] || "");
      if (!cronOk) { res.status(401).json({ error: "no" }); return; }
      const done = await tick(baseOf(req)).catch(e => [{ error: String(e.message || e) }]);
      const n = await recount(); res.status(200).json({ ok: true, items: Object.keys(n).length, done }); return;
    }
    if (a === "stats" || a === "export") {
      const camp = await findCampaign(slug);
      if (!camp) { res.status(404).json({ error: "לא מצאנו את האירוע." }); return; }
      const mgr = String(req.query.m || "");
      const okMgr = mgr && camp.mgr && mgr.length === camp.mgr.length && crypto.timingSafeEqual(Buffer.from(mgr), Buffer.from(camp.mgr));
      if (!okMgr) { const g = await adminOk(req); if (!g.ok) { res.status(g.status).json({ error: g.error }); return; } }
      if (a === "export" && req.query.w === "ded") {   // payslip deductions for upgrades, with the date each employee approved
        const s = await stats(camp);
        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        res.setHeader("Content-Disposition", `attachment; filename="deductions.xlsx"; filename*=UTF-8''${encodeURIComponent(fileName(camp, "ded"))}`);
        res.status(200).send(xlsx([["מספר עובד", "שם", "קבוצה", "מתנה", "סכום לניכוי (₪, כולל מע״מ)", "העובד אישר בתאריך"], ...s.ded], "ניכויים"));
        return;
      }
      if (a === "export" && req.query.w === "not") {   // who has not chosen yet, for the reminder the company sends itself
        const s = await stats(camp);
        const rows = [["מספר עובד", "שם", "קבוצה", "נייד"], ...s.notChosen.map(x => [x.emp, x.name, x.group, x.phone || ""])];
        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        res.setHeader("Content-Disposition", `attachment; filename="not-chosen.xlsx"; filename*=UTF-8''${encodeURIComponent(fileName(camp, "not"))}`);
        res.status(200).send(xlsx(rows, "לא בחרו"));
        return;
      }
      if (a === "export") {
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="gifts-${camp.slug}.csv"`);
        res.status(200).send(await exportCsv(camp));
        return;
      }
      const s = await stats(camp); delete s.orders;
      if (!okMgr) Object.assign(s, { mgr: camp.mgr, contact: camp.contact || { name: "", email: "" }, remindDays: camp.remindDays ?? 3, out: camp.out || null, remindRes: camp.remindRes || null, live: !!(await readSettings()).live && !!process.env.CUSTOMER_FROM, mail: mailState() });   // the owner sees the committee link and the closing day too
      if (!okMgr) recount().catch(() => {});   // the owner looking: refresh the exact stock count too
      res.status(200).json({ ok: true, ...s });
      return;
    }

    /* owner only below */
    { const g = await adminOk(req); if (!g.ok) { res.status(g.status).json({ error: g.error }); return; } }

    if (a === "create" && req.method === "POST") { const r = await createCampaign(body); res.status(r.error ? 400 : 200).json(r); return; }
    if (a === "list") { const ix = await readSealed(INDEX, 1000) || { list: [] }; res.status(200).json({ ok: true, list: ix.list.map(({ dir, ...r }) => r) }); return; }
    if (a === "status" && req.method === "POST") {
      const camp = await findCampaign(slug); if (!camp) { res.status(404).json({ error: "לא מצאנו את האירוע." }); return; }
      const s = ["draft", "open", "closed"].includes(body.status) ? body.status : camp.status;
      const { dir, ...rest } = camp; await write(dir + "/campaign.txt", seal({ ...rest, status: s })); forget("camp:" + dir);
      res.status(200).json({ ok: true, status: s });
      return;
    }
    if (a === "recount" && req.method === "POST") { res.status(200).json({ ok: true, n: await recount() }); return; }
    if (a === "settings" && req.method === "GET") {
      const [st, cat] = await Promise.all([readSettings(), giftCatalog()]);
      res.status(200).json({ ok: true, ...st, mail: mailState(), owner: OWNER_MAIL(), items: cat.map(p => ({ id: p.id, name: p.name, parts: p.parts || [] })) }); return;
    }
    if (a === "settings" && req.method === "POST") {
      const cur = await readSettings(), b = body || {};
      const suppliers = (Array.isArray(b.suppliers) ? b.suppliers : cur.suppliers).slice(0, 50).map(x => ({ id: /^s[a-z0-9]{4,12}$/.test(x.id || "") ? x.id : "s" + crypto.randomBytes(3).toString("hex"),
        name: clip(x.name, 60), contact: clip(x.contact, 60), email: okMail(x.email) ? clip(x.email, 120) : "", phone: clip(x.phone, 20) })).filter(x => x.name);
      const ids = new Set(suppliers.map(x => x.id)), assign = {};
      for (const [item, m] of Object.entries(b.assign && typeof b.assign === "object" ? b.assign : cur.assign)) { const o = {};
        for (const [k, v] of Object.entries(m || {})) if ((k === "all" || /^\d{1,2}$/.test(k)) && ids.has(v)) o[k] = v;
        if (Object.keys(o).length) assign[clip(item, 20)] = o; }
      const help = b.help === undefined ? cur.help : okMail(b.help) ? clip(b.help, 120) : "";
      const next = { suppliers, assign, help, live: b.live === undefined ? !!cur.live : !!b.live, at: new Date().toISOString() };
      await write(SETTINGS, seal(next)); forget("settings");
      res.status(200).json({ ok: true, ...next, mail: mailState() }); return;
    }
    if (a === "camp" && req.method === "POST") {   // the closing date, the contact at the organization, the reminder
      const camp = await findCampaign(slug); if (!camp) { res.status(404).json({ error: "לא מצאנו את האירוע." }); return; }
      const p = {};
      if (body.close !== undefined) { const d = clip(body.close, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) { res.status(400).json({ error: "תאריך הסגירה לא תקין." }); return; } p.close = d; }
      if (body.contact) { const em = clip(body.contact.email, 120); if (em && !okMail(em)) { res.status(400).json({ error: "המייל של איש הקשר לא נראה תקין." }); return; } p.contact = { name: clip(body.contact.name, 60), email: em }; }
      if (body.pick !== undefined) p.pick = normPick(body.pick);
      if (body.remindDays !== undefined) p.remindDays = Math.max(0, Math.min(14, Number(body.remindDays) || 0));
      const c2 = await saveCamp(camp, p); res.status(200).json({ ok: true, close: c2.close, contact: c2.contact, remindDays: c2.remindDays, pick: c2.pick || { mode: "price" } }); return;
    }
    if (a === "preview" && req.method === "GET") {   // what the closing day will send, without sending
      const camp = await findCampaign(slug); if (!camp) { res.status(404).json({ error: "לא מצאנו את האירוע." }); return; }
      const b = await buildClose(camp);
      res.status(200).json({ ok: true, live: !!b.s.live, mail: mailState(), chosen: b.chosen, total: b.total, notChosen: b.notChosen.length, fallback: b.fallback, noya: b.noyaRows.length, noyaBoxes: Object.values(b.noyaCount).reduce((a, n) => a + n, 0), noyaCount: Object.entries(b.noyaCount).map(([id, n]) => ({ name: b.by[id]?.name || id, n })),
        sup: Object.entries(b.sup).map(([id, g]) => ({ id, name: b.supOf[id].name, email: b.supOf[id].email, n: g.rows.length, count: g.count })), contact: camp.contact || null, out: camp.out || null }); return;
    }
    if (a === "closeout" && req.method === "POST") {
      const camp = await findCampaign(slug); if (!camp) { res.status(404).json({ error: "לא מצאנו את האירוע." }); return; }
      if (camp.out && !body.again) { res.status(409).json({ error: "ההזמנות של האירוע הזה כבר נשלחו." }); return; }
      res.status(200).json({ ok: true, out: await closeOut(camp, { base: baseOf(req), again: !!body.again }) }); return;
    }
    if (a === "remind" && req.method === "POST") {
      const camp = await findCampaign(slug); if (!camp) { res.status(404).json({ error: "לא מצאנו את האירוע." }); return; }
      const r = await remindOrg(camp); if (!r.none) await saveCamp(camp, { remindRes: { at: new Date().toISOString(), ok: r.ok, real: !!r.real, error: r.error || "" } });
      res.status(r.ok ? 200 : 400).json(r.ok ? { ok: true, real: !!r.real, none: !!r.none } : { error: r.error }); return;
    }
    if (a === "outfile" && req.method === "GET") {   // the closing day's files (or, with fresh=1 / before closing, made now from the current choices)
      const camp = await findCampaign(slug); if (!camp) { res.status(404).json({ error: "לא מצאנו את האירוע." }); return; }
      const f = String(req.query.f || ""); if (!/^(all|noya|not|ded|sup-s[a-z0-9]{4,12})$/.test(f)) { res.status(400).json({ error: "bad file" }); return; }
      let data = req.query.fresh ? null : await readSealed(`${camp.dir}/out/${f}.txt`, 1000).catch(() => null).then(x => x ? Buffer.from(x.b64, "base64") : null);
      let sname = "";
      if (!data) { const b = await buildClose(camp);
        if (f.startsWith("sup-")) { const sid = f.slice(4); if (!b.sup[sid]) { res.status(404).json({ error: "לספק הזה אין הזמנות באירוע." }); return; } data = FILES.sup(b, sid); sname = b.supOf[sid]?.name; }
        else data = FILES[f](b); }
      else if (f.startsWith("sup-")) sname = (await readSettings()).suppliers.find(x => x.id === f.slice(4))?.name || "";
      const nm = fileName(camp, f.startsWith("sup-") ? "sup" : f, sname);
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="gift-${f}.xlsx"; filename*=UTF-8''${encodeURIComponent(nm)}`);
      res.status(200).send(data); return;
    }
    res.status(404).json({ error: "unknown action" });
  } catch (e) {
    console.error("gift", a, e); res.status(500).json({ error: "משהו השתבש. אפשר לנסות שוב בעוד רגע." });
  }
}

export const _test = { seal, open, empKey, pinKey, validateOrder, unitsOf, withStock, xlsx, splitItem, tick, closeOut };
