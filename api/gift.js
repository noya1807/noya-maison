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
const empKey = (camp, emp) => hmac("emp", camp.id + ":" + String(emp).trim().toLowerCase());
const pinKey = (camp, emp, pin) => hmac("pin", camp.id + ":" + String(emp).trim().toLowerCase() + ":" + String(pin).trim());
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
const pubCamp = c => ({ slug: c.slug, org: c.org, orgType: c.orgType, logo: c.logo || "", sig: c.sig || "", event: c.event, close: c.close, status: c.status,
  open: isOpen(c), sections: c.sections, delivery: c.delivery, offices: c.offices || [], donateTo: c.donateTo || "", intro: c.intro || null });
const orderNo = (camp, e) => "NG-" + parseInt(hmac("no", camp.id + e).replace(/[^0-9a-f]/gi, "").slice(0, 8) || "1", 16).toString().slice(-6).padStart(6, "0");

async function empView(camp, e, emp) {
  const [ord, h] = await Promise.all([readSealed(orderPath(camp, e), 1000).catch(() => null), readSealed(heartPath(camp, e), 1000).catch(() => null)]);
  return { name: first(emp.n), budget: emp.b, group: emp.g, order: ord ? { no: ord.no, items: ord.items, donateRest: ord.donateRest, onlyDonate: ord.onlyDonate, ship: ord.ship, at: ord.at } : null, hearts: h?.ids || [] };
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
  const cost = items.reduce((s, l) => s + by[l.id].price + (l.eng ? ENGRAVE : 0), 0);
  if (cost > emp.b) return { error: `הבחירה עולה ${cost} ₪, יותר מהתקציב שלך (${emp.b} ₪). אפשר להוריד משהו מהסל.` };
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
  return { items, onlyDonate, donateRest: !onlyDonate && !!body.donateRest, ship, cost, by };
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
    donateTo: clip(c.donateTo, 80), sms: clip(c.sms, 600), intro: c.intro && c.intro.on ? { on: true, text: clip(c.intro.text, 40) || "חג שמח." } : null, mgr: crypto.randomBytes(12).toString("base64url"), created: new Date().toISOString()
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
  return {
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
      res.status(200).json({ camp: pubCamp(camp), catalog: cat.filter(p => (camp.sections || []).includes(p.g)), engrave: ENGRAVE });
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
      const ord = { no, e, items: v.items, onlyDonate: v.onlyDonate, donateRest: v.donateRest, ship: v.ship, cost: v.cost, budget: x.b, at: new Date().toISOString(), first: prev?.first || new Date().toISOString() };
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
      const n = await recount(); res.status(200).json({ ok: true, items: Object.keys(n).length }); return;
    }
    if (a === "stats" || a === "export") {
      const camp = await findCampaign(slug);
      if (!camp) { res.status(404).json({ error: "לא מצאנו את האירוע." }); return; }
      const mgr = String(req.query.m || "");
      const okMgr = mgr && camp.mgr && mgr.length === camp.mgr.length && crypto.timingSafeEqual(Buffer.from(mgr), Buffer.from(camp.mgr));
      if (!okMgr) { const g = await adminOk(req); if (!g.ok) { res.status(g.status).json({ error: g.error }); return; } }
      if (a === "export" && req.query.w === "not") {   // who has not chosen yet, for the reminder the company sends itself
        const s = await stats(camp);
        const rows = [["מספר עובד", "שם", "קבוצה", "נייד"], ...s.notChosen.map(x => [x.emp, x.name, x.group, x.phone])];
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="not-chosen-${camp.slug}.csv"`);
        res.status(200).send("\ufeff" + rows.map(r => r.map(csvCell).join(",")).join("\r\n"));
        return;
      }
      if (a === "export") {
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="gifts-${camp.slug}.csv"`);
        res.status(200).send(await exportCsv(camp));
        return;
      }
      const s = await stats(camp); delete s.orders;
      if (!okMgr) s.mgr = camp.mgr;   // the owner sees the committee link too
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
    res.status(404).json({ error: "unknown action" });
  } catch (e) {
    console.error("gift", a, e); res.status(500).json({ error: "משהו השתבש. אפשר לנסות שוב בעוד רגע." });
  }
}

export const _test = { seal, open, empKey, pinKey, validateOrder, unitsOf, withStock };
