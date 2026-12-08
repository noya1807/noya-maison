// NOYA Back Office (private) — the owner's own data: SKUs, costs, suppliers, containers and import documents.
// Everything here is behind the ADMIN_PASSWORD login (HttpOnly session cookie) and is stored ENCRYPTED
// (AES-256-GCM) in Vercel Blob, so even a leaked blob URL reveals nothing. Customers never touch this endpoint.
//
// POST ?a=login  {password}          → sets the session cookie
// POST ?a=logout                     → clears it
// GET  ?a=me                         → {ok}
// GET  ?a=data                       → {db, rev}
// PUT  ?a=data   {db, baseRev}       → {rev}   (409 if another tab saved in between)
// POST ?a=upload (raw file body, headers x-file-name, x-folder) → {doc:{url,name,size,type}}
// GET  ?a=file&url=...&name=...      → the decrypted file
// POST ?a=delfile {url}              → deletes an uploaded document
// POST ?a=inbox  {order}             → PUBLIC: the gift-box builder drops a new order here (stored encrypted); kind "call" also books a consultant slot
// GET  ?a=calls                      → PUBLIC: taken consultant call slots (date + time only)
// GET  ?a=inbox                      → orders waiting to be pulled into the back office
// POST ?a=inboxdone {urls}           → removes inbox orders after the back office saved them
// POST ?a=extract {url,type} | {text,name} → AI reads a proforma / packing list / invoice and returns structured lines
// GET  ?a=showcase                   → PUBLIC: the builder's rotating "boxes built with us" (not secret, stored plain)
// PUT  ?a=showcase {list}            → saves that list (owner only)
// POST ?a=showcaseimg {image}        → stores one showcase photo (dataURL, JPEG) → {url}
// GET  ?a=jackpot                    → PUBLIC: meals donated through the slot machine (777) → {meals, perWin}
// GET/POST ?a=share                → PUBLIC: story shares from the builder (₪18 meal each, monthly cap SHARE_CAP=100, one per IP a day)
// POST ?a=spin                       → PUBLIC: the server decides if this pull is a 777 (1 in 777, at most one per week) → {jackpot, id}
// POST ?a=spinshown {id} | spinvoid {id} → PUBLIC: the builder showed it / could not show it in time
// GET  ?a=jackpots                   → owner: all 777s; POST ?a=jackpotdone {id} → donation sent (+21 meals); POST ?a=jackpotdel {id}
//
// Encryption key: OFFICE_KEY if set, otherwise derived from the store's BLOB_READ_WRITE_TOKEN.
// (If you ever rotate the blob token, set OFFICE_KEY to the OLD token first, or export a backup before.)
import { put, list, del } from "@vercel/blob";
import { blobHost, readCatalog } from "./catalog.js";
import { readFile as readFileFs } from "node:fs/promises";
import pathMod from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import * as AI from "./_ai.js";

const DB_PREFIX = "office/db/";
const DOC_PREFIX = "office/docs/";
const INBOX_PREFIX = "office/inbox/";
const SHOW_PREFIX = "public/showcase/";
const INBOX_DAILY = +(process.env.INBOX_DAILY_LIMIT || Infinity);
let inboxDay = "", inboxCount = 0;
const KEEP_VERSIONS = 30;                         // older database versions are pruned (they double as history)
const MAX_FILE = Math.floor(4.3 * 1024 * 1024);   // Vercel function body limit is 4.5 MB
const SESSION_HOURS = 48;   // Moshe asked for 48 h (was 12 h); the cookie stays HttpOnly + Secure + SameSite=Strict
const COOKIE = "noya_office";

const secretBase = () => process.env.OFFICE_KEY || process.env.BLOB_READ_WRITE_TOKEN || "";
const dataKey = () => crypto.createHash("sha256").update("noya-office-data-v1:" + secretBase()).digest();
const sessKey = () => crypto.createHash("sha256").update("noya-office-sess-v1:" + (process.env.ADMIN_PASSWORD || "") + ":" + secretBase()).digest();

const MAGIC = Buffer.from("NOYA1");
function encrypt(buf) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", dataKey(), iv);
  const enc = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), enc]);
}
function decrypt(buf) {
  if (buf.length < 33 || !buf.subarray(0, 5).equals(MAGIC)) throw new Error("bad file");
  const d = crypto.createDecipheriv("aes-256-gcm", dataKey(), buf.subarray(5, 17));
  d.setAuthTag(buf.subarray(17, 33));
  return Buffer.concat([d.update(buf.subarray(33)), d.final()]);
}

const b64u = b => Buffer.from(b).toString("base64url");
function makeToken() {
  const body = b64u(JSON.stringify({ exp: Date.now() + SESSION_HOURS * 3600e3, n: crypto.randomBytes(6).toString("hex") }));
  return body + "." + crypto.createHmac("sha256", sessKey()).update(body).digest("base64url");
}
function validToken(t) {
  if (!t || typeof t !== "string" || !t.includes(".")) return false;
  const [body, sig] = t.split(".");
  const good = crypto.createHmac("sha256", sessKey()).update(body).digest("base64url");
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return false;
  try { return JSON.parse(Buffer.from(body, "base64url").toString()).exp > Date.now(); } catch (e) { return false; }
}
const cookieOf = req => Object.fromEntries(String(req.headers.cookie || "").split(";").map(s => s.trim().split("=")).filter(p => p[0]).map(([k, ...v]) => [k, v.join("=")]));
const setCookie = (res, val, maxAge) => res.setHeader("Set-Cookie", `${COOKIE}=${val}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`);
const authed = req => !!process.env.ADMIN_PASSWORD && validToken(cookieOf(req)[COOKIE]);

function samePassword(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest(), y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
// soft brute-force guard (per server instance) + a delay on every wrong password
let fails = [], lockUntil = 0;

async function readBody(req) {
  if (req.body !== undefined && req.body !== null && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body || "{}");
  const chunks = []; for await (const c of req) chunks.push(c);
  const s = Buffer.concat(chunks).toString(); return s ? JSON.parse(s) : {};
}
async function readRaw(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > MAX_FILE) throw Object.assign(new Error("too big"), { code: 413 }); chunks.push(c); }
  return Buffer.concat(chunks);
}

async function dbVersions() {
  const out = []; let cursor;
  do { const r = await list({ prefix: DB_PREFIX, cursor, limit: 1000 }); out.push(...r.blobs); cursor = r.hasMore ? r.cursor : null; } while (cursor);
  return out.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));
}
async function readDb() {
  const v = await dbVersions();
  if (!v.length) return { db: null, rev: "" };
  const r = await fetch(v[0].url, { cache: "no-store" });
  if (!r.ok) throw new Error("db read " + r.status);
  return { db: JSON.parse(decrypt(Buffer.from(await r.arrayBuffer())).toString()), rev: v[0].pathname };
}
// ---------- AI management layer: its own encrypted store (office/ai/), never the business database ----------
const AI_PREFIX = "office/ai/";
async function aiVersions() { const { blobs } = await list({ prefix: AI_PREFIX + "state", limit: 1000 }); return blobs.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt)); }
async function readAi() {
  const v = await aiVersions(); if (!v.length) return { store: { tasks: [], reports: {}, ceo: [], board: [], runs: [], settings: {} }, rev: "" };
  const r = await fetch(v[0].url, { cache: "no-store" }); if (!r.ok) throw new Error("ai read " + r.status);
  return { store: JSON.parse(decrypt(Buffer.from(await r.arrayBuffer())).toString()), rev: v[0].pathname };
}
// read → change → write, retried if another writer (a cron run, another tab) saved in between
async function updateAi(fn) {
  for (let i = 0; i < 4; i++) {
    const { store, rev } = await readAi(); const next = await fn(JSON.parse(JSON.stringify(store)));
    const v = await aiVersions(); if ((v[0]?.pathname || "") !== rev) continue;
    next.savedAt = new Date().toISOString();
    const b = await put(AI_PREFIX + "state.bin", encrypt(Buffer.from(JSON.stringify(next))), { access: "public", contentType: "application/octet-stream", addRandomSuffix: true });
    const old = v.slice(9).map(x => x.url); if (old.length) await del(old).catch(() => {});
    return { store: next, rev: b.pathname };
  }
  throw new Error("שמירת נתוני ה-AI נכשלה, נסו שוב");
}
// ---------- warehouse station (tablet): its own encrypted store (office/wh/), so packers never write the business database ----------
const WH_PREFIX = "office/wh/";
const WH_COOKIE = "noya_wh", WH_DAYS = 30;
async function whVersions() { const { blobs } = await list({ prefix: WH_PREFIX + "state", limit: 1000 }); return blobs.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt)); }
async function readWh() { const v = await whVersions(); if (!v.length) return { st: { orders: {} }, rev: "" };
  const r = await fetch(v[0].url, { cache: "no-store" }); if (!r.ok) throw new Error("wh read " + r.status);
  return { st: JSON.parse(decrypt(Buffer.from(await r.arrayBuffer())).toString()), rev: v[0].pathname }; }
// every tablet action carries its own id (uid): a retry or a second save never doubles it, and after saving we check that the newest
// version really holds it — if two tablets saved at the same moment and ours was overwritten, it is applied again on top (all actions are idempotent)
async function updateWh(fn, uid) {
  for (let i = 0; i < 7; i++) { const { st, rev } = await readWh(); const next = await fn(JSON.parse(JSON.stringify(st)));
    const v = await whVersions(); if ((v[0]?.pathname || "") !== rev) continue;
    next.savedAt = new Date().toISOString();
    await put(WH_PREFIX + "state.bin", encrypt(Buffer.from(JSON.stringify(next))), { access: "public", contentType: "application/octet-stream", addRandomSuffix: true });
    if (uid) { await new Promise(r => setTimeout(r, 250)); try { const { st: now } = await readWh(); if (!(now.u || []).includes(uid)) continue; } catch (e) {} }
    const old = v.slice(14).map(x => x.url); if (old.length) await del(old).catch(() => {}); return next; }
  throw new Error("השמירה נכשלה, נסו שוב"); }
const whKey = () => crypto.createHash("sha256").update("noya-wh-sess-v1:" + secretBase()).digest();
function whToken(name, ph) { const body = b64u(JSON.stringify({ exp: Date.now() + WH_DAYS * 864e5, name: String(name || "").slice(0, 30), ph: String(ph || "").slice(0, 12) }));
  return body + "." + crypto.createHmac("sha256", whKey()).update(body).digest("base64url"); }
function whUser(req) { const t = cookieOf(req)[WH_COOKIE]; if (!t || !t.includes(".")) return null; const [body, sig] = t.split(".");
  const good = crypto.createHmac("sha256", whKey()).update(body).digest("base64url");
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try { const j = JSON.parse(Buffer.from(body, "base64url").toString()); return j.exp > Date.now() ? { name: j.name || "מחסן", ph: j.ph || "" } : null; } catch (e) { return null; } }
// ---------- consultants (יועצות) in the builder: a personal code per consultant (set by Moshe) lets them set the price agreed with the customer ----------
// ---------- consultants' updates: a feed per consultant (the 🔔 in the builder) + phone notifications (Web Push) ----------
const AGN_PREFIX = "office/agnote/";
async function agnVersions() { const { blobs } = await list({ prefix: AGN_PREFIX + "state", limit: 1000 }); return blobs.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt)); }
async function readAgn() { const v = await agnVersions(); if (!v.length) return { st: { feed: {}, subs: {}, dedup: {} }, rev: "" };
  const r = await fetch(v[0].url, { cache: "no-store" }); if (!r.ok) throw new Error("agn read " + r.status);
  const st = JSON.parse(decrypt(Buffer.from(await r.arrayBuffer())).toString()); st.feed ??= {}; st.subs ??= {}; st.dedup ??= {}; return { st, rev: v[0].pathname }; }
async function updateAgn(fn) {
  for (let i = 0; i < 6; i++) { const { st, rev } = await readAgn(); const next = await fn(JSON.parse(JSON.stringify(st)));
    const v = await agnVersions(); if ((v[0]?.pathname || "") !== rev) continue;
    next.savedAt = new Date().toISOString();
    await put(AGN_PREFIX + "state.bin", encrypt(Buffer.from(JSON.stringify(next))), { access: "public", contentType: "application/octet-stream", addRandomSuffix: true });
    const old = v.slice(5).map(x => x.url); if (old.length) await del(old).catch(() => {}); return next; }
  throw new Error("שמירת העדכונים נכשלה"); }
// the VAPID keys are made once and kept (encrypted) in the same store
async function vapid() { let { st } = await readAgn(); if (st.vapid?.pub) return st.vapid;
  const wp = (await import("web-push")).default; const k = wp.generateVAPIDKeys();
  st = await updateAgn(s => { s.vapid ??= { pub: k.publicKey, priv: k.privateKey }; return s; }); return st.vapid; }
// one update for a consultant: kept in her feed and sent to every phone she turned notifications on
async function agNotify(name, t, ref, key) {
  name = String(name || "").slice(0, 30); if (!name || !t) return { ok: false };
  try { const { db } = await readDb(); if (!db?.settings?.agPins?.[name]) return { ok: false, skip: "not a consultant" }; } catch (e) { return { ok: false }; }
  const at = new Date().toISOString(), id = crypto.randomBytes(6).toString("hex"); let dup = false, subs = [];
  const st = await updateAgn(s => { const dk = key ? name + "|" + key : ""; if (dk && s.dedup[dk] && Date.now() - new Date(s.dedup[dk]).getTime() < 10 * 60e3) { dup = true; return s; }
    if (dk) s.dedup[dk] = at; Object.keys(s.dedup).forEach(k => { if (Date.now() - new Date(s.dedup[k]).getTime() > 864e5) delete s.dedup[k]; });
    const f = s.feed[name] ??= []; f.unshift({ id, at, t: String(t).slice(0, 300), ref: String(ref || "").slice(0, 40), read: false }); if (f.length > 120) f.length = 120; return s; });
  if (dup) return { ok: true, dup: true }; subs = st.subs[name] || []; if (!subs.length) return { ok: true, push: 0 };
  let sent = 0; const gone = [];
  try { const wp = (await import("web-push")).default; const v = await vapid(); wp.setVapidDetails("mailto:moshe@noyaglobal.com", v.pub, v.priv);
    const body = JSON.stringify({ title: "נויה במתנה · עדכון", body: String(t).slice(0, 240), ref, url: "/?mine=1", tag: (ref || "noya") + "-" + id });
    await Promise.all(subs.map(async s => { try { await wp.sendNotification(s.sub, body, { TTL: 3 * 86400, urgency: "high" }); sent++; } catch (e) { if ([404, 410].includes(e.statusCode)) gone.push(s.sub.endpoint); } })); } catch (e) {}
  if (gone.length) await updateAgn(s => { s.subs[name] = (s.subs[name] || []).filter(x => !gone.includes(x.sub.endpoint)); return s; }).catch(() => {});
  return { ok: true, push: sent }; }
// who handles an order (only the consultants with a code get updates)
const agOf = o => String(o?.agent || o?.agreed?.by || "").slice(0, 30);
const orgOf = o => o?.customer?.org || o?.customer?.name || o?.ref || "";
const PROP_PREFIX = "office/props/";
async function readProps() { const out = []; try { const { blobs } = await list({ prefix: PROP_PREFIX, limit: 1000 }); const old = [];
    await Promise.all(blobs.map(async b => { if (Date.now() - new Date(b.uploadedAt).getTime() > 60 * 864e5) { old.push(b.url); return; }
      try { const r = await fetch(b.url, { cache: "no-store" }); if (r.ok) out.push({ ...JSON.parse(decrypt(Buffer.from(await r.arrayBuffer())).toString()), _url: b.url, _at: b.uploadedAt }); } catch (e) {} }));
    if (old.length) await del(old).catch(() => {}); } catch (e) {}
  const by = new Map(); out.forEach(x => { const p = by.get(x.k); if (!p) { by.set(x.k, { ...x, _all: [x._url] }); return; } p._all.push(x._url); if (String(x._at) > String(p._at)) by.set(x.k, { ...x, _all: p._all }); });
  return [...by.values()]; }
async function readProp(k) { if (!/^[A-Za-z0-9_-]{12,40}$/.test(String(k || ""))) return null; try { const { blobs: all } = await list({ prefix: PROP_PREFIX + k, limit: 20 });   // the store adds a random suffix to the name
    const blobs = all.filter(b => b.pathname.slice((PROP_PREFIX + k).length).match(/^(-[A-Za-z0-9]+)?\.bin$/));
    const b = blobs.sort((p, q) => new Date(q.uploadedAt) - new Date(p.uploadedAt))[0]; if (!b) return null; const r = await fetch(b.url, { cache: "no-store" }); if (!r.ok) return null;
    const p = JSON.parse(decrypt(Buffer.from(await r.arrayBuffer())).toString()); if (p.k !== k) return null;
    return { ...p, _url: b.url, _all: blobs.map(x => x.url) }; } catch (e) { return null; } }
// every save is a new blob (no stale CDN copy); the older copies of the same link are removed right after
async function writeProp(p) { const { _url, _all, _at, ...clean } = p; await put(PROP_PREFIX + clean.k + ".bin", encrypt(Buffer.from(JSON.stringify(clean))), { access: "public", contentType: "application/octet-stream", addRandomSuffix: true });
  const old = _all || (_url ? [_url] : []); if (old.length) await del(old).catch(() => {}); }
const AG_COOKIE = "noya_ag", AG_DAYS = 60; let agFails = [], agLock = 0;
const agKey = () => crypto.createHash("sha256").update("noya-ag-sess-v1:" + secretBase()).digest();
const agHashOf = (name, pin) => crypto.createHash("sha256").update("noya-ag:" + String(name || "") + ":" + String(pin || "")).digest("hex");
function agToken(name, ph) { const body = b64u(JSON.stringify({ exp: Date.now() + AG_DAYS * 864e5, name: String(name || "").slice(0, 30), ph: String(ph || "").slice(0, 12) }));
  return body + "." + crypto.createHmac("sha256", agKey()).update(body).digest("base64url"); }
function agCookieUser(req) { const t = cookieOf(req)[AG_COOKIE]; if (!t || !t.includes(".")) return null; const [body, sig] = t.split(".");
  const good = crypto.createHmac("sha256", agKey()).update(body).digest("base64url");
  if (!sig || sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try { const j = JSON.parse(Buffer.from(body, "base64url").toString()); return j.exp > Date.now() && j.name ? { name: j.name, ph: j.ph || "" } : null; } catch (e) { return null; } }
// valid only while the consultant's code is the same one she logged in with (a new code logs her out)
const agValid = (u, db) => !!u && !!db?.settings?.agPins?.[u.name] && String(db.settings.agPins[u.name]).slice(0, 12) === u.ph;
const WH_STAGES = ["engrave", "packing", "ready", "shipped"];
const whFulOf = o => o.ful || (o.engrave ? "engrave" : "packing");
// the order's stage = the newest of the back office's stage and the warehouse's
function whMerged(o, w) { const lastAdmin = (o.fulLog || []).slice(-1)[0]?.at || o.approvedAt || "";
  return w && w.ful && String(w.at || "") > String(lastAdmin) ? w.ful : whFulOf(o); }
// days before the customer's date the boxes must leave the warehouse, by delivery type (Moshe can change them in the settings)
const WH_LEAD = { pickup: 0, ship: 1, custom: 1, indiv: 2, vip: 2 };
const ilDay = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
// "pack by": the customer's date minus the delivery days, skipping Saturdays
function packByOf(o, db) {
  if (!o.date) return ""; const lead = { ...WH_LEAD, ...(db?.settings?.whLead || {}) }; let n = Math.max(0, Math.round(+lead[o.dlvMode || "ship"] || 0));
  const d = new Date(String(o.date).slice(0, 10) + "T12:00:00Z"); if (isNaN(d)) return "";
  while (n > 0 || d.getUTCDay() === 6) { d.setUTCDate(d.getUTCDate() - 1); if (d.getUTCDay() !== 6) n--; }
  return d.toISOString().slice(0, 10); }
// the lines a packer sees; every line has a stable key (box type + product), so a tick stays on its product even if the order changes
function whLines(o, db) {
  const prod = sku => (db.products || []).find(p => p.sku === sku), catOf = sku => { const c = prod(sku)?.cat || ""; return (db.categories || []).find(x => x.code === c)?.name || c; };
  const seen = {};
  return (o.lines || []).map(l => { const base = `${l.type || ""}|${l.sku || l.name || l.bid || ""}`, k = seen[base] = (seen[base] || 0) + 1;
    return { key: k > 1 ? base + "#" + k : base, name: l.isPack ? String(l.name || "").replace(/^אריזה:\s*/, "📦 ") : (l.name || prod(l.sku)?.name || l.sku || ""), sku: l.sku || "",
      bid: String(l.bid || "").slice(0, 40), perBox: +l.perBox || 0, qty: +l.qty || 0, type: l.type || "", pack: !!l.isPack, cat: l.isPack ? "אריזה" : (catOf(l.sku) || "אחר"), loc: String(prod(l.sku)?.loc || "").slice(0, 20) }; }); }
const whVer = (o, lines) => crypto.createHash("sha1").update(JSON.stringify([+o.boxes || 0, lines.map(l => [l.key, l.qty])])).digest("hex").slice(0, 10);
const whNeedAddr = o => ["indiv", "vip"].includes(o.dlvMode) && !(o.addrFiles || []).length && !o.addrOk;
// quality steps: one sample box per box type photographed and approved by Moshe before the rest are packed; a photo of the first big carton
const whTypes = o => Array.isArray(o.types) && o.types.length > 1 ? o.types.map(t => String(t.name || "")) : [""];
const whNeedSample = o => (+o.boxes || 0) >= 2;
const whNeedCarton = o => (+o.boxes || 0) >= 2;   // also for self-pickup
const whSampleOk = (o, w) => !whNeedSample(o) || whTypes(o).every(t => w?.samples?.[t]?.st === "ok");
const whOrderLink = id => "https://build.noyaglobal.com/admin?wh=1";   // a warehouse notification opens "📸 מהמחסן"
// a consultant changed an approved order: held from the warehouse until the back office loaded the change (agEditAt) or 2 days passed
const agHeld = (o, st) => { const h = st?.agHold?.[o.ref]; return !!h && !(String(o.agEditAt || "") >= String(h)) && Date.now() - new Date(h).getTime() < 2 * 864e5; };
const whActive = w => !!w && (!!w.take || +w.packed > 0 || Object.keys(w.checks || {}).length > 0 || (w.ships || []).length > 0);
// what a packer may see: no prices, no costs, no phones / e-mails
function whOrder(o, w, db) {
  const lines = whLines(o, db), ver = whVer(o, lines), d = o.dlv || {}, byKey = Object.fromEntries(lines.map(l => [l.key, l]));
  const checks = {}, stale = [];
  Object.entries(w?.checks || {}).forEach(([k, c]) => { const l = byKey[k]; if (!l) return; if (+c.q === l.qty) checks[k] = { by: c.by, at: c.at }; else stale.push(k); });
  const ships = (w?.ships || []).map(x => ({ id: x.id, at: x.at, by: x.by, boxes: +x.boxes || 0, cartons: +x.cartons || 0, courier: x.courier || "", track: x.track || "", photo: !!x.photo }));
  return { id: o.id, ref: o.ref || "", org: o.customer?.org || o.customer?.name || "", boxes: +o.boxes || 0, date: o.date || "", packBy: packByOf(o, db), dlvMode: o.dlvMode || "", city: d.city || "",
    engrave: !!o.engrave, card: !!o.card, notes: String(o.notes || "").slice(0, 600), lines, types: Array.isArray(o.types) ? o.types.map(t => ({ name: t.name, boxes: +t.boxes || 0 })) : null,
    hasImg: !!o.cardImg || (o.types || []).some(t => t.cardImg), imgs: Array.isArray(o.types) && o.types.length > 1 ? o.types.map((t, i) => ({ type: t.name || "", i, has: !!t.cardImg })) : null, ful: o.status === "approved" ? whMerged(o, w) : "", paused: o.status !== "approved", test: !!o.test, needAddr: whNeedAddr(o),
    take: w?.take || null, team: (w?.team || []).slice(0, 12), checks, stale, ver, changed: !!(w?.take && w.seen && w.seen !== ver) || stale.length > 0,
    needSample: whNeedSample(o), sampleOk: whSampleOk(o, w), needCarton: whNeedCarton(o), carton: !!w?.carton?.photo,
    samples: whTypes(o).map(t => { const x = w?.samples?.[t]; return { type: t, boxes: t ? (+(o.types || []).find(y => y.name === t)?.boxes || 0) : (+o.boxes || 0), st: x?.st || "", note: x?.note || "", by: x?.by || "", at: x?.at || "" }; }),
    packed: Math.min(+o.boxes || 0, +w?.packed || 0), shipped: ships.reduce((t, x) => t + x.boxes, 0), ships,
    issues: (w?.issues || []).slice(-20).map(x => ({ id: x.id || x.at, at: x.at, by: x.by, t: x.t || "", ...(x.orig ? { orig: x.orig } : {}), photo: !!x.photo, kind: x.kind || "other", name: x.name || "", qty: +x.qty || 0, st: x.st || "open", reply: x.reply || "" })) }; }
// the customer's update e-mail when the warehouse marks an order ready / shipped (same wording as the back office)
function custText(o, f) {
  const first = (o.customer?.name || "").trim().split(" ")[0], org = o.customer?.org ? ` של ${o.customer.org}` : "", hi = `שלום${first ? " " + first : ""},`;
  const link = o.lateKey ? `https://build.noyaglobal.com/addr.html?ref=${encodeURIComponent(o.ref)}&k=${o.lateKey}` : "", sign = `${link ? `\nמצב ההזמנה בכל רגע: ${link}` : ""}\nנויה במתנה 🎁`;
  if (f === "ready") return o.dlvMode === "pickup" ? `${hi}\nההזמנה ${o.ref}${org} מוכנה לאיסוף ✓\nהענבר 1, ברקן. ניווט: https://waze.com/ul?q=${encodeURIComponent("הענבר 1 ברקן")}&navigate=yes${sign}`
    : `${hi}\nההזמנה ${o.ref}${org} ארוזה ומוכנה ✓ ותצא למשלוח בקרוב.${sign}`;
  if (f === "shipped") return o.dlvMode === "pickup" ? `${hi}\nתודה שאספת את ההזמנה ${o.ref} ✓ שיהיה בהצלחה עם המתנות!${sign}`
    : `${hi}\nההזמנה ${o.ref}${org} יצאה למשלוח 🚚\n${["indiv", "vip"].includes(o.dlvMode) ? "כל מארז יגיע ישירות למקבל שלו." : "נעדכן אם יהיה צורך בתיאום מול איש הקשר."}${sign}`;
  return ""; }
// a short confirmation to the customer (only when an e-mail was given and a sending domain is set up in Resend – otherwise nothing happens)
async function custConfirmMail(o) {
  const c = o.customer || {}, to = String(c.email || o.email || "").trim(); if (!to) return { ok: false };
  const first = String(c.name || "").trim().split(" ")[0];
  const text = `שלום${first ? " " + first : ""},\n\nתודה! ההזמנה שלכם התקבלה אצלנו ✓\nמספר הזמנה: ${o.ref}\n\nיועץ/ת המארזים יחזרו אליכם תוך יום עסקים לאישור סופי, ורק אחריו ההזמנה נכנסת לייצור.\n\nלכל שאלה: 054-3219070 · moshe@noyaglobal.com\n\nבאהבה,\nנויה במתנה 💜\n"לא הכמות שאנחנו נותנים היא שקובעת, אלא כמות האהבה שאנחנו מכניסים לתוך הנתינה."`;
  return sendCustMail(to, `ההזמנה ${o.ref} התקבלה – נויה במתנה`, text); }
async function sendCustMail(to, subject, text) {
  to = String(to || "").trim(); if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to) || !text) return { ok: false, error: "חסר מייל או תוכן" };
  const key = process.env.RESEND_API_KEY; if (!key) return { ok: false, error: "חסר RESEND_API_KEY" };
  const from = process.env.CUSTOMER_FROM || ""; if (!from) return { ok: false, error: "עוד לא אומת דומיין שליחה (noyaglobal.com) ב-Resend" };
  const html = `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:16px;line-height:1.7;color:#3f271c;white-space:pre-wrap">${escH(text).replace(/(https:\/\/[^\s<]+)/g, '<a href="$1">$1</a>')}</div>`;
  try { const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [to], reply_to: process.env.NOTIFY_EMAIL || "moshe@noyaglobal.com", subject, html, text }) });
    const j = await r.json().catch(() => ({})); return r.ok ? { ok: true } : { ok: false, error: j.message || ("status " + r.status) }; } catch (e) { return { ok: false, error: String(e.message || e) }; } }
const WH_PHOTO = "office/wh/photo/";
// ---------- translation for the packing station (English / Arabic) ----------
// product names, box types, notes and messages are translated once by AI and kept (encrypted) – the next time they come from the cache
const TR_PREFIX = "office/wh/i18n/", TR_LANGS = { en: "English", ar: "Arabic", he: "Hebrew" };
let trMem = null, trMemAt = 0;
async function trRead() {
  if (trMem && Date.now() - trMemAt < 60e3) return trMem;
  try { const { blobs } = await list({ prefix: TR_PREFIX }); const b = blobs.sort((x, y) => new Date(y.uploadedAt) - new Date(x.uploadedAt))[0];
    trMem = b ? JSON.parse(decrypt(Buffer.from(await (await fetch(b.url, { cache: "no-store" })).arrayBuffer())).toString()) : {}; } catch (e) { trMem = trMem || {}; }
  trMemAt = Date.now(); return trMem; }
async function trWrite(map) { try { const { blobs: old } = await list({ prefix: TR_PREFIX });
    await put(TR_PREFIX + "map.bin", encrypt(Buffer.from(JSON.stringify(map))), { access: "public", contentType: "application/octet-stream", addRandomSuffix: true });
    const del0 = old.map(b => b.url); if (del0.length) await del(del0).catch(() => {}); trMem = map; trMemAt = Date.now(); } catch (e) {} }
async function aiTranslate(texts, to) {
  const key = process.env.OPENAI_API_KEY; if (!key || !texts.length) return null;
  const models = [process.env.WH_TR_MODEL, "gpt-4.1-mini", "gpt-4o-mini"].filter(Boolean);
  const rule = to === "ar" ? "Write everything in Arabic script only – no Latin letters at all: transliterate brand and model words into Arabic letters (NOYA → نويا, HOME → هوم, Classic → كلاسيك, VIP → في آي بي). Keep digits 0-9 and sizes (e.g. 25 سم, 500 مل). Names of companies, organizations, people and Israeli cities: write them so they can be read aloud – transliterate the name (תל אביב → تل أبيب, מזרחי טפחות → مزراحي طفحوت) and translate only common words such as בנק → بنك, עיריית → بلدية."
    : to === "en" ? "Product names: natural, short, clear for a packer; keep brand words (NOYA, HOME, Classic) and numbers."
    : "Write in Hebrew; keep numbers.";
  const sys = `You translate short texts for warehouse workers who pack corporate gift boxes in Israel. Translate each item from ${to === "he" ? "Arabic or English" : "Hebrew"} into ${TR_LANGS[to]}. ${rule} Keep emojis. Never add explanations. Reply with JSON {"items":[...]} – same count and order as the input.`;
  for (const model of models) {
    try { const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 25000);
      const r = await fetch("https://api.openai.com/v1/chat/completions", { method: "POST", signal: ctl.signal, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, temperature: 0, response_format: { type: "json_object" }, messages: [{ role: "system", content: sys }, { role: "user", content: JSON.stringify({ items: texts }) }] }) });
      clearTimeout(tm); if (!r.ok) continue; const j = await r.json(); const out = JSON.parse(j.choices?.[0]?.message?.content || "{}").items;
      if (Array.isArray(out) && out.length === texts.length) return out.map(x => String(x || "").slice(0, 800)); } catch (e) {} }
  return null; }
// texts → their translation (from the cache; what's missing is translated now, up to ~120 per request)
async function trMap(texts, to) {
  const want = [...new Set(texts.map(t => String(t || "").trim()).filter(t => t && (to === "he" ? !/[\u0590-\u05FF]/.test(t) : /[\u0590-\u05FF]/.test(t))))];
  if (!want.length || !TR_LANGS[to]) return {};
  const bucket = to === "ar" ? "ar2" : to, map = await trRead(), m = map[bucket] = map[bucket] || {}; const miss = want.filter(t => !(t in m)).slice(0, 120);
  if (miss.length) { let ch = false; for (let i = 0; i < miss.length; i += 40) { const part = miss.slice(i, i + 40), out = await aiTranslate(part, to);
      if (out) { part.forEach((t, k) => { if (out[k]) { m[t] = out[k]; ch = true; } }); } else break; }
    if (ch) await trWrite(map); }
  return Object.fromEntries(want.filter(t => m[t]).map(t => [t, m[t]])); }
// ---------- Moshe approves a sample box straight from the phone notification (signed links: they work only for that sample photo, 3 days) ----------
const SITE = "https://build.noyaglobal.com";
const whqSig = (kind, id, t, photo, exp) => crypto.createHmac("sha256", whKey()).update(["whq", kind, id, t, photo, exp].join("|")).digest("base64url").slice(0, 32);
function whqLinks(id, t, photo) { const exp = String(Date.now() + 3 * 864e5), q = k => `${SITE}/api/office?a=${k === "img" ? "whqimg" : "whq"}&id=${encodeURIComponent(id)}&t=${encodeURIComponent(t)}&p=${encodeURIComponent(photo)}&e=${exp}&s=${whqSig(k, id, t, photo, exp)}`;
  return { ok: q("ok"), img: q("img") }; }
function whqValid(req, kind) { const id = String(req.query.id || ""), t = String(req.query.t || ""), photo = String(req.query.p || ""), exp = String(req.query.e || ""), sig = String(req.query.s || "");
  const good = whqSig(kind, id, t, photo, exp); if (!(+exp > Date.now()) || sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null; return { id, t, photo }; }
// Moshe's decision on a sample box (from the back office or from the notification); the warehouse tablets are told at once
async function whDecide(id, t, stv, note, onlyPhoto) { const uid = "adm-" + crypto.randomUUID().slice(0, 20); let done = null;
  const st = await updateWh(s => { const x = s.orders[id]?.samples?.[t]; if (!x) return s; if (onlyPhoto && (x.photo !== onlyPhoto || x.st !== "wait")) return s;
    x.st = stv === "ok" ? "ok" : "fix"; x.note = String(note || "").slice(0, 300); x.decidedAt = new Date().toISOString(); done = { st: x.st, at: x.decidedAt, note: x.note };
    if (x.st === "ok") { const w = s.orders[id]; w.packed = Math.max(+w.packed || 0, Object.values(w.samples).filter(y => y.st === "ok").length); }   // the sample box itself is one of the boxes
    (s.orders[id].log ??= []).push({ at: x.decidedAt, by: "משה", t: x.st === "ok" ? `✓ מארז הדוגמה${t ? " – " + t : ""} אושר` : `✕ מארז הדוגמה${t ? " – " + t : ""}: לתקן${x.note ? " – " + x.note : ""}` });
    (s.u ??= []).push(uid); return s; }, uid);
  if (done) { let org = ""; try { const { db } = await readDb(); const o = (db?.orders || []).find(y => y.id === id); org = o?.customer?.org || o?.customer?.name || ""; } catch (e) {}
    await whNotify(done.st === "ok" ? "✅ משה אישר את מארז הדוגמה – ממשיכים לארוז" : "✕ משה ביקש לתקן את מארז הדוגמה", [org, t, done.note].filter(Boolean).join(" · "), `s|${id}|${t}|${done.at}`).catch(() => {}); }
  return { st, done }; }
// ---------- warehouse tablets: notifications (Web Push) — one list for all the warehouse's devices, each in its packer's language ----------
const WH_SUBS = "__wh__";
async function whNotify(title, body, key) {
  try { const { st: s0 } = await readAgn(); if (s0.whn?.[key]) return { ok: true, dup: true };   // already rang (no write)
    let dup = false; const st = await updateAgn(s => { s.whn ??= {}; if (s.whn[key]) { dup = true; return s; } s.whn[key] = new Date().toISOString();
      Object.keys(s.whn).forEach(k => { if (Date.now() - new Date(s.whn[k]).getTime() > 7 * 864e5) delete s.whn[k]; }); return s; });
    const subs = st.subs[WH_SUBS] || []; if (dup || !subs.length) return { ok: true, push: 0 };
    const wp = (await import("web-push")).default; const v = await vapid(); wp.setVapidDetails("mailto:moshe@noyaglobal.com", v.pub, v.priv);
    const langs = [...new Set(subs.map(x => x.lang || "he"))], tx = {};
    for (const l of langs) { if (l === "he") { tx[l] = { title, body }; continue; } try { const m = await trMap([title, body].filter(Boolean), l); tx[l] = { title: m[title.trim()] || title, body: body ? (m[body.trim()] || body) : "" }; } catch (e) { tx[l] = { title, body }; } }
    const gone = []; let sent = 0;
    await Promise.all(subs.map(async x => { const m = tx[x.lang || "he"] || tx.he || { title, body };
      try { await wp.sendNotification(x.sub, JSON.stringify({ title: m.title, body: m.body, url: "/warehouse", tag: "wh-" + key, icon: "/img/wh-icon-192.png", wh: 1 }), { TTL: 86400, urgency: "high" }); sent++; }
      catch (e) { if ([404, 410].includes(e.statusCode)) gone.push(x.sub.endpoint); } }));
    if (gone.length) await updateAgn(s => { s.subs[WH_SUBS] = (s.subs[WH_SUBS] || []).filter(x => !gone.includes(x.sub.endpoint)); return s; }).catch(() => {});
    return { ok: true, push: sent }; } catch (e) { return { ok: false }; } }
// ---------- customers from iCount → the builder (nightly + "sync now"): consultants find any existing customer and fill the form in one tap ----------
// iCount stays the master: we only read; the one write is filling a field that is EMPTY on the iCount card (never overwriting) – Moshe, Dec 2026
const IC_DIR = "office/icclients/dir";   // saved with a random suffix → always looked up by this prefix (the first version looked for the exact name and never found the file)
async function readIcDir() { try { const { blobs } = await list({ prefix: IC_DIR, limit: 1000 }); if (!blobs.length) return { at: "", list: [] };
    blobs.sort((x, y) => new Date(y.uploadedAt) - new Date(x.uploadedAt)); const r = await fetch(blobs[0].url, { cache: "no-store" });
    return JSON.parse(decrypt(Buffer.from(await r.arrayBuffer())).toString()); } catch (e) { return { at: "", list: [] }; } }
async function writeIcDir(d) { const b = await put(IC_DIR + ".bin", encrypt(Buffer.from(JSON.stringify(d))), { access: "public", contentType: "application/octet-stream", addRandomSuffix: true });
  try { const { blobs } = await list({ prefix: IC_DIR, limit: 1000 }); const legacy = (await list({ prefix: "office/icount-clients", limit: 1000 })).blobs;   // files of the first version (never read)
    const old = [...blobs.filter(x => x.url !== b.url), ...legacy].map(x => x.url); if (old.length) await del(old); } catch (e) {} }
async function icCall(m, body) { const tok = process.env.ICOUNT_TOKEN; if (!tok) throw new Error("חסר ICOUNT_TOKEN ב-Vercel");
  const r = await fetch("https://api.icount.co.il/api/v3.php/" + m, { method: "POST", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({})); if (j.status === false) throw new Error(j.reason || j.error || "iCount"); return j; }
const icStr = v => String(v ?? "").trim();
// a customer card from iCount – the field names aren't fixed (phone may be mobile / phone / contact_phone…, a contact may sit in a list),
// so every value in the card is read and matched by its name
function icFlat(o, out = [], pre = "", d = 0) { if (!o || typeof o !== "object" || d > 3) return out;
  for (const [k, v] of Object.entries(o)) { const key = (pre ? pre + "." : "") + k;
    if (v && typeof v === "object") icFlat(Array.isArray(v) ? v.slice(0, 3) : v, out, key, d + 1); else { const t = icStr(v); if (t && t !== "0" && t !== "null") out.push([key.toLowerCase(), t]); } }
  return out; }
function icCard(id, c, info) { const F = icFlat({ ...(c || {}), ...(info || {}) }), leaf = k => k.split(".").pop();
  const get = (...res) => { for (const re of res) { const hit = F.find(([k]) => re.test(leaf(k)) || re.test(k)); if (hit) return hit[1]; } return ""; };
  const org = get(/^client_name$/, /^company_name$/, /^name$/);
  const first = get(/^(contact_)?first_?name$/, /^fname$/), last = get(/^(contact_)?last_?name$/, /^lname$/);
  const phone = get(/^(mobile|cellular|cell_?phone|contact_mobile)$/, /^(phone|client_phone|contact_phone|bus_phone|tel|telephone)$/, /(mobile|phone|cell|tel)/).replace(/[^\d+\-\s]/g, "").trim();
  const email = get(/^(email|client_email|contact_email|bus_email)$/, /e?mail/).toLowerCase();
  const city = get(/^(bus_city|city|client_city)$/, /city/);
  const st = get(/^(bus_street|street|client_street|address|bus_address)$/, /(street|address)/), no = get(/^(bus_no|street_no|house_no|bus_house|number)$/);
  return { id: +id, org, name: get(/^(contact_person|contact_name|contact_full_name)$/) || [first, last].filter(Boolean).join(" "),
    phone: /\d{7}/.test(phone.replace(/\D/g, "")) ? phone : "", email: email.includes("@") ? email : "", vat: get(/^(vat_id|vat|company_id|hp)$/).replace(/\D/g, ""),
    city, street: [st, no && !st.includes(no) ? no : ""].filter(Boolean).join(" ") }; }
async function syncIcClients(budgetMs = 200e3) { const t0 = Date.now(), d = await readIcDir(), by = new Map((d.list || []).map(c => [c.id, c]));
  const j = await icCall("client/get_list", {}); const raw = j.clients || j.data?.clients || {}; const all = Array.isArray(raw) ? raw : Object.values(raw);
  const seen = new Set(); let added = 0;
  for (const c of all) { const id = +c.client_id || +c.id; if (!id) continue; seen.add(id); const prev = by.get(id);
    const base = icCard(id, c); if (!prev) { by.set(id, { ...base, infoAt: "" }); added++; } else { for (const k of Object.keys(base)) if (base[k]) prev[k] = base[k]; } }
  for (const id of [...by.keys()]) if (!seen.has(id)) by.delete(id);   // deleted in iCount → gone here too
  // details (phone, contact, address) come from client/info – a few at a time, oldest first, within the time budget; the rest next night
  const todo = [...by.values()].filter(c => !c.infoAt || c.v !== 3 || Date.now() - new Date(c.infoAt).getTime() > 7 * 864e5).sort((x, y) => String(x.infoAt).localeCompare(String(y.infoAt)));   // v2 = read with the field-name matcher
  let keys = d.keys || [];
  let det = 0, errs = 0, lastErr = ""; let empty = 0; for (let k = 0; k < todo.length && Date.now() - t0 < budgetMs; k += 2) await Promise.all(todo.slice(k, k + 2).map(async c => {   // 2 at a time: iCount answered blank cards to bursts of 6
    try { const r = await icCall("client/info", { client_id: c.id }); const info = r.client_info; if (!info || typeof info !== "object") { empty++; return; } const x = icCard(c.id, {}, info);
      for (const k2 of Object.keys(x)) if (x[k2]) c[k2] = x[k2]; c.infoAt = new Date().toISOString(); c.v = 3; det++;
      if (!keys.length) keys = [...new Set(icFlat(info).map(([k]) => k))].slice(0, 80); } catch (e) { errs++; if (!lastErr) lastErr = String(e.message || e).slice(0, 200); } }));
  const out = { at: new Date().toISOString(), list: [...by.values()], keys, errs, lastErr }; await writeIcDir(out);
  return { ok: true, total: out.list.length, added, details: det, errs, empty, lastErr, withPhone: out.list.filter(c => c.phone).length, left: todo.filter(c => c.v !== 3).length }; }
// on an iCount document for an existing card: fill only what is empty there (phone / e-mail / company number)
async function icFillEmpty(id, cu) { try { if (!(+id > 0) || !cu) return; const d = await readIcDir(), c = (d.list || []).find(x => x.id === +id); if (!c || !c.infoAt) return;
    const upd = {}; const ph = icStr(cu.phone), em = icStr(cu.email).toLowerCase(), vat = icStr(cu.vat).replace(/\D/g, "");
    if (!c.phone && ph) upd.mobile = ph; if (!c.email && em) upd.email = em; if (!c.vat && vat.length >= 8) upd.vat_id = vat;
    if (!Object.keys(upd).length) return; await icCall("client/update", { client_id: +id, ...upd });
    if (upd.mobile) c.phone = ph; if (upd.email) c.email = em; if (upd.vat_id) c.vat = vat; await writeIcDir(d); } catch (e) {} }
const whPhotoOk = u => { try { const x = new URL(u); return x.protocol === "https:" && x.hostname.endsWith(".blob.vercel-storage.com") && x.pathname.startsWith("/" + WH_PHOTO); } catch (e) { return false; } };
let whFails = [], whLock = 0;
// money / key problems with the AI model → one e-mail to Moshe a day + a banner in the Command Center
const AI_MONEY = /credit balance|too low|billing|insufficient|quota|invalid x-api-key|authentication|permission|api key|ANTHROPIC_API_KEY/i;
async function aiAlert(errors) {
  const bad = (errors || []).find(e => AI_MONEY.test(e)); if (!bad) return null;
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
  const credit = /credit|too low|billing|insufficient|quota/i.test(bad);
  const text = credit ? "נגמר הקרדיט של Claude, ולכן צוות ה-AI לא רץ. כל שאר המערכת עובדת כרגיל." : "מפתח Claude לא עובד, ולכן צוות ה-AI לא רץ. כל שאר המערכת עובדת כרגיל.";
  const { store } = await readAi();
  if (store.alert?.day === today) return store.alert;
  const alert = { day: today, at: new Date().toISOString(), credit, text };
  await updateAi(st => { st.alert = alert; return st; });
  await notify(credit ? "⚠️ נגמר הקרדיט של צוות ה-AI" : "⚠️ מפתח Claude לא עובד", `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#3f271c"><p><b>${escH(text)}</b></p><p>${credit ? "מה לעשות: להיכנס ל-platform.claude.com ← Billing ולטעון קרדיט (או להפעיל טעינה אוטומטית). אם המנוי מחובר – הקרדיט יתחדש בתחילת החודש." : "מה לעשות: לבדוק ב-Vercel שהמפתח ANTHROPIC_API_KEY נכון ופעיל ב-platform.claude.com."}</p><p style="color:#8a7563;font-size:13px">ההודעה נשלחת פעם אחת ביום לכל היותר.</p></div>`).catch(() => {});
  return alert;
}
// customer prices as the builder shows them (saved catalogue, else the built-in one in index.html): builder id → price before VAT
async function builderPrices() {
  try { const c = await readCatalog(); if (c?.products?.length) return Object.fromEntries(c.products.filter(p => +p.price > 0).map(p => [String(p.id), +p.price])); } catch (e) {}
  try { const html = await readFileFs(pathMod.join(process.cwd(), "index.html"), "utf8"); const m = /const P=(\[.*?\]);\n/s.exec(html); if (m) return Object.fromEntries(JSON.parse(m[1]).filter(p => +p.price > 0).map(p => [String(p.id), +p.price])); } catch (e) {}
  return {};
}
const cronAuth = req => process.env.CRON_SECRET ? req.headers.authorization === `Bearer ${process.env.CRON_SECRET}` : /vercel-cron/i.test(req.headers["user-agent"] || "");

const blobUrlOk = u => { try { const x = new URL(u); return x.protocol === "https:" && x.hostname.endsWith(".blob.vercel-storage.com") && x.pathname.startsWith("/" + DOC_PREFIX); } catch (e) { return false; } };

// ---------- AI extraction of import documents (uses the OPENAI_API_KEY already set for the designer) ----------
export const config = { maxDuration: 300 };
const EXTRACT_MODELS = [...new Set([process.env.OPENAI_EXTRACT_MODEL, "gpt-5-mini", "gpt-4.1"].filter(Boolean))];
const nn = t => ({ type: [t, "null"] });
const SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["docType", "supplier", "orderNo", "date", "currency", "incoterm", "items", "extraCosts", "goodsTotal", "grandTotal", "deposit", "totalCartons", "totalCbm", "notes"],
  properties: {
    docType: { type: "string", description: "proforma | commercial_invoice | packing_list | bill_of_lading | customs | freight_invoice | other" },
    supplier: nn("string"), orderNo: nn("string"), date: { ...nn("string"), description: "YYYY-MM-DD" },
    currency: { ...nn("string"), description: "ISO code of the prices, e.g. USD, CNY, EUR, ILS" },
    incoterm: nn("string"),
    items: { type: "array", items: { type: "object", additionalProperties: false,
      required: ["itemNo", "name", "size", "qty", "unitPrice", "amount", "isSet", "setParts", "pcsPerCarton", "cartons", "cbm", "packing"],
      properties: {
        itemNo: nn("string"), name: { type: "string" }, size: nn("string"),
        qty: { ...nn("number"), description: "quantity of priced units (for a set: number of sets)" },
        unitPrice: nn("number"), amount: nn("number"),
        isSet: { type: "boolean", description: "true when several items share ONE unit price/amount (sold together as a set)" },
        setParts: { type: "array", items: { type: "string" }, description: "the parts of the set, e.g. ['small 19cm','big 25cm']" },
        pcsPerCarton: nn("number"), cartons: nn("number"), cbm: nn("number"), packing: nn("string") } } },
    extraCosts: { type: "array", items: { type: "object", additionalProperties: false, required: ["label", "amount", "currency"],
      properties: { label: { type: "string" }, amount: { type: "number" }, currency: nn("string") } },
      description: "charges outside the goods lines: freight to port, service fees, bank fees, etc. NOT deposits" },
    goodsTotal: nn("number"), grandTotal: nn("number"), deposit: nn("number"),
    totalCartons: nn("number"), totalCbm: nn("number"),
    notes: { type: "array", items: { type: "string" }, description: "short Hebrew notes about anything unusual or unclear" } } };
const EXTRACT_PROMPT = `You read import documents for an Israeli gift company (proforma invoices, commercial invoices, packing lists, customs and freight papers).
Extract every goods line exactly as written. Rules:
- When one unit price and amount cover two or more rows (e.g. a small and a big size priced together), return ONE item with isSet=true, the shared qty/unitPrice/amount, and the parts in setParts. Sum their cartons and CBM.
- Numbers as plain numbers (no currency symbols or thousands separators). Use null when a value is missing.
- Keep the supplier's own item number in itemNo and a clear English or Hebrew product name in name.
- extraCosts: freight, service/platform fees, bank charges and similar listed outside the goods lines. Never include the deposit there; put it in deposit.
- notes: short Hebrew remarks, e.g. totals that do not add up or anything you were unsure about.`;
async function extractWithAI(content) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error("OPENAI_API_KEY לא מוגדר בשרת");
  let last;
  for (const model of EXTRACT_MODELS) {
    const r = await fetch("https://api.openai.com/v1/responses", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, input: [{ role: "user", content: [...content, { type: "input_text", text: EXTRACT_PROMPT }] }],
        text: { format: { type: "json_schema", name: "import_document", strict: true, schema: SCHEMA } } }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      const txt = j.output_text || (j.output || []).flatMap(o => o.content || []).find(c => c.type === "output_text")?.text;
      if (!txt) throw new Error("ה-AI לא החזיר תשובה");
      return { ...JSON.parse(txt), model };
    }
    last = j?.error?.message || `OpenAI ${r.status}`;
    if (!(r.status === 404 || /model/i.test(last))) break;   // only fall back to the next model when the model itself is the problem
  }
  throw new Error(last);
}

const SHOW_CURRENT = SHOW_PREFIX + "current.json";   // fixed path → read by URL, no Blob operation
// ---- 777 on the slot machine → Noya donates 21 hot meals to "האור של אורי" (the owner marks each one as sent; the public counter shows only sent ones)
const JACK_CUR = "public/jackpot/state.json", JACK_ODDS = +(process.env.JACKPOT_ODDS || 777), JACK_GAP = 7 * 24 * 3600e3, JACK_MEALS = 21;
let spinDay = "", spinIp = new Map();
async function readJack() {
  const host = blobHost();
  if (host) { try { const r = await fetch(host + JACK_CUR + "?t=" + Date.now(), { cache: "no-store" }); if (r.ok) { const j = await r.json(); return { meals: +j.meals || 0, wins: Array.isArray(j.wins) ? j.wins : [] }; } } catch (e) {} }
  return { meals: 0, wins: [] };
}
// ---- "book a call with a gift-box consultant": taken slots are public (date+time only, no personal data)
const CALLS_CUR = "public/calls/taken.json";
async function readCalls() { const host = blobHost(); if (host) { try { const r = await fetch(host + CALLS_CUR + "?t=" + Date.now(), { cache: "no-store" }); if (r.ok) { const j = await r.json(); return Array.isArray(j.taken) ? j.taken : []; } } catch (e) {} } return []; }
const okSlot = v => /^\d{4}-\d{2}-\d{2} \d{1,2}:\d{2}$/.test(String(v || ""));
async function takeSlot(slot) { const today = new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 10);
  const t = (await readCalls()).filter(x => okSlot(x) && x.slice(0, 10) >= today);
  if (t.includes(slot)) return false; t.push(slot);
  await put(CALLS_CUR, JSON.stringify({ taken: t.slice(-500), savedAt: new Date().toISOString() }), { access: "public", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 0 }); return true; }
function callMail(o) { const c = o.customer || {}, [d, tm] = String(o.slot).split(" "), [Y, M, D] = d.split("-");
  const when = `${+D}.${+M}.${Y} בשעה ${tm}`;
  return notify(`📞 בקשת שיחה ${when} – ${[c.name, c.org].filter(Boolean).join(" · ") || "לקוח"}`,
    `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#3f271c">
     <p style="font-size:17px"><b>לקוח קבע שיחה עם יועץ/ת מארזים</b> · ${escH(o.ref)}</p>
     <p>🗓 <b>${escH(when)}</b> (20 דקות)</p>
     <p>👤 ${escH(c.name)}${c.org ? ` · ${escH(c.org)}` : ""}<br>📞 <a href="tel:${escH(c.phone)}">${escH(c.phone)}</a></p>
     ${o.note ? `<p>💬 ${escH(String(o.note).slice(0, 600))}</p>` : ""}
     ${o.text ? `<pre style="white-space:pre-wrap;font-family:Arial,sans-serif;background:#faf6f1;padding:10px;border-radius:8px">${escH(String(o.text).slice(0, 3000))}</pre>` : ""}
     <p>הבקשה מחכה בממשק הניהול ← הזמנות ← לידים (לחצו "בדיקת הזמנות חדשות"). שם משבצים מי מתקשר: משה, אפרת או ליגי.</p></div>`); }
// ---- story shares from the builder → Noya donates ₪18 (one hot meal) to "האור של אורי" per share, up to SHARE_CAP a month (the owner pays it monthly by the counter)
const SHARE_CUR = "public/share/state.json", SHARE_CAP = +(process.env.SHARE_CAP || 100);
let shareDay = "", shareIp = new Set();
const ilMonth = () => new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 7);
async function readShare() {
  const host = blobHost();
  if (host) { try { const r = await fetch(host + SHARE_CUR + "?t=" + Date.now(), { cache: "no-store" }); if (r.ok) { const j = await r.json(); return { total: +j.total || 0, months: j.months && typeof j.months === "object" ? j.months : {} }; } } catch (e) {} }
  return { total: 0, months: {} };
}
const shareOut = s => { const m = +s.months[ilMonth()] || 0; return { total: s.total, month: m, cap: SHARE_CAP, left: Math.max(0, SHARE_CAP - m), months: s.months }; };
// e-mail alert to the owner (Resend). Needs RESEND_API_KEY in Vercel; NOTIFY_EMAIL / NOTIFY_FROM are optional.
async function notify(subject, html) {
  const key = process.env.RESEND_API_KEY; if (!key) return { ok: false, error: "no key" };
  try {
    const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: process.env.NOTIFY_FROM || "מכונת המארזים של נויה <onboarding@resend.dev>", to: [process.env.NOTIFY_EMAIL || "moshe@noyaglobal.com"], subject, html }) });
    const j = await r.json().catch(() => ({})); return r.ok ? { ok: true } : { ok: false, error: j.message || ("status " + r.status) };
  } catch (e) { return { ok: false, error: String(e.message || e) }; }
}
const jackMail = (w, test) => notify((test ? "בדיקה: " : "") + "🎰 יצא 777 במכונת המארזים – 21 ארוחות ל\"האור של אורי\"",
  `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:16px;line-height:1.6;color:#3f271c">
   <p>💜 <b>יצאו שלושה 7 במכונת המארזים${test ? " (מייל בדיקה)" : ""}</b></p>
   <p>הלקוח ראה את ההודעה שנויה במתנה תעביר <b>21 ארוחות חמות</b> למיזם "האור של אורי".</p>
   <p>זמן: ${new Date(w.at).toLocaleString("he-IL", { timeZone: "Asia/Jerusalem" })}</p>
   <p>אחרי שהעברת את התרומה: ממשק הניהול ← הזמנות ← "✓ העברנו את התרומה". רק אז המונה באתר עולה ב-21.</p></div>`);
// phone push on every new order (ntfy.sh – free app; the topic name is set in the back office settings, empty = off)
async function ntfyPush(title, body, topic, click, extra) {
  try { if (!topic) { const { db } = await readDb(); topic = db?.settings?.ntfyTopic; }
    topic = String(topic || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60); if (!topic) return { ok: false, error: "אין ערוץ" };
    const r = await fetch("https://ntfy.sh/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ topic, title: String(title).slice(0, 200), message: String(body).slice(0, 1000), tags: ["gift"], priority: 4, click: click || "https://build.noyaglobal.com/admin", ...(extra?.attach ? { attach: extra.attach, filename: "sample.jpg" } : {}), ...(extra?.actions ? { actions: extra.actions } : {}) }) });
    return { ok: r.ok, error: r.ok ? "" : "status " + r.status };
  } catch (e) { return { ok: false, error: String(e.message || e) }; } }
function orderPush(o) { const c = o.customer || {}, n = Math.max(1, +o.boxes || 1), goods = Math.round((+o.perBox || 0) * n), q = o.kind === "quote";
  return ntfyPush(`${o.test ? "🧪 תרגול · " : ""}${q ? "📝 הצעת מחיר" : "🎁 הזמנה חדשה"} · ${c.org || c.name || "לקוח"}`, `${o.ref} · ${n} מארזים${goods ? ` · ₪${goods.toLocaleString("he-IL")} לפני מע״מ` : ""}${o.agent ? ` · ${String(o.agent).slice(0, 40)}` : ""}`, undefined, "https://build.noyaglobal.com/admin?ref=" + encodeURIComponent(o.ref),
    // ✓ מאשר: opens the back office, which approves only if nothing blocks (box picture, price…); otherwise it opens the order for review
    q ? undefined : { actions: [{ action: "view", label: "✓ מאשר", url: "https://build.noyaglobal.com/admin?approve=" + encodeURIComponent(o.ref), clear: true }, { action: "view", label: "פתיחה לבדיקה", url: "https://build.noyaglobal.com/admin?ref=" + encodeURIComponent(o.ref) }] }); }
// e-mail to the owner on every new order / quote from the builder (same Resend key as the 777 alert)
const mailedRefs = new Set();
const escH = v => String(v ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function orderMail(o) {
  const c = o.customer || {}, q = o.kind === "quote", n = Math.max(1, +o.boxes || 1);
  const goods = Math.round((+o.perBox || 0) * n);
  const who = [c.name, c.org].filter(Boolean).join(" · ") || "לקוח", ag = o.agent ? ` · ${String(o.agent).slice(0, 40)}` : "";
  const types = Array.isArray(o.types) && o.types.length > 1 ? o.types.map(t => `${escH(t.name)}: ${+t.boxes || 0} מארזים`).join(" | ") : "";
  return notify(`${o.test ? "🧪 תרגול · " : ""}${q ? "📝 הצעת מחיר" : "🛒 הזמנה חדשה"} ${o.ref} – ${who}${ag} · ${n} מארזים${goods ? ` · ₪${goods.toLocaleString("he-IL")} לפני מע״מ` : ""}`,
    `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#3f271c">
     <p style="font-size:17px"><b>${q ? "הצעת מחיר חדשה מהבונה" : "הזמנה חדשה מהבונה"}</b> · ${escH(o.ref)}</p>
     <p>👤 ${escH(c.name)}${c.org ? ` · ${escH(c.org)}` : ""}${c.vat ? ` · ח.פ ${escH(c.vat)}` : ""}${o.agent ? `<br>🧑‍💼 יועץ/ת מארזים / הגעה: <b>${escH(o.agent)}</b>` : ""}${o.quoteRef ? `<br>📝 לפי הצעת מחיר <b>${escH(o.quoteRef)}</b>` : ""}<br>📞 ${escH(c.phone)}${c.email ? `<br>✉️ ${escH(c.email)}` : ""}</p>
     <p>📦 ${n} מארזים${o.perBox ? ` · ₪${escH(o.perBox)} למארז` : ""}${goods ? ` · סה״כ מוצרים ₪${goods.toLocaleString("he-IL")} לפני מע״מ` : ""}${types ? `<br>${types}` : ""}<br>🚚 ${escH(o.dlv?.name || "")}${o.dlv?.city ? ` · ${escH(o.dlv.city)}` : ""}</p>
     ${o.text ? `<pre style="white-space:pre-wrap;font-family:Arial,sans-serif;background:#faf6f1;padding:10px;border-radius:8px">${escH(String(o.text).slice(0, 4000))}</pre>` : ""}
     <p>היא כבר ממתינה בממשק הניהול ← הזמנות (לחצו "בדיקת הזמנות חדשות").</p></div>`);
}
// ---------- a consultant changed an order ("ההזמנות שלי"): e-mail to Moshe, like a new order, with what changed ----------
function agItemsOf(x) { const m = new Map(); if (!x) return m;
  if (Array.isArray(x.lines)) { x.lines.forEach(l => m.set((l.type ? l.type + ": " : "") + String(l.name || "").replace(/^אריזה:\s*/, "אריזה: "), +l.perBox || 1)); return m; }
  const T = Array.isArray(x.types) && x.types.length ? x.types : [{ name: "", items: x.items, pack: x.pack }];
  T.forEach(t => { const p = t.name ? t.name + ": " : ""; (t.items || []).forEach(([, nm, q]) => m.set(p + String(nm || ""), +q || 1)); if (t.pack?.name) m.set(p + "אריזה: " + t.pack.name, 1); }); return m; }
function agChanges(prev, dbo, o) {
  const was = prev || dbo, ch = []; if (!was) return ch;
  const A = agItemsOf(prev || dbo), B = agItemsOf(o);
  B.forEach((q, k) => { if (!A.has(k)) ch.push(`➕ ${k}${q > 1 ? ` × ${q}` : ""}`); else if (A.get(k) !== q) ch.push(`🔁 ${k}: היה ${A.get(k)} · עכשיו ${q} למארז`); });
  A.forEach((q, k) => { if (!B.has(k)) ch.push(`➖ ${k}`); });
  const wb = +(prev ? prev.boxes : dbo.boxes) || 0; if (wb !== (+o.boxes || 0)) ch.push(`📦 מארזים: היה ${wb} · עכשיו ${+o.boxes || 0}`);
  const wt = +(prev ? prev.total : dbo.gross) || 0; if (Math.abs(wt - (+o.total || 0)) > 0.5) ch.push(`💰 סה״כ כולל מע״מ: ₪${Math.round(+o.total || 0).toLocaleString("he-IL")}`);
  const wm = prev ? prev.dlv?.mode : dbo.dlvMode; if ((wm || "") !== (o.dlv?.mode || "")) ch.push(`🚚 אספקה: היה ${wm || "—"} · עכשיו ${o.dlv?.name || o.dlv?.mode || "—"}`);
  const wd = String((prev ? prev.date : dbo.date) || "").slice(0, 10); if (wd !== String(o.date || "").slice(0, 10)) ch.push(`📅 תאריך: היה ${wd || "—"} · עכשיו ${String(o.date || "").slice(0, 10) || "—"}`);
  const wc = (prev || dbo).customer || {}, nc = o.customer || {}; if (["name", "phone", "email", "org", "vat"].some(k => String(wc[k] || "") !== String(nc[k] || ""))) ch.push("👤 פרטי הלקוח עודכנו");
  return ch; }
function agEditMail(o, ch) {
  const c = o.customer || {}, e = o.agEdit || {}, n = Math.max(1, +o.boxes || 1), who = [c.org, c.name].filter(Boolean).join(" · ") || "לקוח";
  return notify(`${o.test ? "🧪 תרגול · " : ""}✏️ עדכון הזמנה ${o.ref} – ${who} · ${escH(e.by)} עדכנה${e.wasApproved ? " · חוזרת לאישורך" : ""}`,
    `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#3f271c">
     <p style="font-size:17px"><b>✏️ ${escH(e.by)} עדכנה את הזמנה ${escH(o.ref)}</b></p>
     ${e.wasApproved ? `<p style="background:#fff4dc;border:1px solid #c9a24f;padding:8px 10px;border-radius:8px"><b>ההזמנה הייתה מאושרת – העדכון החזיר אותה לאישור שלך.</b> המחסן לא מתחיל להכין אותה עד שתאשר שוב.</p>` : ""}
     <p>👤 ${escH(c.name)}${c.org ? ` · ${escH(c.org)}` : ""}${c.phone ? `<br>📞 ${escH(c.phone)}` : ""}<br>📦 ${n} מארזים${+o.total ? ` · סה״כ ₪${Math.round(+o.total).toLocaleString("he-IL")} כולל מע״מ` : ""}</p>
     <p><b>מה השתנה:</b></p><ul style="margin:0 0 10px;padding-inline-start:20px">${(ch.length ? ch : ["לא זוהה שינוי בתוכן ההזמנה"]).map(t => `<li>${escH(t)}</li>`).join("")}${e.note ? `<li>💬 ${escH(e.note)}</li>` : ""}</ul>
     ${o.text ? `<p><b>ההזמנה המעודכנת:</b></p><pre style="white-space:pre-wrap;font-family:Arial,sans-serif;background:#faf6f1;padding:10px;border-radius:8px">${escH(String(o.text).slice(0, 4000))}</pre>` : ""}
     <p><a href="https://build.noyaglobal.com/admin?ref=${encodeURIComponent(o.ref)}">פתיחת ההזמנה בממשק הניהול</a></p></div>`); }
// ---------- morning digest (Vercel Cron ~07:30 Israel): what is stuck today, by e-mail ----------
function digestOf(db) {
  const now = Date.now(), H = 36e5, D = 864e5, orders = Array.isArray(db?.orders) ? db.orders.filter(o => !o.test) : [];
  const ful = o => o.status !== "approved" ? "" : (o.ful || (o.engrave ? "engrave" : "packing"));
  const today = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Jerusalem" })); today.setHours(0, 0, 0, 0);
  const days = o => o.date ? Math.round((new Date(String(o.date).slice(0, 10) + "T00:00") - today) / D) : null;
  const open = o => !["cancelled", "lead", "won", "lost"].includes(o.status) && ful(o) !== "shipped";
  const who = o => escH(o.customer?.org || o.customer?.name || "") + ` <span style="color:#8a7563">${escH(o.ref || "")}</span>`;
  const G = [], g = (icon, title, items) => { if (items.length) G.push({ icon, title, items }); };
  g("⏳", "ממתינות לאישור שלך יותר מ-24 שעות", orders.filter(o => o.status === "pending" && now - new Date(o.createdAt) > 24 * H).map(o => `${who(o)} · ${o.boxes} מארזים`));
  g("⏰", "תאריך היעד קרוב (עד 3 ימים) ועוד לא מוכנה", orders.filter(o => o.status === "approved" && ["engrave", "packing"].includes(ful(o)) && days(o) !== null && days(o) <= 3)
    .sort((a, b) => days(a) - days(b)).map(o => { const d = days(o); return `${who(o)} · ${d < 0 ? `באיחור ${-d} ימים` : d === 0 ? "היום" : d === 1 ? "מחר" : `עוד ${d} ימים`}`; }));
  g("📎", "משלוח לכל מקבל – קובץ הכתובות עוד לא הגיע", orders.filter(o => ["pending", "approved"].includes(o.status) && open(o) && ["indiv", "vip"].includes(o.dlvMode) && !(o.addrFiles || []).length).map(o => `${who(o)} · ${escH(o.customer?.phone || "")}`));
  g("📦", "מוכנות יותר מיומיים ועוד לא יצאו", orders.filter(o => o.status === "approved" && ful(o) === "ready" && (() => { const l = [...(o.fulLog || [])].reverse().find(x => x.ful === "ready"); return l && now - new Date(l.at) > 48 * H; })()).map(who));
  g("📝", "הצעות מחיר שעומדות לפוג או פגו – לחזור ללקוח", orders.filter(o => o.status === "quote" && (() => { const a = (now - new Date(o.createdAt)) / D; return a >= 5 && a <= 14; })()).map(o => `${who(o)} · ${o.boxes} מארזים${o.agent ? ` · ${escH(o.agent)}` : ""} · ${escH(o.customer?.phone || "")}`));
  const approvedOpen = orders.filter(o => o.status === "approved" && ful(o) !== "shipped").length;
  return { G, approvedOpen, pending: orders.filter(o => o.status === "pending").length };
}
const trackIp = new Map();
const TRACK_STEPS = mode => [["received", "ההזמנה התקבלה"], ["approved", "אושרה סופית"], ["packing", "בהכנה ואריזה"], ["ready", mode === "pickup" ? "מוכנה לאיסוף" : "ארוזה ומוכנה"], ["shipped", mode === "pickup" ? "נאספה" : "יצאה למשלוח"]];
const saveJack = s => put(JACK_CUR, JSON.stringify({ meals: s.meals, wins: s.wins.slice(0, 200), savedAt: new Date().toISOString() }), { access: "public", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60 });
// personal company links (?c=code): name + logo + consultant, readable by the builder (no personal data)
const CLIENTS_CUR = "public/clients/list.json";
async function readClients() { const host = blobHost(); if (!host) return []; try { const r = await fetch(host + CLIENTS_CUR + "?t=" + Math.floor(Date.now() / 30000), { cache: "no-store" }); if (r.ok) return (await r.json()).list || []; } catch (e) {} return []; }
const MAP_CUR = "public/map/cities.json";   // where boxes were delivered: { city: count } (no names of customers)
async function readMap() { const host = blobHost(); if (!host) return null; try { const r = await fetch(host + MAP_CUR + "?t=" + Math.floor(Date.now() / 60000), { cache: "no-store" }); if (r.ok) return await r.json(); } catch (e) {} return null; }
// holiday countdown bar: name, date, order deadline, production capacity → % of places left (from the orders in the database)
let seasonCache = { at: 0, v: null };
async function readShowcase() {
  const host = blobHost();
  if (host) {
    const r = await fetch(host + SHOW_CURRENT + "?t=" + Math.floor(Date.now() / 30000), { cache: "no-store" });
    if (r.ok) return (await r.json()).list || [];
  }
  const { blobs } = await list({ prefix: SHOW_PREFIX + "list-" });   // fallback (before the first save in the new format)
  if (!blobs.length) return [];
  blobs.sort((a, b) => b.uploadedAt - a.uploadedAt || (b.pathname > a.pathname ? 1 : -1));
  const r = await fetch(blobs[0].url + "?t=" + Date.now(), { cache: "no-store" });
  return r.ok ? (await r.json()).list || [] : [];
}
const cleanShow = l => (Array.isArray(l) ? l : []).slice(0, 12).map(b => ({
  title: String(b.title || "").slice(0, 60),
  img: /^https:\/\/[a-z0-9.-]+\.public\.blob\.vercel-storage\.com\//i.test(b.img || "") ? b.img : "",
  items: (Array.isArray(b.items) ? b.items : []).slice(0, 20).map(([id, q]) => [String(id).replace(/[^a-z0-9]/gi, "").slice(0, 20), Math.max(1, Math.min(50, +q || 1))]),
  pack: String(b.pack || "none").replace(/[^a-z0-9]/gi, "").slice(0, 20),
})).filter(b => b.img);

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  const a = String(req.query?.a || "");
  try {
    if (!process.env.ADMIN_PASSWORD) { res.status(500).json({ error: "ADMIN_PASSWORD לא מוגדר בשרת" }); return; }

    if (a === "login" && req.method === "POST") {
      const now = Date.now();
      if (now < lockUntil) { res.status(429).json({ error: "יותר מדי ניסיונות. נסו שוב בעוד כמה דקות." }); return; }
      const { password } = await readBody(req);
      if (!password || !samePassword(password, process.env.ADMIN_PASSWORD)) {
        fails = fails.filter(t => now - t < 15 * 60e3); fails.push(now);
        if (fails.length >= 8) { lockUntil = now + 15 * 60e3; fails = []; }
        await new Promise(r => setTimeout(r, 800));
        res.status(401).json({ error: "הסיסמה שגויה" }); return;
      }
      fails = []; setCookie(res, makeToken(), SESSION_HOURS * 3600);
      res.status(200).json({ ok: true }); return;
    }
    if (a === "inbox" && req.method === "POST") {   // public: called by the builder when a customer sends an order
      const today = new Date().toISOString().slice(0, 10);
      if (today !== inboxDay) { inboxDay = today; inboxCount = 0; }
      if (++inboxCount > INBOX_DAILY) { res.status(429).json({ error: "limit" }); return; }
      const o = await readBody(req);
      const raw = JSON.stringify(o || {});
      if (raw.length > 60000 || !/^(NOYA|Q)-[A-Z0-9-]{4,24}$/i.test(String(o?.ref || ""))) { res.status(400).json({ error: "bad order" }); return; }
      o.receivedAt = new Date().toISOString(); if (o.test) o.test = true; else delete o.test; delete o.agEdit;
      if (/^NOYA-LOADTEST/i.test(String(o.ref))) { res.status(200).json({ ok: true, test: true }); return; }
      if (o.agreed && typeof o.agreed === "object") {   // a price agreed by a consultant counts only when she is really logged in
        const u = agCookieUser(req); let ok = false; if (u && u.name === String(o.agreed.by || "")) { try { const { db } = await readDb(); ok = agValid(u, db); } catch (e) {} }
        o.agreed = { by: String(o.agreed.by || "").slice(0, 30), listGoods: +o.agreed.listGoods || 0, goods: +o.agreed.goods || 0, verified: ok };
      } else delete o.agreed;
      if (o.kind === "call") { if (!okSlot(o.slot)) { res.status(400).json({ error: "bad slot" }); return; } if (!(await takeSlot(o.slot))) { res.status(409).json({ error: "taken" }); return; } }   // load test: validated, never stored or mailed
      await put(`${INBOX_PREFIX}${String(o.ref).replace(/[^A-Z0-9-]/gi, "")}.bin`, encrypt(Buffer.from(JSON.stringify(o))), { access: "public", contentType: "application/octet-stream", addRandomSuffix: true });
      if (o.kind === "call") await callMail(o).catch(() => {});
      else if (o.kind !== "lead" && o.kind !== "addr" && !mailedRefs.has(o.ref)) { mailedRefs.add(o.ref); if (mailedRefs.size > 2000) mailedRefs.clear(); await orderMail(o).catch(() => {}); if (!o.test) await custConfirmMail(o).catch(() => {}); await orderPush(o).catch(() => {}); }
      res.status(200).json({ ok: true }); return;
    }
    if (a === "showcase" && req.method === "GET") {   // public, read by every builder visit
      res.setHeader("Cache-Control", "public, max-age=0, s-maxage=60, stale-while-revalidate=300");   // edge-cached
      res.status(200).json({ list: await readShowcase() }); return;
    }
    if (a === "icclients") {   // customers from iCount: Vercel Cron nightly, or the owner's "🔄 סנכרון עכשיו"; ?st=1 → status only
      if (!cronAuth(req) && !authed(req)) { res.status(401).json({ error: "unauthorized" }); return; }
      if (req.query.probe) { if (!authed(req)) { res.status(401).json({ error: "unauthorized" }); return; } const r = await icCall("client/info", { client_id: +req.query.probe }); const info = r.client_info || r.data || r;
        res.status(200).json({ ok: true, card: icCard(+req.query.probe, {}, info), top: Object.keys(r).slice(0, 12) }); return; }
      if (req.query.list) { if (!authed(req)) { res.status(401).json({ error: "unauthorized" }); return; } const d = await readIcDir();   // the owner's customers screen: every iCount customer
        res.status(200).json({ ok: true, at: d.at || "", list: (d.list || []).map(c => ({ id: c.id, org: c.org || "", name: c.name || "", phone: c.phone || "", email: c.email || "", vat: c.vat || "", city: c.city || "" })) }); return; }
      if (req.query.st) { const d = await readIcDir(); const L = d.list || [];
        res.status(200).json({ ok: true, at: d.at, total: L.length, detailed: L.filter(c => c.infoAt).length, withPhone: L.filter(c => c.phone).length, withCity: L.filter(c => c.city).length, keys: d.keys || [], errs: d.errs || 0, lastErr: d.lastErr || "" }); return; }
      try { res.status(200).json(await syncIcClients(req.method === "POST" ? 200e3 : 240e3)); } catch (e) { res.status(200).json({ ok: false, error: String(e.message || e) }); } return; }
    if (a === "whday") {   // Vercel Cron, evening: one summary of the warehouse's day instead of a push per carton / shipment
      if (!cronAuth(req) && !authed(req)) { res.status(401).json({ error: "unauthorized" }); return; }
      const [{ st }, { db }] = await Promise.all([readWh(), readDb()]); const day = ilDay(), on = t => t && new Date(t).toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" }) === day;
      const by = Object.fromEntries((db?.orders || []).map(o => [o.id, o])); let out = 0, outBoxes = 0, cartons = 0, wait = 0, open = 0; const names = [];
      for (const [id, w] of Object.entries(st.orders || {})) { const o = by[id]; if (!o || o.test) continue;
        (w.ships || []).filter(x => on(x.at)).forEach(x => { out++; outBoxes += +x.boxes || 0; names.push(o.customer?.org || o.customer?.name || o.ref); });
        if (on(w.carton?.at)) cartons++; wait += Object.values(w.samples || {}).filter(x => x.st === "wait").length; open += (w.issues || []).filter(x => x.st !== "done").length; }
      if (!out && !cartons && !wait && !open) { res.status(200).json({ ok: true, skipped: "quiet day" }); return; }
      const r = await ntfyPush(`🌙 סיכום המחסן להיום`, `🚚 יצאו ${out} משלוחים · ${outBoxes} מארזים${names.length ? ` (${[...new Set(names)].slice(0, 6).join(", ")}${names.length > 6 ? "…" : ""})` : ""} · 📦 ${cartons} קרטונים צולמו${wait ? ` · 📸 ${wait} דוגמאות מחכות לך` : ""}${open ? ` · ⚠️ ${open} בעיות פתוחות` : ""}`, undefined, "https://build.noyaglobal.com/admin?wh=1");
      res.status(200).json({ ok: true, out, cartons, wait, open, push: r.ok }); return; }
    if (a === "backup") {   // daily Vercel Cron: copy the latest (encrypted) database to office/backups/, kept 30 days
      const cronOk = process.env.CRON_SECRET ? req.headers.authorization === `Bearer ${process.env.CRON_SECRET}` : /vercel-cron/i.test(req.headers["user-agent"] || "");
      if (!cronOk && !authed(req)) { res.status(401).json({ error: "unauthorized" }); return; }
      const v = await dbVersions();
      if (!v.length) { res.status(200).json({ ok: true, skipped: "no data" }); return; }
      const r = await fetch(v[0].url, { cache: "no-store" });
      if (!r.ok) throw new Error("db read " + r.status);
      const day = new Date().toISOString().slice(0, 10);
      const b = await put(`office/backups/db-${day}.bin`, Buffer.from(await r.arrayBuffer()), { access: "public", contentType: "application/octet-stream", addRandomSuffix: true });
      const { blobs } = await list({ prefix: "office/backups/" });
      blobs.sort((x, y) => new Date(y.uploadedAt) - new Date(x.uploadedAt));
      const old = blobs.slice(30).map(x => x.url); if (old.length) await del(old).catch(() => {});
      res.status(200).json({ ok: true, backup: b.pathname, kept: Math.min(blobs.length, 30) }); return;
    }
    if (a === "aidaily" || a === "aiboard") {   // Vercel Cron (06:30 daily / Sunday 07:00), or the owner's "run now"
      const owner = authed(req);
      if (!cronAuth(req) && !owner) { res.status(401).json({ error: "unauthorized" }); return; }
      const { db } = await readDb();
      if (!process.env.ANTHROPIC_API_KEY) { if (db?.settings?.ai?.on) await aiAlert(["ANTHROPIC_API_KEY missing"]).catch(() => {}); res.status(200).json({ ok: false, error: "ANTHROPIC_API_KEY לא מוגדר ב-Vercel" }); return; }
      if (!owner && !db?.settings?.ai?.on) { res.status(200).json({ ok: true, skipped: "AI כבוי בהגדרות" }); return; }
      const { store } = await readAi();
      if (a === "aidaily") {
        const run = await AI.runDaily(db || {}, store, { prices: await builderPrices() });
        const saved = await updateAi(s => { const m = AI.mergeDaily(s, run); if (!run.log.errors.some(e => AI_MONEY.test(e))) delete m.alert; return m; });
        const alert = await aiAlert(run.log.errors).catch(() => null);
        res.status(200).json({ ok: true, alert: alert?.text || "", tasks: run.tasks.length, ceo: !!run.ceo, calls: run.log.calls, errors: run.log.errors, rev: saved.rev }); return;
      }
      const body = req.method === "POST" ? await readBody(req).catch(() => ({})) : {};
      const b = await AI.runBoard(db || {}, store, { topic: body.topic || "", prices: await builderPrices() });
      const saved = await updateAi(s => { s.board = [b.report, ...(s.board || [])].slice(0, 20); s.runs = [b.log, ...(s.runs || [])].slice(0, 60); return s; });
      await aiAlert(b.log.errors).catch(() => null);
      res.status(200).json({ ok: true, directors: Object.keys(b.report.opinions).length, errors: b.log.errors, rev: saved.rev }); return;
    }
    if (a === "watch") {   // "שומר לילה": daily Vercel Cron (and the owner's "check now") – are all the services the site depends on alive?
      const cronOk = process.env.CRON_SECRET ? req.headers.authorization === `Bearer ${process.env.CRON_SECRET}` : /vercel-cron/i.test(req.headers["user-agent"] || "");
      if (!cronOk && !authed(req)) { res.status(401).json({ error: "unauthorized" }); return; }
      const R = [], add = (id, name, ok, note, fix) => R.push({ id, name, ok, note: note || "", fix: fix || "" });
      const T = (p, ms = 12000) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("timeout")), ms))]);
      const host = "https://" + (req.headers["x-forwarded-host"] || req.headers.host || "build.noyaglobal.com");
      await Promise.all([
        // checked at the public address customers use: the cron runs on the deployment's internal address, which Vercel's protection
        // sends to its login page (looked like "the builder is down" while it was up). One retry before an alarm.
        (async () => { try { const get = async () => { const r = await T(fetch("https://build.noyaglobal.com/?watch=" + Date.now(), { cache: "no-store" })); return { r, t: r.ok ? await r.text() : "" }; };
          let { r, t } = await get(); if (!(r.ok && t.includes("נויה"))) { await new Promise(z => setTimeout(z, 8000)); ({ r, t } = await get()); }
          const ok = r.ok && t.includes("נויה");
          add("site", "הבונה באוויר", ok, ok ? "" : !r.ok ? "status " + r.status : `הדף נטען אבל בלי הבונה (${String(r.url || "").slice(0, 80)})`, "לבדוק ב-Vercel שהפרויקט פעיל ושהתשלום תקין"); } catch (e) { add("site", "הבונה באוויר", false, e.message, "לבדוק ב-Vercel"); } })(),
        (async () => { const k = process.env.OPENAI_API_KEY; if (!k) { add("openai", "המעצב (OpenAI)", false, "חסר OPENAI_API_KEY", "להגדיר את המפתח ב-Vercel"); return; }
          try { const r = await T(fetch("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${k}` } })); add("openai", "המעצב (OpenAI)", r.ok, r.ok ? "המפתח תקין (את היתרה עצמה בודקים ב-platform.openai.com)" : "status " + r.status, "לבדוק מפתח ויתרה ב-platform.openai.com → Billing"); } catch (e) { add("openai", "המעצב (OpenAI)", false, e.message); } })(),
        (async () => { const t = process.env.ICOUNT_TOKEN; if (!t) { add("icount", "iCount", false, "חסר ICOUNT_TOKEN", "להגדיר ב-Vercel"); return; }
          try { const r = await T(fetch("https://api.icount.co.il/api/v3.php/doc/types", { method: "POST", headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" }, body: "{}" })); const j = await r.json().catch(() => ({}));
            const ok = r.ok && j.status !== false; add("icount", "iCount", ok, ok ? "" : (j.reason || j.message || "status " + r.status), "לבדוק ב-iCount שהמנוי פעיל ושמפתח ה-API לא בוטל"); } catch (e) { add("icount", "iCount", false, e.message); } })(),
        (async () => { const k = process.env.RESEND_API_KEY; if (!k) { add("mail", "מיילים על הזמנות", false, "חסר RESEND_API_KEY", "להגדיר ב-Vercel"); return; }
          try { const r = await T(fetch("https://api.resend.com/domains", { headers: { Authorization: `Bearer ${k}` } })); const j = await r.json().catch(() => ({}));
            const ok = r.ok || j.name === "restricted_api_key";   // a send-only key cannot list domains, but it is alive
            add("mail", "מיילים על הזמנות", ok, ok ? "" : (j.message || "status " + r.status), "לבדוק את החשבון ב-resend.com"); } catch (e) { add("mail", "מיילים על הזמנות", false, e.message); } })(),
        (async () => { try { const { blobs } = await T(list({ prefix: "office/backups/" })); blobs.sort((x, y) => new Date(y.uploadedAt) - new Date(x.uploadedAt));
          const h = blobs[0] ? (Date.now() - new Date(blobs[0].uploadedAt)) / 36e5 : 1e9; add("backup", "גיבוי לילי", h < 36, blobs[0] ? `אחרון לפני ${Math.round(h)} שעות` : "אין גיבויים", "לבדוק ב-Vercel → Cron Jobs שהגיבוי רץ"); } catch (e) { add("backup", "גיבוי לילי", false, e.message); } })(),
        (async () => { try { const v = await T(dbVersions()); add("data", "מסד הנתונים", v.length > 0, v.length ? "" : "לא נמצאו נתונים", "לפנות אליי מיד"); } catch (e) { add("data", "מסד הנתונים", false, e.message, "לפנות אליי מיד"); } })(),
        (async () => { try { const r = await T(fetch("https://rdap.verisign.com/com/v1/domain/noyaglobal.com")); const j = await r.json(); const ex = (j.events || []).find(e => e.eventAction === "expiration")?.eventDate;
          const d = ex ? Math.round((new Date(ex) - Date.now()) / 864e5) : null; add("domain", "הדומיין noyaglobal.com", d !== null && d > 30, d !== null ? `בתוקף עוד ${d} ימים (עד ${new Date(ex).toLocaleDateString("he-IL")})` : "לא הצלחתי לבדוק", "לחדש את הדומיין ב-Wix / לבדוק חידוש אוטומטי"); } catch (e) { add("domain", "הדומיין noyaglobal.com", true, "לא הצלחתי לבדוק היום"); } })()
      ]);
      // containers: arriving within 3 days, late, or waiting at the port more than 5 days (phone notification, once a day with this check)
      if (cronOk || req.query.alert) { try { const { db } = await readDb(); const day = d => Math.round((new Date(d + "T00:00") - new Date(new Date().toISOString().slice(0, 10) + "T00:00")) / 864e5); const msgs = [];
        (db?.shipments || []).filter(s => s.status !== "wh").forEach(s => { const d = s.eta ? day(s.eta) : null;
          if (d !== null && d >= 0 && d <= 3) msgs.push(`${s.name}: מגיעה ${d === 0 ? "היום" : `בעוד ${d} ימים`}`);
          else if (d !== null && d < 0) msgs.push(`${s.name}: באיחור של ${-d} ימים (ETA עבר)`);
          const pAt = s.statusAt?.port; if (s.status === "port" && pAt && day(pAt) <= -5) msgs.push(`${s.name}: בנמל כבר ${-day(pAt)} ימים – דמי אחסנה!`); });
        if (msgs.length) await ntfyPush(`🚢 ${msgs.length} עדכוני מכולות`, msgs.join(" · ")).catch(() => {}); } catch (e) {} }
      const bad = R.filter(x => !x.ok);
      if (bad.length && (cronOk || req.query.alert)) {
        await notify(`🛡️ שומר הלילה: ${bad.length} בעיות באתר`, `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6"><p><b>שומר הלילה מצא בעיות:</b></p><ul>${bad.map(x => `<li><b>${escH(x.name)}</b> – ${escH(x.note)}${x.fix ? `<br>מה לעשות: ${escH(x.fix)}` : ""}</li>`).join("")}</ul><p>שאר הבדיקות תקינות ✓</p></div>`).catch(() => {});
        await ntfyPush(`🛡️ ${bad.length} בעיות באתר`, bad.map(x => `${x.name}: ${x.note}`).join(" · ")).catch(() => {});
      }
      res.status(200).json({ ok: !bad.length, at: new Date().toISOString(), checks: R }); return;
    }
    if (a === "digest") {   // daily Vercel Cron (and the owner can trigger it from the admin)
      const cronOk = process.env.CRON_SECRET ? req.headers.authorization === `Bearer ${process.env.CRON_SECRET}` : /vercel-cron/i.test(req.headers["user-agent"] || "");
      if (!cronOk && !authed(req)) { res.status(401).json({ error: "unauthorized" }); return; }
      const { db } = await readDb();
      const d = digestOf(db || {});
      const { blobs } = await list({ prefix: INBOX_PREFIX, limit: 300 });
      const n = d.G.reduce((t, x) => t + x.items.length, 0);
      let aiHtml = "";
      try { const { store } = await readAi(); const c = store.ceo?.[0], today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
        if (c && String(c.at).slice(0, 10) >= today.slice(0, 10) && (c.brief || c.decisions?.length)) aiHtml = `<div style="background:#f6efe6;border-radius:10px;padding:10px 14px;margin:12px 0"><p style="margin:0 0 6px"><b>🤖 מנכ״ל ה-AI – החלטות להיום</b></p><p style="margin:0 0 6px">${escH(c.brief || "")}</p>${(c.decisions || []).length ? `<ol style="margin:0;padding-inline-start:18px">${c.decisions.map(x => { const t = (store.tasks || []).find(y => y.id === x.id); return `<li><b>${escH(t?.title || "")}</b> – ${escH(x.recommend || "")}</li>`; }).join("")}</ol>` : ""}<p style="margin:6px 0 0;font-size:13px">לאישור או דחייה: ממשק הניהול ← מרכז שליטה</p></div>`; } catch (e) {}
      if (!n && !blobs.length && !aiHtml && !req.query.force) { res.status(200).json({ ok: true, sent: false, reason: "nothing stuck" }); return; }
      const html = `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#3f271c">
        <p style="font-size:18px"><b>☀️ בוקר טוב משה – מה דורש טיפול היום</b></p>
        ${aiHtml}
        <p>${blobs.length ? `🆕 <b>${blobs.length}</b> פריטים חדשים מהבונה מחכים בממשק (הזמנות / הצעות / לידים) · ` : ""}ממתינות לאישור: <b>${d.pending}</b> · בעבודה: <b>${d.approvedOpen}</b></p>
        ${n ? d.G.map(x => `<p style="margin:14px 0 4px"><b>${x.icon} ${x.title} (${x.items.length})</b></p><ul style="margin:0;padding-inline-start:18px">${x.items.slice(0, 30).map(i => `<li>${i}</li>`).join("")}</ul>`).join("") : "<p>✅ שום דבר לא תקוע.</p>"}
        <p style="margin-top:16px"><a href="https://build.noyaglobal.com/admin" style="background:#7a5230;color:#fff;padding:9px 16px;border-radius:8px;text-decoration:none">פתיחת ממשק הניהול</a></p>
        <p style="color:#8a7563;font-size:12.5px">חוסרי מלאי מופיעים בממשק עצמו (לוח בקרה ← דורש טיפול היום).</p></div>`;
      const aiN = (aiHtml.match(/<li>/g) || []).length;
      const r = await notify(`☀️ ${aiN ? `${aiN} החלטות מהמנכ״ל · ` : ""}דורש טיפול היום: ${n} פריטים${blobs.length ? ` · ${blobs.length} חדשים מהבונה` : ""}`, html);
      res.status(200).json({ ok: r.ok, sent: r.ok, items: n, error: r.error }); return;
    }
    if (a === "track" && req.method === "GET") {   // public: the customer's personal order page (order number + private key from the order)
      const ref = String(req.query.ref || "").toUpperCase(), k = String(req.query.k || "");
      if (!/^NOYA-[A-Z0-9-]{4,24}$/.test(ref) || !/^[a-z0-9]{8,32}$/.test(k)) { res.status(400).json({ error: "bad" }); return; }
      const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
      const t = trackIp.get(ip) || []; const now = Date.now(); const recent = t.filter(x => now - x < 60e3); recent.push(now); trackIp.set(ip, recent); if (trackIp.size > 5000) trackIp.clear();
      if (recent.length > 30) { res.status(429).json({ error: "slow down" }); return; }
      res.setHeader("Cache-Control", "no-store");
      const { db } = await readDb();
      const o = (db?.orders || []).find(x => String(x.ref).toUpperCase() === ref);
      if (o && o.lateKey !== k) { res.status(404).json({ error: "not found" }); return; }
      if (!o) {   // not pulled into the admin yet: it is still waiting in the inbox
        const { blobs } = await list({ prefix: INBOX_PREFIX + ref.replace(/[^A-Z0-9-]/g, ""), limit: 5 });
        res.status(200).json(blobs.length ? { stage: "received", steps: TRACK_STEPS("ship"), at: 0 } : { stage: "unknown" }); return;
      }
      let wst = null; if (o.status === "approved") { try { wst = (await readWh()).st.orders[o.id]; } catch (e) {} }
      const ful = o.status !== "approved" ? "" : whMerged(o, wst);
      const stage = o.status === "cancelled" ? "cancelled" : o.status === "pending" ? "received" : o.status === "approved" ? ({ engrave: "approved", packing: "packing", ready: "ready", shipped: "shipped" }[ful] || "approved") : "received";
      res.status(200).json({ stage, steps: TRACK_STEPS(o.dlvMode), org: o.customer?.org || "", boxes: +o.boxes || 0, dlvMode: o.dlvMode || "", engrave: !!o.engrave,
        date: o.date || "", needAddr: ["indiv", "vip"].includes(o.dlvMode), addrCount: (o.addrFiles || []).reduce((t, f) => t + (+f.count || 0), 0), addrFiles: (o.addrFiles || []).length,
        updatedAt: (o.fulLog || []).slice(-1)[0]?.at || o.approvedAt || o.createdAt || "" }); return;
    }
    if (a === "client" && req.method === "GET") {   // public: one personal link
      const c = String(req.query.c || "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 30);
      const it = c ? (await readClients()).find(x => x.code === c && !x.off) : null;
      res.setHeader("Cache-Control", "public, max-age=60");
      if (!it) { res.status(404).json({ error: "not found" }); return; }
      res.status(200).json({ code: it.code, name: it.name, logo: it.logo || "", agent: it.agent || "" }); return;
    }
    if (a === "calls" && req.method === "GET") { res.setHeader("Cache-Control", "no-store"); res.status(200).json({ taken: await readCalls() }); return; }
    if (a === "map" && req.method === "GET") { const m = await readMap(); res.setHeader("Cache-Control", "public, max-age=300"); res.status(200).json(m || { cities: {} }); return; }
    if (a === "season" && req.method === "GET") {   // public: holiday countdown bar
      if (Date.now() - seasonCache.at > 60e3) {
        const { db } = await readDb(); const se = db?.settings?.season || null; let v = null;
        if (se && se.on && se.date) {
          const from = se.from ? new Date(se.from) : new Date(Date.now() - 120 * 864e5);
          const used = (db.orders || []).filter(o => !o.test && ["approved", "pending"].includes(o.status) && new Date(o.createdAt) >= from).reduce((t, o) => t + (+o.boxes || 0), 0);
          const cap = +se.capacity || 0;
          v = { name: String(se.name || "").slice(0, 40), date: se.date, deadline: se.deadline || "", deadlineLabel: String(se.deadlineLabel || "").slice(0, 60), leftPct: cap ? Math.max(0, Math.min(100, Math.round((1 - used / cap) * 100))) : null };
        }
        seasonCache = { at: Date.now(), v };
      }
      res.setHeader("Cache-Control", "public, max-age=60");
      res.status(200).json(seasonCache.v || { off: true }); return;
    }
    if (a === "jackpot" && req.method === "GET") {
      res.setHeader("Cache-Control", "public, max-age=0, s-maxage=60, stale-while-revalidate=300");
      const s = await readJack(); res.status(200).json({ meals: s.meals, perWin: JACK_MEALS }); return;
    }
    if (a === "share" && req.method === "GET") {
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json(shareOut(await readShare())); return;
    }
    if (a === "share" && req.method === "POST") {
      const today = new Date().toISOString().slice(0, 10);
      if (today !== shareDay) { shareDay = today; shareIp = new Set(); }
      const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "?";
      const s = await readShare(), k = ilMonth();
      if (shareIp.has(ip)) { res.status(200).json({ ...shareOut(s), counted: false }); return; }
      shareIp.add(ip);
      if ((+s.months[k] || 0) >= SHARE_CAP) { res.status(200).json({ ...shareOut(s), counted: false, full: true }); return; }
      s.months[k] = (+s.months[k] || 0) + 1; s.total++;
      await put(SHARE_CUR, JSON.stringify({ total: s.total, months: s.months, savedAt: new Date().toISOString() }), { access: "public", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60 });
      res.status(200).json({ ...shareOut(s), counted: true }); return;
    }
    if (a === "spin" && req.method === "POST") {
      const today = new Date().toISOString().slice(0, 10);
      if (today !== spinDay) { spinDay = today; spinIp = new Map(); }
      const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "?";
      const me = spinIp.get(ip) || { n: 0, won: false }; me.n++; spinIp.set(ip, me);
      if (me.n > 400 || me.won || crypto.randomInt(JACK_ODDS) !== 0) { res.status(200).json({ jackpot: false }); return; }
      const s = await readJack(), last = s.wins[0];
      if (last && Date.now() - new Date(last.at).getTime() < JACK_GAP) { res.status(200).json({ jackpot: false }); return; }
      const id = crypto.randomBytes(5).toString("hex");
      s.wins.unshift({ id, at: new Date().toISOString(), shown: false, donated: false }); await saveJack(s); me.won = true;
      res.status(200).json({ jackpot: true, id }); return;
    }
    if ((a === "spinshown" || a === "spinvoid") && req.method === "POST") {
      const { id } = await readBody(req); const s = await readJack(); const w = s.wins.find(x => x.id === String(id || ""));
      if (w && !w.donated) {
        if (a === "spinshown") { const first = !w.shown; w.shown = true; if (first) { await saveJack(s); await jackMail(w); res.status(200).json({ ok: true }); return; } }
        else if (!w.shown && Date.now() - new Date(w.at).getTime() < 5 * 60e3) s.wins = s.wins.filter(x => x !== w);
        await saveJack(s);
      }
      res.status(200).json({ ok: true }); return;
    }
    if (a === "logout") { setCookie(res, "", 0); res.status(200).json({ ok: true }); return; }
    // ----- warehouse station: own login with the warehouse code (set by Moshe in the back office) -----
    if (a === "whlogin" && req.method === "POST") {
      const now = Date.now(); if (now < whLock) { res.status(429).json({ error: "יותר מדי ניסיונות. נסו שוב בעוד כמה דקות." }); return; }
      const { pin, name } = await readBody(req) || {}; const { db } = await readDb();
      const h = crypto.createHash("sha256").update("noya-wh:" + String(pin || "")).digest("hex");
      const team = (db?.settings?.whTeam || []).map(x => String(x).trim()).filter(Boolean);
      if (team.length && !team.includes(String(name || "").trim())) { res.status(401).json({ error: "השם לא ברשימת הצוות – בקשו ממשה להוסיף אתכם" }); return; }
      if (!db?.settings?.whPinHash || h !== db.settings.whPinHash) { whFails = whFails.filter(t => now - t < 15 * 60e3); whFails.push(now); if (whFails.length >= 8) { whLock = now + 15 * 60e3; whFails = []; } res.status(401).json({ error: "קוד שגוי" }); return; }
      res.setHeader("Set-Cookie", `${WH_COOKIE}=${whToken(name, db.settings.whPinHash)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${WH_DAYS * 86400}`); res.status(200).json({ ok: true, name: String(name || "").slice(0, 30) }); return;
    }
    if (a === "whteam") { const { db } = await readDb(); res.status(200).json({ ok: true, team: (db?.settings?.whTeam || []).map(x => String(x).trim()).filter(Boolean).slice(0, 40) }); return; }   // names only, for the sign-in list
    if (a === "aglogin" && req.method === "POST") {
      const now = Date.now(); if (now < agLock) { res.status(429).json({ error: "יותר מדי ניסיונות. נסו שוב בעוד כמה דקות." }); return; }
      const { pin, name } = await readBody(req) || {}; const { db } = await readDb(); const nm = String(name || "").slice(0, 30);
      const want = db?.settings?.agPins?.[nm];
      if (!want || agHashOf(nm, pin) !== want) { agFails = agFails.filter(t => now - t < 15 * 60e3); agFails.push(now); if (agFails.length >= 8) { agLock = now + 15 * 60e3; agFails = []; } await new Promise(r => setTimeout(r, 600)); res.status(401).json({ error: "קוד שגוי" }); return; }
      res.setHeader("Set-Cookie", `${AG_COOKIE}=${agToken(nm, want)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${AG_DAYS * 86400}`); res.status(200).json({ ok: true, name: nm }); return;
    }
    if (a === "agme") { const u = agCookieUser(req); if (!u) { res.status(200).json({ ok: false }); return; } const { db } = await readDb(); res.status(200).json(agValid(u, db) ? { ok: true, name: u.name } : { ok: false }); return; }
    if (a === "aglogout") { res.setHeader("Set-Cookie", `${AG_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`); res.status(200).json({ ok: true }); return; }
    // ----- the customer's approval page (ok.html): the link is the key; no prices of cost, no other customers -----
    if (a === "propget" || ((a === "propok" || a === "propask") && req.method === "POST")) {
      const b = req.method === "POST" ? (await readBody(req) || {}) : {}; const p = await readProp(a === "propget" ? req.query.k : b.k);
      if (!p) { res.status(404).json({ error: "הקישור לא נמצא. בקשו מיועצת המארזים קישור חדש." }); return; }
      const o = p.order || {}, c = o.customer || {};
      if (a === "propget") {
        if (p.st === "wait" && !p.seenAt) { p.seenAt = new Date().toISOString(); await writeProp(p).catch(() => {}); }
        const T = Array.isArray(o.types) && o.types.length ? o.types : [{ name: "", items: o.items, pack: o.pack, boxes: o.boxes, perBox: o.perBox, cardImg: o.cardImg }];
        res.status(200).json({ ok: true, st: p.st, by: p.by, at: p.at, okAt: p.okAt || "", ref: o.ref, org: c.org || "", name: c.name || "", boxes: +o.boxes || 0, totalNet: +o.totalNet || 0, total: +o.total || 0,
          dlv: { name: o.dlv?.name || "", total: +o.dlv?.total || 0, city: o.dlv?.city || "", street: o.dlv?.street || "" }, date: o.date || "", engrave: +o.engrave || 0, card: +o.card || 0,
          types: T.map(t => ({ name: t.name || "", boxes: +t.boxes || 0, per: +t.perBox || 0, img: t.cardImg || "", items: (t.items || []).map(([, nm, q]) => [String(nm || ""), +q || 1]), pack: t.pack?.name || "" })), test: !!o.test }); return; }
      if (p.st === "ok") { res.status(200).json({ ok: true, already: true }); return; }
      if (p.st !== "wait") { res.status(409).json({ error: "ההצעה הזו הוחלפה בהצעה חדשה. בקשו מיועצת המארזים את הקישור העדכני." }); return; }
      const note = String(b.note || "").trim().slice(0, 600), at = new Date().toISOString(), who = [c.org, c.name].filter(Boolean).join(" · ") || o.ref, tst = o.test ? "🧪 תרגול · " : "";
      if (a === "propask") { if (!note) { res.status(400).json({ error: "כתבו מה לשנות" }); return; }
        p.ask = { t: note, at }; await writeProp(p);
        await ntfyPush(`${tst}💬 ${who} ביקש/ה שינוי בהצעה של ${p.by}`, `${o.ref} · ${note}`).catch(() => {});
        await agNotify(p.by, `${tst}💬 ${who} ביקש/ה שינוי: ${note}`, o.ref, "ask").catch(() => {});
        await notify(`${tst}💬 בקשת שינוי מהלקוח · ${o.ref} – ${who} (הצעה של ${escH(p.by)})`, `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6"><p><b>${escH(who)}</b> ביקש/ה שינוי בהצעה ש${escH(p.by)} שלחה (${escH(o.ref)}):</p><p style="background:#faf6f1;padding:10px;border-radius:8px">${escH(note)}</p><p>${escH(p.by)} רואה את הבקשה ב"ההזמנות שלי" בבונה.</p></div>`).catch(() => {});
        res.status(200).json({ ok: true }); return; }
      // approved by the customer: becomes a regular order (waiting for Moshe), on the consultant's name
      const ord = { ...o, via: "custok", receivedAt: at, custOk: { at, note, by: p.by }, text: `✅ הלקוח אישר את ההזמנה בקישור${note ? ` · הערת הלקוח: ${note}` : ""}\n\n${o.text || ""}`.slice(0, 20000) };
      if (note) ord.notes = [o.notes, "💬 הערת הלקוח באישור: " + note].filter(Boolean).join("\n");
      await put(`${INBOX_PREFIX}${String(o.ref).replace(/[^A-Z0-9-]/gi, "")}.bin`, encrypt(Buffer.from(JSON.stringify(ord))), { access: "public", contentType: "application/octet-stream", addRandomSuffix: true });
      p.st = "ok"; p.okAt = at; p.note = note; await writeProp(p);
      mailedRefs.add(o.ref); await orderMail(ord).catch(() => {}); await orderPush(ord).catch(() => {});
      await agNotify(p.by, `${tst}🎉 ${who} אישר/ה את ההזמנה בקישור – היא אצל משה לאישור`, o.ref, "custok").catch(() => {});
      res.status(200).json({ ok: true }); return; }
    // ----- consultant: "ההזמנות שלי" – her own orders only; she may change an order until it moves to preparation or a packer takes it.
    //       A change replaces the order under the same number, and an approved order goes back to Moshe for approval again. -----
    if (a === "agfeed" || (["agread", "agsub", "agunsub"].includes(a) && req.method === "POST")) {
      const u = agCookieUser(req); const { db } = await readDb(); if (!agValid(u, db)) { res.status(401).json({ error: "צריך להתחבר כיועצת" }); return; }
      if (a === "agfeed") { const { st } = await readAgn(); const f = st.feed[u.name] || [];
        let key = st.vapid?.pub || ""; if (!key) { try { key = (await vapid()).pub; } catch (e) {} }
        res.status(200).json({ ok: true, list: f.slice(0, 60), unread: f.filter(x => !x.read).length, vapid: key, subs: (st.subs[u.name] || []).length }); return; }
      const b = await readBody(req) || {};
      if (a === "agread") { await updateAgn(s => { (s.feed[u.name] || []).forEach(x => { x.read = true; }); return s; }); res.status(200).json({ ok: true }); return; }
      const sub = b.sub; if (!sub || typeof sub.endpoint !== "string" || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) { res.status(400).json({ error: "bad subscription" }); return; }
      await updateAgn(s => { const L = (s.subs[u.name] || []).filter(x => x.sub.endpoint !== sub.endpoint);
        if (a === "agsub") L.push({ sub: { endpoint: sub.endpoint, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) } }, at: new Date().toISOString(), ua: String(req.headers["user-agent"] || "").slice(0, 120) });
        s.subs[u.name] = L.slice(-6); return s; });
      if (a === "agsub") await agNotify(u.name, "🔔 ההתראות הופעלו בטלפון הזה. מעכשיו תקבלי כאן כל עדכון על ההזמנות שלך.", "", "").catch(() => {});
      res.status(200).json({ ok: true }); return; }
    if (a === "agicinfo") {   // the full iCount card of one customer, read live when a consultant picks it (phone, contact, address), so it never waits for the nightly sync
      const u = agCookieUser(req); const { db } = await readDb(); if (!agValid(u, db)) { res.status(401).json({ error: "צריך להתחבר כיועצת" }); return; }
      const id = +req.query.id; if (!(id > 0)) { res.status(400).json({ error: "id" }); return; }
      try { const r = await icCall("client/info", { client_id: id }); const info = r.client_info || r.data || r;
        res.status(200).json({ ok: true, card: icCard(id, {}, info), keys: [...new Set(icFlat(info).map(([k]) => k))].slice(0, 60) }); }
      catch (e) { res.status(200).json({ ok: false, error: String(e.message || e) }); } return; }
    if (a === "agorders" || a === "agorder" || a === "agcustomers" || a === "agstats" || ((a === "agupdate" || a === "agprop") && req.method === "POST")) {
      const body = req.method === "POST" ? (await readBody(req) || {}) : null;
      const u = agCookieUser(req); const [{ db }, { st }] = await Promise.all([readDb(), readWh()]);
      if (!agValid(u, db)) { res.status(401).json({ error: "צריך להתחבר כיועצת" }); return; }
      const mine = o => !!o && (String(o.agent || "") === u.name || String(o.agreed?.by || "") === u.name);
      const lockOf = o => { const w = st.orders?.[o.id];
        if (o.status === "approved") return (o.fulLog || []).length ? "ההזמנה כבר עברה להכנה" : whActive(w) ? "המחסנאי כבר התחיל להכין את ההזמנה" : "";
        if (o.status === "pending") return whActive(w) ? "משה החזיר את ההזמנה לבדיקה באמצע ההכנה" : "";
        return o.status === "cancelled" ? "ההזמנה בוטלה" : "ההזמנה כבר לא פתוחה לשינויים"; };
      // orders still waiting in the inbox (sent, not yet loaded into the back office) are waiting for approval
      const inbox = []; try { const { blobs } = await list({ prefix: INBOX_PREFIX, limit: 300 });
        await Promise.all(blobs.map(async b => { try { const r = await fetch(b.url, { cache: "no-store" }); if (!r.ok) return; const x = JSON.parse(decrypt(Buffer.from(await r.arrayBuffer())).toString());
          if (!["quote", "lead", "call", "addr"].includes(x.kind) && /^NOYA-/i.test(String(x.ref || ""))) inbox.push({ ...x, _url: b.url, _at: b.uploadedAt }); } catch (e) {} })); } catch (e) {}
      const newest = ref => inbox.filter(x => x.ref === ref).sort((p, q) => String(q.receivedAt || q._at).localeCompare(String(p.receivedAt || p._at)))[0] || null;
      // where an approved order stands (what the consultant tells the customer)
      const stageOf = o => { if (o.status !== "approved") return ""; const w = st.orders?.[o.id], f = whMerged(o, w), sh = (w?.ships || []).reduce((t, x) => t + (+x.boxes || 0), 0);
        if (f === "shipped") return "🚚 יצאה ללקוח"; if (sh > 0) return `🚚 יצאו ${sh} מתוך ${+o.boxes || 0}`; if (f === "ready") return "✅ ארוזה ומוכנה";
        if ((o.fulLog || []).length || whActive(w)) return f === "engrave" ? "✨ בחריטה" : "📦 בהכנה במחסן"; return "✓ אושרה – ממתינה להכנה"; };
      if (a === "agcustomers") {   // her customers from earlier orders: one tap fills the form
        const seen = new Map(), add = (c, d, mode, at) => { if (!c || !(c.org || c.name)) return; const k = (String(c.vat || "").replace(/\D/g, "") || String(c.phone || "").replace(/\D/g, "") || (c.org || "") + "|" + (c.name || "")).toLowerCase();
          const prev = seen.get(k); if (prev && String(prev.at) >= String(at || "")) return;
          seen.set(k, { org: c.org || "", name: c.name || "", phone: c.phone || "", email: c.email || "", vat: c.vat || "", city: d?.city || "", street: d?.street || "", addrNote: d?.addrNote || "", rcvName: d?.rcvName || "", rcvPhone: d?.rcvPhone || "", dlv: mode || "", at: at || "" }); };
        (db?.orders || []).filter(o => mine(o) && !["lead", "cancelled"].includes(o.status)).forEach(o => add(o.customer, o.dlv, o.dlvMode, o.createdAt));
        inbox.filter(mine).forEach(x => add(x.customer, x.dlv, x.dlv?.mode, x.receivedAt));
        // + every customer in iCount (Moshe, Dec 2026: all consultants see all customers); an order's details win, the iCount card number is attached
        const own = [...seen.values()].sort((p, q) => String(q.at).localeCompare(String(p.at))).slice(0, 300), icd = await readIcDir(), ic = icd.list || [];
        const kv = c => String(c.vat || "").replace(/\D/g, "").replace(/^0+/, ""), kp = c => String(c.phone || "").replace(/\D/g, "").slice(-9), ko = c => String(c.org || "").replace(/["'״׳\s.,-]/g, "").toLowerCase();
        const idx = new Map(); ic.forEach(c => [kv(c) && "v" + kv(c), kp(c).length === 9 && "p" + kp(c), ko(c).length >= 3 && "o" + ko(c)].filter(Boolean).forEach(k => { if (!idx.has(k)) idx.set(k, c); }));
        const used = new Set(); own.forEach(c => { const m = [kv(c) && "v" + kv(c), kp(c).length === 9 && "p" + kp(c), ko(c).length >= 3 && "o" + ko(c)].filter(Boolean).map(k => idx.get(k)).find(Boolean);
          if (m) { c.icId = m.id; used.add(m.id); for (const f of ["vat", "email", "phone", "city", "street"]) if (!c[f] && m[f]) c[f] = m[f]; } });
        const rest = ic.filter(c => !used.has(c.id)).map(c => ({ org: c.org, name: c.name, phone: c.phone, email: c.email, vat: c.vat, city: c.city, street: c.street, icId: c.id, src: "icount" }));
        res.status(200).json({ ok: true, list: [...own, ...rest], ic: { at: icd.at || "", total: ic.length } }); return; }
      if (a === "agstats") {   // her sales this month: only orders Moshe approved, before VAT, without shipping
        const V = 1 + (+(db?.settings?.vatRate ?? 18) || 0) / 100, mon = String(req.query.m || "").match(/^\d{4}-\d{2}$/) ? String(req.query.m) : new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" }).slice(0, 7);
        const L = (db?.orders || []).filter(o => !o.test && o.status === "approved" && mine(o) && String(o.approvedAt || "").slice(0, 7) === mon);
        const sales = L.reduce((t, o) => t + ((+o.gross || 0) - (+o.shipCharge || 0)) / V, 0), pct = +((db?.settings?.agents || []).find(x => x.name === u.name)?.pct) || 0;
        const wait = (db?.orders || []).filter(o => !o.test && o.status === "pending" && mine(o)).length;
        res.status(200).json({ ok: true, month: mon, count: L.length, boxes: L.reduce((t, o) => t + (+o.boxes || 0), 0), sales: Math.round(sales), pct, commission: Math.round(sales * pct / 100), wait }); return; }
      if (a === "agprop") {   // "שליחה ללקוח לאישור": the order waits behind a private link until the customer approves it
        const o = body.order; const raw = JSON.stringify(o || {});
        if (!o || typeof o !== "object" || raw.length > 60000 || !/^NOYA-[A-Z0-9-]{4,24}$/i.test(String(o.ref || ""))) { res.status(400).json({ error: "ההזמנה לא תקינה" }); return; }
        const dbo = (db?.orders || []).find(x => x.ref === o.ref); if (dbo && !mine(dbo)) { res.status(409).json({ error: "מספר ההזמנה כבר קיים. התחילו מארז חדש." }); return; }
        if (dbo && dbo.status !== "pending") { res.status(409).json({ error: "ההזמנה כבר אושרה. לשינוי – דרך ההזמנות שלי." }); return; }
        const k = crypto.randomBytes(12).toString("base64url"), at = new Date().toISOString();
        o.agent = u.name; delete o.kind; delete o.agEdit; if (o.test) o.test = true; else delete o.test;
        if (o.agreed && typeof o.agreed === "object") o.agreed = { by: u.name, listGoods: +o.agreed.listGoods || 0, goods: +o.agreed.goods || 0, verified: true }; else delete o.agreed;
        const props = await readProps(); props.filter(x => x.ref === o.ref && x.st === "wait").forEach(x => { x.st = "old"; x.oldAt = at; });
        await Promise.all(props.filter(x => x.st === "old" && x.oldAt === at).map(writeProp));
        await writeProp({ k, ref: o.ref, by: u.name, at, st: "wait", order: o });
        res.status(200).json({ ok: true, k, url: `https://${String(req.headers.host || "build.noyaglobal.com").replace(/[^a-z0-9.:-]/gi, "")}/ok.html?k=` + k }); return; }
      if (a === "agorders") {
        const since = Date.now() - 120 * 864e5, out = new Map();
        (db?.orders || []).filter(o => mine(o) && ["pending", "approved", "shipped"].includes(o.status) && /^NOYA-/i.test(String(o.ref || "")) && new Date(o.createdAt || 0).getTime() > since).forEach(o => {
          const ib = newest(o.ref);
          out.set(o.ref, { ref: o.ref, org: o.customer?.org || "", name: o.customer?.name || "", boxes: +(ib?.boxes ?? o.boxes) || 0, gross: +(ib?.total ?? o.gross) || 0, date: o.date || "", at: o.createdAt || "",
            status: ib?.agEdit ? "pending" : o.status, wasApproved: o.status === "approved", lock: lockOf(o), edited: !!(ib?.agEdit || o.agEdited), test: !!o.test, stage: stageOf(o), custOk: !!o.custOk }); });
        inbox.filter(x => mine(x) && !out.has(x.ref)).forEach(x => out.set(x.ref, { ref: x.ref, org: x.customer?.org || "", name: x.customer?.name || "", boxes: +x.boxes || 0, gross: +x.total || 0, date: x.date || "", at: x.receivedAt || x._at || "", status: "pending", lock: "", edited: !!x.agEdit, test: !!x.test, custOk: !!x.custOk }));
        // links sent to customers that are still waiting for their approval (or came back with a change request)
        (await readProps()).filter(x => x.by === u.name && x.st === "wait" && !out.has(x.ref) && Date.now() - new Date(x.at).getTime() < 45 * 864e5).forEach(x => { const o = x.order || {};
          out.set(x.ref, { ref: x.ref, org: o.customer?.org || "", name: o.customer?.name || "", boxes: +o.boxes || 0, gross: +o.total || 0, date: o.date || "", at: x.at, status: "prop", lock: "", test: !!o.test, link: `https://${String(req.headers.host || "build.noyaglobal.com").replace(/[^a-z0-9.:-]/gi, "")}/ok.html?k=` + x.k, seen: x.seenAt || "", ask: x.ask || null }); });
        res.status(200).json({ ok: true, me: u.name, orders: [...out.values()].sort((p, q) => String(q.at).localeCompare(String(p.at))).slice(0, 80) }); return; }
      const ref = String((a === "agorder" ? req.query.ref : body.ref) || "");
      if (!/^NOYA-[A-Z0-9-]{4,24}$/i.test(ref)) { res.status(400).json({ error: "מספר הזמנה לא תקין" }); return; }
      const dbo = (db?.orders || []).find(o => o.ref === ref), ib = newest(ref);
      if (!dbo && !ib && a === "agorder") {   // a link still waiting for the customer's approval
        const pr = (await readProps()).filter(x => x.ref === ref && x.by === u.name && x.st === "wait").sort((p, q) => String(q.at).localeCompare(String(p.at)))[0];
        if (pr) { res.status(200).json({ ok: true, lock: "", status: "prop", src: pr.order, order: null }); return; } }
      if (!(dbo ? mine(dbo) : mine(ib))) { res.status(404).json({ error: "ההזמנה לא נמצאה ברשימה שלך" }); return; }
      const lock = dbo ? lockOf(dbo) : "";
      if (a === "agorder") {   // what the builder needs to open the order again: the newest version that was sent, and the back-office copy
        const src = ib ? Object.fromEntries(Object.entries(ib).filter(([k]) => !k.startsWith("_"))) : null;
        res.status(200).json({ ok: true, lock, status: dbo?.status || "pending", src, order: dbo ? { ref: dbo.ref, ed: dbo.ed || null, customer: dbo.customer || {}, boxes: dbo.boxes, lines: dbo.lines || [], types: dbo.types || null,
          dlvMode: dbo.dlvMode, dlv: dbo.dlv || {}, shipCharge: dbo.shipCharge, gross: dbo.gross, date: dbo.date || "", notes: dbo.notes || "", agent: dbo.agent || "", agreed: dbo.agreed || null,
          addrFiles: dbo.addrFiles || [], engraveFiles: dbo.engraveFiles || [], cardImg: dbo.cardImg || "", lateKey: dbo.lateKey || "", engrave: !!dbo.engrave, card: !!dbo.card, test: !!dbo.test } : null }); return; }
      // ---- agupdate ----
      if (lock) { res.status(409).json({ error: "🔒 " + lock + ". לשינוי – פנו למשה." }); return; }
      const o = body.order; const raw = JSON.stringify(o || {});
      if (!o || typeof o !== "object" || raw.length > 60000 || o.ref !== ref) { res.status(400).json({ error: "ההזמנה לא תקינה" }); return; }
      const at = new Date().toISOString();
      // the warehouse must not start the old version while Moshe has not yet seen the change (checked again inside the save, so a packer who just took it wins)
      try { await updateWh(s => { if (dbo && whActive(s.orders?.[dbo.id])) throw Object.assign(new Error("taken"), { taken: true }); (s.agHold ??= {})[ref] = at;
          Object.keys(s.agHold).forEach(k => { if (Date.now() - new Date(s.agHold[k]).getTime() > 30 * 864e5) delete s.agHold[k]; }); return s; }); }
      catch (e) { if (e.taken) { res.status(409).json({ error: "🔒 המחסנאי התחיל להכין את ההזמנה הרגע. לשינוי – פנו למשה." }); return; } throw e; }
      delete o.kind; o.via = "agedit"; o.agent = u.name; o.receivedAt = at; if (o.test) o.test = true; else delete o.test;
      o.agEdit = { by: u.name, at, wasApproved: dbo?.status === "approved", note: String(body.note || "").slice(0, 300) };
      if (o.agreed && typeof o.agreed === "object") o.agreed = { by: u.name, listGoods: +o.agreed.listGoods || 0, goods: +o.agreed.goods || 0, verified: true }; else delete o.agreed;
      await put(`${INBOX_PREFIX}${ref.replace(/[^A-Z0-9-]/gi, "")}.bin`, encrypt(Buffer.from(JSON.stringify(o))), { access: "public", contentType: "application/octet-stream", addRandomSuffix: true });
      const older = inbox.filter(x => x.ref === ref).map(x => x._url); if (older.length) await del(older).catch(() => {});   // the newest version replaces the earlier ones
      const ch = agChanges(ib, dbo, o); await agEditMail(o, ch).catch(() => {});
      const c = o.customer || {}, tst = o.test ? "🧪 תרגול · " : "";
      await ntfyPush(`${tst}✏️ ${u.name} עדכנה הזמנה · ${c.org || c.name || ref}`, `${ref} · ${ch.length ? ch.slice(0, 3).join(" · ") : `${+o.boxes || 0} מארזים`}${o.agEdit.wasApproved ? " · חוזרת לאישור שלך" : ""}${o.agEdit.note ? " · " + o.agEdit.note : ""}`, undefined, "https://build.noyaglobal.com/admin?ref=" + encodeURIComponent(ref)).catch(() => {});
      res.status(200).json({ ok: true, ref, wasApproved: o.agEdit.wasApproved }); return;
    }
    if (a === "whlogout") { res.setHeader("Set-Cookie", `${WH_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`); res.status(200).json({ ok: true }); return; }
    if (a === "whorders" || a === "whset" || a === "whimg" || a === "whphoto" || a === "whsub") {
      const u = authed(req) ? { name: "משה", owner: true } : whUser(req); if (!u) { res.status(401).json({ error: "צריך קוד מחסן" }); return; }
      const okCode = db => u.owner || (!!db?.settings?.whPinHash && String(db.settings.whPinHash).slice(0, 12) === u.ph);   // a new code logs every tablet out
      if (a === "whsub") {   // this tablet turns notifications on (GET → the key it needs)
        if (req.method !== "POST") { let key = ""; try { key = (await vapid()).pub; } catch (e) {} res.status(200).json({ ok: true, vapid: key }); return; }
        const b = await readBody(req) || {}, sub = b.sub || {}; if (!/^https:\/\//.test(String(sub.endpoint || "")) || !sub.keys?.p256dh || !sub.keys?.auth) { res.status(400).json({ error: "bad subscription" }); return; }
        await updateAgn(s => { const L = (s.subs[WH_SUBS] || []).filter(x => x.sub.endpoint !== sub.endpoint);
          L.push({ sub: { endpoint: sub.endpoint, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) } }, lang: ["en", "ar"].includes(b.lang) ? b.lang : "he", by: u.name, at: new Date().toISOString() });
          s.subs[WH_SUBS] = L.slice(-20); return s; });
        res.status(200).json({ ok: true }); return; }
      if (a === "whorders") { const [{ db }, { st }] = await Promise.all([readDb(), readWh()]); if (!okCode(db)) { res.status(401).json({ error: "הקוד הוחלף – צריך להתחבר מחדש" }); return; } const day = Date.now() - 7 * 86400e3;   // shipped orders stay 7 days (search / history)
        // approved orders + orders Moshe took back for a change while they were already being packed (shown as paused, never silently gone)
        const list = (db?.orders || []).filter(o => (o.status === "approved" && !(agHeld(o, st) && !whActive(st.orders[o.id]))) || (o.status === "pending" && whActive(st.orders[o.id]))).map(o => whOrder(o, st.orders[o.id], db))
          .filter(x => x.ful !== "shipped" || new Date((st.orders[x.id]?.at) || 0).getTime() > day);
        const lang = ["en", "ar"].includes(String(req.query.lang || "")) ? String(req.query.lang) : ""; let tr = {};
        if (lang) { const T = []; list.forEach(o => { o.lines.forEach(l => T.push(l.name, l.cat)); (o.types || []).forEach(t => T.push(t.name)); T.push(o.notes, o.org, o.city);
            o.issues.forEach(x => T.push(x.name, x.t, x.reply)); (o.samples || []).forEach(x => T.push(x.type, x.note)); });
          try { tr = await trMap(T, lang); } catch (e) { tr = {}; } }
        // a photo for every product line (the packers recognise products by picture, whatever their language)
        let pics = {}; try { const need = new Set(); list.forEach(o => o.lines.forEach(l => { if (l.bid) { need.add(l.bid); need.add(l.bid.replace(/^pack:/, "")); } }));
          const c = need.size ? await readCatalog() : null; [...(c?.products || []), ...(c?.packs || [])].forEach(p => { const id = String(p?.id || ""), u = String(p?.photo || p?.img || "");
            if (need.has(id) && (/^img\/[a-z0-9_./-]+$/i.test(u) || /^https:\/\/[a-z0-9.-]+\.public\.blob\.vercel-storage\.com\//i.test(u))) pics[id] = u; }); } catch (e) { pics = {}; }
        res.status(200).json({ ok: true, me: u.name, orders: list, today: ilDay(), at: new Date().toISOString(), tr, pics }); return; }
      if (a === "whimg") { const { db } = await readDb(); if (!okCode(db)) { res.status(401).json({ error: "צריך להתחבר מחדש" }); return; } const o = (db?.orders || []).find(x => x.id === String(req.query.id || "")); const ti = req.query.t !== undefined && req.query.t !== "" ? +req.query.t : -1;
        const src = ti >= 0 ? (o?.types || [])[ti]?.cardImg : (o?.cardImg || (o?.types || []).find(t => t.cardImg)?.cardImg); if (!src) { res.status(404).json({ error: "אין תמונה" }); return; }
        if (whPhotoOk(src)) { try { const r = await fetch(src, { cache: "no-store" }); const buf = decrypt(Buffer.from(await r.arrayBuffer())); res.status(200).json({ ok: true, type: buf[0] === 0x89 ? "image/png" : "image/jpeg", b64: buf.toString("base64"), plain: true }); } catch (e) { res.status(200).json({ ok: false }); } return; }
        try { let url = src; if (!/\.(jpe?g|png|webp)(\?|$)/i.test(url)) { const h = await (await fetch(url)).text(); url = (h.match(/<img src="([^"]+)"/) || [])[1] || ""; if (url && url.startsWith("/")) url = new URL(url, src).toString(); }
          if (!/^https:\/\//.test(url)) throw new Error("no img"); const r = await fetch(url); const buf = Buffer.from(await r.arrayBuffer());
          res.status(200).json({ ok: true, type: (r.headers.get("content-type") || "image/jpeg").split(";")[0], b64: buf.toString("base64") }); } catch (e) { res.status(200).json({ ok: false, error: String(e.message || e) }); } return; }
      if (a === "whphoto" && req.method === "POST") {   // proof picture of a shipment (stored encrypted; only Moshe sees it in the back office)
        const b = await readBody(req) || {}; const { db } = await readDb(); if (!okCode(db)) { res.status(401).json({ error: "צריך להתחבר מחדש" }); return; }
        const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.data || "")); if (!m) { res.status(400).json({ error: "תמונה לא תקינה" }); return; }
        const buf = Buffer.from(m[2], "base64"); if (buf.length > 3e6) { res.status(400).json({ error: "התמונה גדולה מדי" }); return; }
        const r = await put(WH_PHOTO + String(b.id || "x").replace(/[^A-Za-z0-9-]/g, "").slice(0, 40) + ".bin", encrypt(buf), { access: "public", contentType: "application/octet-stream", addRandomSuffix: true });
        res.status(200).json({ ok: true, url: r.url }); return; }
      if (a === "whset" && req.method === "POST") { const b = await readBody(req) || {}; const id = String(b.id || ""); const { db } = await readDb(); if (!okCode(db)) { res.status(401).json({ error: "צריך להתחבר מחדש" }); return; }
        const o = (db?.orders || []).find(x => x.id === id && ["approved", "pending"].includes(x.status));
        if (!o) { res.status(404).json({ error: "ההזמנה לא נמצאה" }); return; }
        if (o.status === "approved" && !b.release) { const { st: s0 } = await readWh(); if (agHeld(o, s0) && !whActive(s0.orders[o.id])) { res.status(409).json({ error: "⏸ יועצת עדכנה את ההזמנה הרגע. מחכים לאישור של משה." }); return; } }
        if (o.status !== "approved" && !(b.action === "take" && b.release)) { res.status(409).json({ error: "⏸ משה החזיר את ההזמנה לבדיקה. לא ממשיכים עד שתאושר שוב." }); return; }
        const uid = String(b.uid || crypto.randomUUID()).replace(/[^A-Za-z0-9-]/g, "").slice(0, 40), at = new Date().toISOString(), who = u.name;
        const lines = whLines(o, db), ver = whVer(o, lines), line = k => lines.find(l => l.key === String(k || ""));
        { const { st: cur } = await readWh(); const w0 = cur.orders[id] || {};
          if (b.action === "packed" && +b.delta > 0 && !whSampleOk(o, w0)) { res.status(409).json({ error: "📸 קודם מארז דוגמה – ממשיכים רק אחרי שמשה מאשר אותו" }); return; }
          if ((b.action === "ship" || (b.action === "stage" && b.ful === "ready")) && !whSampleOk(o, w0)) { res.status(409).json({ error: "📸 מארז הדוגמה עוד לא אושר ע״י משה" }); return; }
          if ((b.action === "ship" || (b.action === "stage" && b.ful === "ready")) && whNeedCarton(o) && !w0.carton?.photo) { res.status(409).json({ error: "📦 חסרה תמונה של הקרטון הגדול הראשון" }); return; }
          if ((b.action === "sample" || b.action === "carton") && !whPhotoOk(b.photo)) { res.status(400).json({ error: "📸 צריך תמונה" }); return; }
          if (b.action === "sample" && !whTypes(o).includes(String(b.type || ""))) { res.status(400).json({ error: "סוג מארז לא מוכר" }); return; } }
        if (b.action === "ship") {
          if (whNeedAddr(o)) { res.status(409).json({ error: "📎 עוד לא הגיע קובץ הכתובות – אי אפשר לסמן יציאה. משה צריך לאשר שהכתובות אצלו." }); return; }
          if (!(+b.boxes > 0)) { res.status(400).json({ error: "כמה מארזים יוצאים?" }); return; }
          if (b.photo && !whPhotoOk(b.photo)) { res.status(400).json({ error: "תמונה לא תקינה" }); return; }
          }
        if (b.action === "issue" && !String(b.text || "").trim() && !line(b.key)) { res.status(400).json({ error: "מה הבעיה?" }); return; }
        if (b.action === "issue" && b.photo && !whPhotoOk(b.photo)) { res.status(400).json({ error: "תמונה לא תקינה" }); return; }
        let issue = null, ship = null, mail = "", sample = null, carton = false;
        let issueHe = "", issueOrig = ""; if (b.action === "issue" && ["en", "ar"].includes(b.lang) && String(b.text || "").trim()) { issueOrig = String(b.text).slice(0, 400);
          try { issueHe = (await trMap([issueOrig], "he"))[issueOrig.trim()] || ""; } catch (e) {} }
        const st = await updateWh(s => { const w = s.orders[id] ??= { checks: {}, issues: [], log: [] }; w.checks ??= {}; w.issues ??= []; w.log ??= []; w.ships ??= []; w.mailed ??= {};
          s.u ??= []; if (s.u.includes(uid)) return s;   // this action was already saved (retry after a lost connection)
          w.team ??= []; if (!(b.action === "take" && b.release) && !w.team.includes(who)) { w.team.push(who); if (w.team.length > 12) w.team.shift(); }   // everyone who works on the order is on its team
          if (b.action === "join") { w.log.push({ at, by: who, t: "🙋 הצטרף/ה לאריזה" }); w.take = w.take || { by: who, at }; }
          if (b.action === "take") { if (b.release) w.team = w.team.filter(x => x !== who); w.take = b.release ? (w.team.length ? { by: w.team[0], at } : null) : { by: who, at }; if (!b.release) w.seen = ver; w.log.push({ at, by: who, t: b.release ? "שחרר את ההזמנה" : "התחיל לארוז" }); }
          else if (b.action === "check") { const l = line(b.item); if (l) { if (b.on) w.checks[l.key] = { by: who, at, q: l.qty }; else delete w.checks[l.key]; } }
          else if (b.action === "ack") { w.seen = ver; Object.keys(w.checks).forEach(k => { const l = line(k); if (!l || +w.checks[k].q !== l.qty) delete w.checks[k]; }); w.log.push({ at, by: who, t: "🔄 ראה את השינוי בהזמנה" }); }
          else if (b.action === "packed") { const n = Math.round(+b.delta || 0); w.packed = Math.max(0, Math.min(+o.boxes || 0, (+w.packed || 0) + n)); }
          else if (b.action === "stage" && ["packing", "ready"].includes(b.ful)) { w.ful = b.ful; w.at = at; w.by = who; w.log.push({ at, by: who, t: "שלב: " + b.ful }); if (b.ful === "ready") { w.packed = Math.max(+w.packed || 0, +o.boxes || 0); w.take = w.take || { by: who, at }; if (!w.mailed.ready) { w.mailed.ready = at; mail = "ready"; } } }
          else if (b.action === "ship" && Math.max(0, (+o.boxes || 0) - w.ships.reduce((t, x) => t + (+x.boxes || 0), 0)) > 0) { const left = Math.max(0, (+o.boxes || 0) - w.ships.reduce((t, x) => t + (+x.boxes || 0), 0)), n = Math.min(left, Math.round(+b.boxes));
            ship = { id: uid, at, by: who, boxes: n, cartons: Math.max(0, Math.round(+b.cartons || 0)), courier: String(b.courier || "").slice(0, 60), track: String(b.track || "").slice(0, 80), photo: b.photo || "" };
            w.ships.push(ship); const total = w.ships.reduce((t, x) => t + (+x.boxes || 0), 0); ship.full = total >= (+o.boxes || 0); ship.total = total;
            w.packed = Math.max(+w.packed || 0, Math.min(+o.boxes || 0, total)); w.log.push({ at, by: who, t: `🚚 יצאו ${n} מארזים (${total}/${+o.boxes || 0})` });
            if (ship.full) { w.ful = "shipped"; w.at = at; w.by = who; w.take = w.take || { by: who, at }; if (!w.mailed.shipped) { w.mailed.shipped = at; mail = "shipped"; } } }
          else if (b.action === "sample") { const t = String(b.type || ""); (w.samples ??= {})[t] = { photo: b.photo, at, by: who, st: "wait" }; sample = t; w.take = w.take || { by: who, at }; w.log.push({ at, by: who, t: `📸 מארז דוגמה${t ? " – " + t : ""} נשלח לאישור` }); }
          else if (b.action === "carton") { w.carton = { photo: b.photo, at, by: who }; carton = true; w.log.push({ at, by: who, t: "📦 צולם הקרטון הגדול הראשון" }); }
          else if (b.action === "issue") { const l = line(b.key); issue = { id: uid, at, by: who, kind: ["missing", "damaged", "other"].includes(b.kind) ? b.kind : "other", key: l?.key || "", name: l?.name || "", qty: Math.max(0, Math.round(+b.qty || 0)), t: issueHe || String(b.text || "").slice(0, 400), ...(issueHe ? { orig: issueOrig } : {}), ...(b.photo ? { photo: b.photo } : {}), st: "open" };
            w.issues.push(issue); w.log.push({ at, by: who, t: "⚠️ " + [issue.name, issue.qty ? `חסרים ${issue.qty}` : "", issue.t].filter(Boolean).join(" · ") }); }
          s.u.push(uid); if (s.u.length > 400) s.u.splice(0, s.u.length - 400);
          if (w.log.length > 100) w.log.splice(0, w.log.length - 100); if (w.issues.length > 40) w.issues.splice(0, w.issues.length - 40); return s; }, uid);
        const org = o.customer?.org || o.customer?.name || "", tst = o.test ? "🧪 תרגול · " : "";
        if (issue) { const K = { missing: "חסר", damaged: "פגום", other: "בעיה" }[issue.kind], t = `${tst}⚠️ ${K} במחסן · ${o.ref} · ${org}`, body = [issue.name, issue.qty ? `${issue.qty} יח׳` : "", issue.t].filter(Boolean).join(" · ");
          await ntfyPush(t, `${body} (${who})`, undefined, whOrderLink(id)).catch(() => {}); await notify(t, `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px"><p><b>${escH(t)}</b></p><p>${escH(body)}</p><p>דווח ע״י ${escH(who)}. לטיפול: ממשק הניהול ← ההזמנה ← "📦 מהמחסן".</p></div>`).catch(() => {}); }
        if (sample !== null) { const lk = whqLinks(id, sample, b.photo);
          await ntfyPush(`${tst}📸 מארז דוגמה מחכה לאישורך · ${o.ref}`, `${org}${sample ? " · " + sample : ""} · ${who}. ✓ מאשר – המחסן ממשיך מיד. ✕ לתקן – נפתח הממשק לכתוב מה לתקן.`, undefined, whOrderLink(id),
            { attach: lk.img, actions: [{ action: "http", label: "✓ מאשר", url: lk.ok, method: "POST", clear: true }, { action: "view", label: "✕ לתקן", url: whOrderLink(id) }] }).catch(() => {}); }
        // carton photo: no phone push (Moshe, Dec 2026) – it waits in the 📸 מהמחסן tab and in the evening summary
        // shipment: no phone push – it shows on the order and in the evening summary
        if (agOf(o) && (mail === "ready" || ship)) await agNotify(agOf(o), `${tst}${mail === "ready" ? `📦 ההזמנה של ${org} ארוזה ומוכנה` : ship.full ? `🚚 ההזמנה של ${org} יצאה ללקוח` : `🚚 יצאו ${ship.total} מתוך ${+o.boxes || 0} מארזים של ${org}`}`, o.ref, mail === "ready" ? "ready" : "ship" + (ship?.total || "")).catch(() => {});
        if (mail && db?.settings?.autoCustMail && o.customer?.email) await sendCustMail(o.customer.email, `נויה במתנה · עדכון להזמנה ${o.ref}`, custText(o, mail)).catch(() => {});
        res.status(200).json({ ok: true, order: whOrder(o, st.orders[id], db) }); return; }
    }
    if (a === "whq") {   // ✓ from the notification (signed; only while that same photo still waits)
      const q = whqValid(req, "ok"); if (!q) { res.statusCode = 403; res.setHeader("Content-Type", "text/plain; charset=utf-8"); res.end("הקישור לא תקף"); return; }
      const { done } = await whDecide(q.id, q.t, "ok", "", q.photo); res.status(200).setHeader("Content-Type", "text/plain; charset=utf-8"); res.end(done ? "✓ אושר – המחסן ממשיך לארוז" : "כבר טופל"); return; }
    if (a === "whqimg") {   // the sample photo inside the notification (signed)
      const q = whqValid(req, "img"); if (!q || !whPhotoOk(q.photo)) { res.status(403).end(); return; }
      try { const r = await fetch(q.photo, { cache: "no-store" }); const buf = decrypt(Buffer.from(await r.arrayBuffer())); res.setHeader("Content-Type", buf[0] === 0x89 ? "image/png" : "image/jpeg"); res.setHeader("Cache-Control", "private, max-age=86400"); res.status(200).end(buf); } catch (e) { res.status(404).end(); } return; }
    if (!authed(req)) { res.status(401).json({ error: "צריך להתחבר" }); return; }
    if (a === "agnotify" && req.method === "POST") {   // Moshe approved / changed / moved an order: tell the consultant who handles it
      const b = await readBody(req) || {}; res.status(200).json(await agNotify(b.name, b.t, b.ref, b.key).catch(e => ({ ok: false, error: String(e.message || e) }))); return; }
    if (a === "ai" && req.method === "GET") {   // the AI store for the Command Center
      const { store, rev } = await readAi();
      res.status(200).json({ store, rev, configured: !!process.env.ANTHROPIC_API_KEY, managers: AI.MANAGERS, directors: AI.DIRECTORS }); return;
    }
    if (a === "aiact" && req.method === "POST") {   // Moshe decides on a proposal: approve | reject | done | reopen | note. Records the decision only.
      const { id, action, note } = await readBody(req);
      if (!["approve", "reject", "done", "reopen", "note"].includes(action)) { res.status(400).json({ error: "bad action" }); return; }
      const out = await updateAi(s => { const t = (s.tasks || []).find(x => x.id === id); if (!t) throw Object.assign(new Error("not found"), { code: 404 });
        const at = new Date().toISOString(); t.thread = [...(t.thread || []), { from: "moshe", at, action, text: String(note || "").slice(0, 500) }];
        if (action !== "note") { t.status = { approve: "approved", reject: "rejected", done: "done", reopen: "open" }[action]; t.decidedAt = at; t.decidedBy = "moshe"; }
        return s; });
      res.status(200).json({ ok: true, rev: out.rev }); return;
    }
    if (a === "aitask" && req.method === "POST") {   // Moshe adds a task / question for a manager, the CEO or the board
      const { to, title, body } = await readBody(req);
      const ok = ["ceo", "board", ...AI.MANAGERS.map(m => m.id)];
      if (!ok.includes(to) || !String(title || "").trim()) { res.status(400).json({ error: "bad task" }); return; }
      const at = new Date().toISOString();
      const out = await updateAi(s => { s.tasks = [{ id: "moshe-" + Date.now().toString(36), at, from: "moshe", to, kind: "handoff", title: String(title).slice(0, 80), body: String(body || "").slice(0, 600), evidence: [], impact: { amount: 0, note: "" }, refs: {}, priority: 2, status: "open", thread: [] }, ...(s.tasks || [])]; return s; });
      res.status(200).json({ ok: true, rev: out.rev }); return;
    }
    if (a === "aiset" && req.method === "POST") {   // which managers run
      const { managers } = await readBody(req);
      const ids = (Array.isArray(managers) ? managers : []).filter(m => AI.MANAGERS.some(x => x.id === m));
      const out = await updateAi(s => { s.settings = { ...(s.settings || {}), managers: ids }; return s; });
      res.status(200).json({ ok: true, rev: out.rev }); return;
    }
    if (a === "me") { res.status(200).json({ ok: true }); return; }
    if (a === "jackpots" && req.method === "GET") { res.status(200).json({ ...(await readJack()), mail: !!process.env.RESEND_API_KEY }); return; }
    if (a === "notifytest" && req.method === "POST") { const r = await jackMail({ at: new Date().toISOString() }, true); res.status(r.ok ? 200 : 400).json(r); return; }
    if (a === "mapdata" && req.method === "POST") {   // owner only: delivered cities (counts only)
      const b = await readBody(req) || {}; const cities = {};
      Object.entries(b.cities || {}).slice(0, 2000).forEach(([k, v]) => { const n = String(k).slice(0, 40).trim(); if (n && +v > 0) cities[n] = Math.round(+v); });
      const places = Math.max(0, Math.min(5000, Math.round(+b.places || 0)));
      await put(MAP_CUR, JSON.stringify({ cities, places, updatedAt: new Date().toISOString() }), { access: "public", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 300 });
      res.status(200).json({ ok: true, count: Object.keys(cities).length }); return;
    }
    if (a === "clients" && req.method === "POST") {   // owner only: save the personal links list
      const b = await readBody(req) || {};
      const list = (Array.isArray(b.list) ? b.list : []).slice(0, 500).map(x => ({ code: String(x.code || "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 30), name: String(x.name || "").slice(0, 80), logo: /^https:\/\//.test(x.logo || "") ? String(x.logo).slice(0, 400) : "", agent: String(x.agent || "").slice(0, 40), off: !!x.off, at: x.at || new Date().toISOString() })).filter(x => x.code && x.name);
      await put(CLIENTS_CUR, JSON.stringify({ list, savedAt: new Date().toISOString() }), { access: "public", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60 });
      seasonCache.at = 0; res.status(200).json({ ok: true, count: list.length }); return;
    }
    if (a === "icount" && req.method === "GET") {   // connection check (read-only call: the document types of the account)
      const tok = process.env.ICOUNT_TOKEN; if (!tok) { res.status(200).json({ ok: false, error: "no token" }); return; }
      if (!req.query.test) { res.status(200).json({ ok: true }); return; }
      const probe = String(req.query.probe || "");   // owner-only READ calls (lists), used to plan the item sync
      if (probe) { if (!/^(inventory\/(get_items|get_list|list|items|info)|item\/(get_list|list|info)|items\/(get_list|list))$/.test(probe)) { res.status(400).json({ ok: false, error: "not allowed" }); return; }
        const r = await fetch("https://api.icount.co.il/api/v3.php/" + probe, { method: "POST", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" }, body: JSON.stringify({ limit: 5000, ...(req.query.page ? { page: +req.query.page } : {}) }) });
        const j = await r.json().catch(() => ({})); res.status(200).json({ http: r.status, ...j }); return; }
      try { const r = await fetch("https://api.icount.co.il/api/v3.php/doc/types", { method: "POST", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" }, body: "{}" });
        const j = await r.json().catch(() => ({})); res.status(200).json(r.ok && j.status !== false ? { ok: true, live: true, types: j.doctypes || j.data?.doctypes || null } : { ok: false, error: j.reason || j.message || j.error || ("status " + r.status) });
      } catch (e) { res.status(200).json({ ok: false, error: String(e.message || e) }); } return;
    }
    if (a === "icountinv" && req.method === "POST") {   // owner only: iCount inventory calls (backup → delete old items → add the products), approved by the owner
      const tok = process.env.ICOUNT_TOKEN; if (!tok) { res.status(200).json({ status: false, reason: "no token" }); return; }
      const b = await readBody(req) || {}; const m = String(b.method || "");
      if (!/^inventory\/[a-z_]{2,40}$/.test(m) && !/^doc\/(info|search|list|get_doc_url)$/.test(m) && m !== "bank/get_list" && !/^client\/(find|get_list|info)$/.test(m)) { res.status(400).json({ status: false, reason: "not allowed" }); return; }
      try { const r = await fetch("https://api.icount.co.il/api/v3.php/" + m, { method: "POST", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" }, body: JSON.stringify(b.body || {}) });
        const j = await r.json().catch(() => ({})); delete j.api; res.status(200).json(j); } catch (e) { res.status(200).json({ status: false, reason: String(e.message || e) }); } return;
    }
    if (a === "icountcancel" && req.method === "POST") {   // owner only: cancel an iCount ORDER that a newer order replaced (never a tax document)
      const tok = process.env.ICOUNT_TOKEN; if (!tok) { res.status(200).json({ ok: false, error: "חסר ICOUNT_TOKEN ב-Vercel" }); return; }
      const b = await readBody(req) || {}; const docnum = String(b.docnum || "").replace(/\D/g, "");
      if (!docnum) { res.status(400).json({ ok: false, error: "חסר מספר מסמך" }); return; }
      try { const r = await fetch("https://api.icount.co.il/api/v3.php/doc/cancel", { method: "POST", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
          body: JSON.stringify({ doctype: "order", docnum: +docnum, reason: String(b.reason || "הוחלפה בהזמנה מעודכנת").slice(0, 200) }) });
        const j = await r.json().catch(() => ({})); res.status(200).json(r.ok && j.status !== false ? { ok: true } : { ok: false, error: j.reason || j.message || j.error_description || j.error || ("status " + r.status) });
      } catch (e) { res.status(200).json({ ok: false, error: String(e.message || e) }); } return; }
    if (a === "icount" && req.method === "POST") {   // owner only: create a document in iCount from an approved order (token in ICOUNT_TOKEN, set by the owner in Vercel)
      const tok = process.env.ICOUNT_TOKEN; if (!tok) { res.status(200).json({ ok: false, error: "חסר ICOUNT_TOKEN ב-Vercel" }); return; }
      const b = await readBody(req) || {};
      const doctype = ["deal", "offer", "order", "invoice", "invrec", "delcert"].includes(b.doctype) ? b.doctype : "deal";
      const items = (Array.isArray(b.items) ? b.items : []).slice(0, 200).map(i => ({ description: String(i.description || "").slice(0, 200), quantity: Math.max(0, +i.quantity || 0), unitprice: Math.round((+i.unitprice || 0) * 100) / 100,
        ...(i.sku ? { sku: String(i.sku).slice(0, 40) } : {}), ...(+i.inventory_item_id ? { inventory_item_id: +i.inventory_item_id } : {}) })).filter(i => i.description && i.quantity);
      if (!items.length || !b.client_name) { res.status(400).json({ ok: false, error: "חסרים לקוח או שורות" }); return; }
      const body = { doctype, lang: "he", currency_code: "ILS", client_name: String(b.client_name).slice(0, 120), items, hwc: String(b.comments || "").slice(0, 500) };
      if (+b.client_id > 0) body.client_id = +b.client_id;   // existing customer card in iCount
      if (b.email) body.email = String(b.email).slice(0, 120);
      if (b.phone) body.client_phone = String(b.phone).slice(0, 30);
      if (b.vat_id) body.vat_id = String(b.vat_id).slice(0, 20);
      if (doctype === "invrec") {   // a tax invoice-receipt must say how the customer paid
        const p = b.pay || {}, sum = Math.round((+p.sum || 0) * 100) / 100, date = /^\d{4}-\d{2}-\d{2}$/.test(p.date || "") ? p.date : new Date().toISOString().slice(0, 10);
        if (!(sum > 0)) { res.status(400).json({ ok: false, error: "חסר סכום תשלום" }); return; }
        if (p.method === "cash") body.cash = { sum };
        else if (p.method === "cheque") body.cheques = [{ sum, date, bank: +p.bank || 0, branch: +p.branch || 0, account: String(p.account || ""), number: String(p.number || "") }];
        else if (p.method === "cc") { const n = Math.max(1, Math.min(36, parseInt(p.payments) || 1)), first = Math.round((sum - Math.floor(sum / n * 100) / 100 * (n - 1)) * 100) / 100;
          if (!/^\d{4}$/.test(String(p.last4 || "")) || !p.conf) { res.status(400).json({ ok: false, error: "באשראי צריך 4 ספרות אחרונות ומספר אישור" }); return; }
          body.cc = [{ sum, date, num_of_payments: n, first_payment: n > 1 ? first : sum, card_type: ["VISA", "MASTERCARD", "ISRACARD", "AMEX", "DINERS"].includes(p.cardType) ? p.cardType : "VISA", card_number: String(p.last4), confirmation_code: String(p.conf).slice(0, 20) }]; }
        else body.banktransfer = { sum, date, account: 1 };
      }
      try {
        const r = await fetch("https://api.icount.co.il/api/v3.php/doc/create", { method: "POST", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || j.status === false) { res.status(200).json({ ok: false, error: j.reason || j.message || j.error || ("status " + r.status) }); return; }
        const d = j.data || j;
        let clientId = +b.client_id || 0; if (clientId) await icFillEmpty(clientId, { phone: b.phone, email: b.email, vat: b.vat_id });
        if (!clientId && (d.docnum || d.doc_number)) { try { const ri = await fetch("https://api.icount.co.il/api/v3.php/doc/info", { method: "POST", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" }, body: JSON.stringify({ doctype, docnum: +(d.docnum || d.doc_number) }) }); const ji = await ri.json(); clientId = +ji?.doc_info?.client_id || 0; } catch (e) {} }
        res.status(200).json({ ok: true, doctype, docnum: d.docnum || d.doc_number || "", url: d.pdf_link || d.doc_url || "", client_id: clientId }); return;
      } catch (e) { res.status(200).json({ ok: false, error: String(e.message || e) }); return; }
    }
    if (a === "whstate") { const { st } = await readWh(); res.status(200).json({ ok: true, orders: st.orders || {} }); return; }
    if (a === "whissue" && req.method === "POST") {   // Moshe answers / closes a problem the warehouse reported; the tablet shows the answer
      const b = await readBody(req) || {}; const id = String(b.id || ""), iid = String(b.iid || ""), uid = "adm-" + crypto.randomUUID().slice(0, 20);
      const st = await updateWh(s => { const x = (s.orders[id]?.issues || []).find(y => String(y.id || y.at) === iid); if (!x) return s;
        if (b.st === "done" || b.st === "open") { x.st = b.st; if (b.st === "done") { x.doneAt = new Date().toISOString(); x.doneBy = "משה"; } }
        if (typeof b.reply === "string") x.reply = b.reply.slice(0, 300); (s.u ??= []).push(uid); return s; }, uid);
      res.status(200).json({ ok: true, w: st.orders[id] || null }); return; }
    if (a === "whsample" && req.method === "POST") {   // Moshe: ✓ the sample box is right / ✕ fix it (with a note the tablet shows)
      const b = await readBody(req) || {}; const { st } = await whDecide(String(b.id || ""), String(b.type || ""), b.st, b.note);
      res.status(200).json({ ok: true, w: st.orders[String(b.id || "")] || null }); return; }
    if (a === "whphotoget") { const url = String(req.query.u || ""); if (!whPhotoOk(url)) { res.status(400).json({ ok: false }); return; }
      try { const r = await fetch(url, { cache: "no-store" }); const buf = decrypt(Buffer.from(await r.arrayBuffer()));
        res.status(200).json({ ok: true, type: buf[0] === 0x89 ? "image/png" : "image/jpeg", b64: buf.toString("base64") }); } catch (e) { res.status(200).json({ ok: false }); } return; }
    if (a === "ntfysend" && req.method === "POST") { const b = await readBody(req) || {}; const r = await ntfyPush(String(b.title || "נויה במתנה").slice(0, 120), String(b.text || "").slice(0, 500)); res.status(200).json(r); return; }
    if (a === "ntfytest" && req.method === "POST") { const r = await ntfyPush("🔔 בדיקה – נויה במתנה", "ההתראות על הזמנות חדשות פועלות ✓"); res.status(200).json(r); return; }
    if (a === "fetchfile" && req.method === "POST") {   // owner only: bring an iCount document (PDF) or a picture of ours into the back office, to attach it when sharing
      const b = await readBody(req) || {}; let u; try { u = new URL(String(b.url || "")); } catch (e) { res.status(400).json({ ok: false, error: "bad url" }); return; }
      if (u.protocol !== "https:" || !/(^|\.)(icount\.co\.il|public\.blob\.vercel-storage\.com)$/i.test(u.hostname)) { res.status(400).json({ ok: false, error: "host not allowed" }); return; }
      try { const r = await fetch(u.toString(), { redirect: "follow" }); if (!r.ok) { res.status(200).json({ ok: false, error: "status " + r.status }); return; }
        const fu = new URL(r.url || u.toString()); if (!/(^|\.)(icount\.co\.il|public\.blob\.vercel-storage\.com)$/i.test(fu.hostname)) { res.status(200).json({ ok: false, error: "redirected away" }); return; }
        const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > 8e6) { res.status(200).json({ ok: false, error: "too big" }); return; }
        res.status(200).json({ ok: true, type: (r.headers.get("content-type") || "").split(";")[0], b64: buf.toString("base64") }); return;
      } catch (e) { res.status(200).json({ ok: false, error: String(e.message || e) }); return; }
    }
    if (a === "custmail" && req.method === "POST") {   // owner only: status update e-mail to a customer (needs a verified sending domain in Resend)
      const b = await readBody(req); const to = String(b?.to || "").trim(), text = String(b?.text || "").slice(0, 4000), subject = String(b?.subject || "נויה במתנה").slice(0, 150);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to) || !text) { res.status(400).json({ ok: false, error: "חסר מייל או תוכן" }); return; }
      const key = process.env.RESEND_API_KEY; if (!key) { res.status(200).json({ ok: false, error: "חסר RESEND_API_KEY" }); return; }
      const from = process.env.CUSTOMER_FROM || "";
      if (!from) { res.status(200).json({ ok: false, error: "עוד לא אומת דומיין שליחה (noyaglobal.com) ב-Resend" }); return; }
      const html = `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:16px;line-height:1.7;color:#3f271c;white-space:pre-wrap">${escH(text).replace(/(https:\/\/[^\s<]+)/g, '<a href="$1">$1</a>')}</div>`;
      const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from, to: [to], reply_to: process.env.NOTIFY_EMAIL || "moshe@noyaglobal.com", subject, html, text }) });
      const j = await r.json().catch(() => ({})); res.status(200).json(r.ok ? { ok: true } : { ok: false, error: j.message || ("status " + r.status) }); return;
    }
    if ((a === "jackpotdone" || a === "jackpotdel") && req.method === "POST") {
      const { id } = await readBody(req); const s = await readJack(); const w = s.wins.find(x => x.id === String(id || ""));
      if (!w) { res.status(404).json({ error: "לא נמצא" }); return; }
      if (a === "jackpotdone" && !w.donated) { w.donated = true; w.donatedAt = new Date().toISOString(); s.meals += JACK_MEALS; }
      if (a === "jackpotdel" && !w.donated) s.wins = s.wins.filter(x => x !== w);
      await saveJack(s); res.status(200).json(s); return;
    }

    if (a === "showcase" && req.method === "PUT") {
      const { list: l } = await readBody(req);
      const clean = cleanShow(l);
      const payload = JSON.stringify({ list: clean, savedAt: new Date().toISOString() });
      await put(SHOW_CURRENT, payload, { access: "public", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60 });
      await put(`${SHOW_PREFIX}list-${Date.now()}.json`, payload, { access: "public", contentType: "application/json", addRandomSuffix: true });   // history
      if (Math.random() < 0.2) {   // prune old history now and then, not on every save
        const { blobs } = await list({ prefix: SHOW_PREFIX + "list-" });
        blobs.sort((x, y) => y.uploadedAt - x.uploadedAt);
        const old = blobs.slice(10).map(b => b.url); if (old.length) await del(old);
      }
      res.status(200).json({ ok: true, list: clean }); return;
    }
    if (a === "showcaseimg" && req.method === "POST") {
      const { image } = await readBody(req);
      const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(image || "");
      if (!m) { res.status(400).json({ error: "bad image" }); return; }
      const buf = Buffer.from(m[2], "base64");
      if (buf.length > MAX_FILE) { res.status(413).json({ error: "too big" }); return; }
      const b = await put(`${SHOW_PREFIX}img-${crypto.randomBytes(6).toString("hex")}.${m[1] === "jpeg" ? "jpg" : m[1]}`, buf, { access: "public", contentType: `image/${m[1]}`, addRandomSuffix: false });
      res.status(200).json({ url: b.url }); return;
    }
    if (a === "data" && req.method === "GET") { res.status(200).json(await readDb()); return; }
    if (a === "data" && req.method === "PUT") { seasonCache.at = 0;
      let body;
      if (String(req.headers["x-enc"] || "") === "gzip") {   // the back office sends its data compressed (~8× smaller – far from the 4.5MB request limit)
        let raw = Buffer.isBuffer(req.body) ? req.body : req.body instanceof Uint8Array ? Buffer.from(req.body) : null; if (!raw) { const ch = []; for await (const c of req) ch.push(c); raw = Buffer.concat(ch); }
        body = JSON.parse(zlib.gunzipSync(raw).toString()); }
      else body = await readBody(req);
      const { db, baseRev } = body || {};
      if (!db || typeof db !== "object" || !Array.isArray(db.products) || !Array.isArray(db.shipments)) { res.status(400).json({ error: "bad data" }); return; }
      const versions = await dbVersions();
      const cur = versions[0]?.pathname || "";
      if ((baseRev || "") !== cur) { res.status(409).json({ error: "הנתונים עודכנו בחלון אחר. רעננו את הדף." }); return; }
      db.savedAt = new Date().toISOString();
      const blob = await put(DB_PREFIX + "db.bin", encrypt(Buffer.from(JSON.stringify(db))), { access: "public", contentType: "application/octet-stream", addRandomSuffix: true });
      const old = versions.slice(KEEP_VERSIONS - 1).map(b => b.url);
      if (old.length) await del(old).catch(() => {});
      // an order Moshe has just approved → the warehouse tablets ring (once per approval)
      const fresh = (db.orders || []).filter(o => o.status === "approved" && o.approvedAt && Date.now() - new Date(o.approvedAt).getTime() < 30 * 60e3);
      if (fresh.length) { let rang = {}; try { rang = (await readAgn()).st.whn || {}; } catch (e) {}
        for (const o of fresh.slice(0, 10)) { const k = `n|${o.id}|${o.approvedAt}`; if (!rang[k]) await whNotify(`${o.test ? "🧪 " : ""}🆕 הזמנה חדשה לאריזה`, `${o.customer?.org || o.customer?.name || ""} · ${+o.boxes || 0} מארזים`, k).catch(() => {}); } }
      res.status(200).json({ rev: blob.pathname, savedAt: db.savedAt }); return;
    }

    if (a === "upload" && req.method === "POST") {
      let name = "file";
      try { name = decodeURIComponent(String(req.headers["x-file-name"] || "file")); } catch (e) {}
      name = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(-120) || "file";
      const folder = String(req.headers["x-folder"] || "misc").replace(/[^a-z0-9_-]/gi, "").slice(0, 40) || "misc";
      const raw = await readRaw(req);
      if (!raw.length) { res.status(400).json({ error: "קובץ ריק" }); return; }
      const blob = await put(`${DOC_PREFIX}${folder}/${crypto.randomBytes(9).toString("hex")}.bin`, encrypt(raw), { access: "public", contentType: "application/octet-stream", addRandomSuffix: true });
      res.status(200).json({ doc: { url: blob.url, name, size: raw.length, type: String(req.headers["content-type"] || "application/octet-stream").slice(0, 80), uploadedAt: new Date().toISOString() } });
      return;
    }
    if (a === "file" && req.method === "GET") {
      const url = String(req.query.url || "");
      if (!blobUrlOk(url)) { res.status(400).json({ error: "bad url" }); return; }
      const r = await fetch(url, { cache: "no-store" });
      if (!r.ok) { res.status(404).json({ error: "הקובץ לא נמצא" }); return; }
      const buf = decrypt(Buffer.from(await r.arrayBuffer()));
      const name = String(req.query.name || "file").replace(/[\r\n"]/g, "").slice(0, 120);
      const type = /^[\w.+-]+\/[\w.+-]+$/.test(String(req.query.type || "")) ? String(req.query.type) : "application/octet-stream";
      res.setHeader("Content-Type", type);
      res.setHeader("Content-Disposition", `${req.query.dl ? "attachment" : "inline"}; filename="file"; filename*=UTF-8''${encodeURIComponent(name)}`);
      res.status(200).send(buf); return;
    }
    if (a === "extract" && req.method === "POST") {
      const body = await readBody(req);
      let content;
      if (body.text) content = [{ type: "input_text", text: `Document "${String(body.name || "sheet").slice(0, 100)}" as CSV:\n` + String(body.text).slice(0, 120000) }];
      else {
        if (!blobUrlOk(body.url)) { res.status(400).json({ error: "bad url" }); return; }
        const r = await fetch(body.url, { cache: "no-store" });
        if (!r.ok) { res.status(404).json({ error: "הקובץ לא נמצא" }); return; }
        const buf = decrypt(Buffer.from(await r.arrayBuffer()));
        const type = String(body.type || "");
        if (/pdf/.test(type) || buf.subarray(0, 4).toString() === "%PDF") content = [{ type: "input_file", filename: "document.pdf", file_data: "data:application/pdf;base64," + buf.toString("base64") }];
        else if (/^image\/(jpeg|png|webp|gif)$/.test(type)) content = [{ type: "input_image", image_url: `data:${type};base64,` + buf.toString("base64") }];
        else { res.status(400).json({ error: "אפשר לשלוף מ-PDF, מתמונה או מאקסל" }); return; }
      }
      res.status(200).json({ result: await extractWithAI(content) }); return;
    }
    if (a === "inbox" && req.method === "GET") {
      const { blobs } = await list({ prefix: INBOX_PREFIX, limit: 300 });
      const orders = [];
      for (const b of blobs) {
        try { const r = await fetch(b.url, { cache: "no-store" }); if (r.ok) orders.push({ ...JSON.parse(decrypt(Buffer.from(await r.arrayBuffer())).toString()), _url: b.url }); } catch (e) {}
      }
      res.status(200).json({ orders }); return;
    }
    if (a === "inboxdone" && req.method === "POST") {
      const { urls } = await readBody(req);
      const ok = (Array.isArray(urls) ? urls : []).filter(u => { try { const x = new URL(u); return x.hostname.endsWith(".blob.vercel-storage.com") && x.pathname.startsWith("/" + INBOX_PREFIX); } catch (e) { return false; } });
      if (ok.length) await del(ok);
      res.status(200).json({ ok: true, removed: ok.length }); return;
    }
    if (a === "retouch" && req.method === "POST") {   // GPT Image: place the exact product on a neutral studio background
      const key = process.env.OPENAI_API_KEY; if (!key) { res.status(500).json({ error: "OPENAI_API_KEY לא מוגדר" }); return; }
      const { image, prompt, quality, ref } = await readBody(req);
      const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(image || "");
      if (!m) { res.status(400).json({ error: "bad image" }); return; }
      const form = new FormData();
      form.append("model", process.env.OPENAI_IMAGE_MODEL || "gpt-image-2");
      form.append("prompt", String(prompt || "").slice(0, 4000));
      form.append("quality", ["low","medium","high"].includes(quality) ? quality : "high"); form.append("size", "1024x1024"); form.append("output_format", "png");
      form.append("image[]", new Blob([Buffer.from(m[2], "base64")], { type: `image/${m[1]}` }), `product.${m[1] === "jpeg" ? "jpg" : m[1]}`);
      const rm = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(ref || "");   // optional style reference (second image)
      if (rm) form.append("image[]", new Blob([Buffer.from(rm[2], "base64")], { type: `image/${rm[1]}` }), `style.${rm[1] === "jpeg" ? "jpg" : rm[1]}`);
      const r = await fetch("https://api.openai.com/v1/images/edits", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { res.status(502).json({ error: j?.error?.message || `OpenAI ${r.status}` }); return; }
      const b64 = j?.data?.[0]?.b64_json; if (!b64) { res.status(502).json({ error: "no image returned" }); return; }
      const blob = await put(`office/retouch/${crypto.randomBytes(9).toString("hex")}.png`, Buffer.from(b64, "base64"), { access: "public", contentType: "image/png", addRandomSuffix: true });
      res.status(200).json({ url: blob.url }); return;
    }
    if (a === "delfile" && req.method === "POST") {
      const { url } = await readBody(req);
      if (!blobUrlOk(url)) { res.status(400).json({ error: "bad url" }); return; }
      await del(url); res.status(200).json({ ok: true }); return;
    }
    res.status(404).json({ error: "unknown action" });
  } catch (e) {
    res.status(e.code === 413 ? 413 : 500).json({ error: e.code === 413 ? "הקובץ גדול מ-4.3MB" : String(e.message || e).slice(0, 200) });
  }
}
