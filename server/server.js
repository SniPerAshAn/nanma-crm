// Nanma CRM server – plain Node.js (v22+), no extra packages.
// Stores every CRM record in one SQLite file and gives the page the same
// data / sign-in / upload services it had on claude.ai.
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const DATA = process.env.NANMA_DATA || path.join(ROOT, "data");
const CFG_FILE = path.join(DATA, "config.json");
fs.mkdirSync(path.join(DATA, "files"), { recursive: true });
const cfg = Object.assign({ port: 3100, ownerId: "u_itNRQ_y8RhKbiy1QYdTsHA", tz: "Asia/Kolkata" },
  fs.existsSync(CFG_FILE) ? JSON.parse(fs.readFileSync(CFG_FILE, "utf8")) : {});

const db = new DatabaseSync(path.join(DATA, "crm.db"));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS docs(path TEXT PRIMARY KEY, coll TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, ver INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS docs_coll ON docs(coll);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, uid TEXT NOT NULL, exp INTEGER NOT NULL, stay INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS localusers(username TEXT PRIMARY KEY, uid TEXT NOT NULL, hash TEXT NOT NULL, salt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, name TEXT, type TEXT, size INTEGER, by TEXT, at INTEGER);`);

// ---------- access rules (same as the claude.ai version) ----------
const RULES = [
  ["", "view", "admin"], ["timelogs", "view", "admin"], ["timelogs/{self}", "view", "interact"],
  ["joins", "view", "admin"], ["joins/{self}", "view", "interact"], ["comments", "view", "interact"],
  ["messages", "view", "interact"], ["chat", "view", "interact"], ["leads", "admin", "admin"],
  ["pcards", "admin", "admin"], ["pcomments", "admin", "admin"], ["pmessages", "admin", "admin"],
  ["pchat", "admin", "admin"], ["esslp", "admin", "admin"], ["pevents", "admin", "admin"], ["activity", "view", "interact"],
  ["pactivity", "admin", "admin"], ["todolists", "view", "interact"], ["todos", "view", "interact"],
  ["docs", "view", "interact"], ["answers", "view", "interact"], ["boosts", "view", "interact"],
  ["logins", "admin", "admin"], ["logins/{self}", "view", "interact"], ["leaves", "view", "admin"],
  ["leaves/{self}", "view", "interact"], ["reqs", "view", "admin"], ["reqs/{self}", "view", "interact"],
  ["billing", "view", "admin"], ["billing/{self}", "view", "interact"], ["reviews", "view", "interact"],
  ["dms", "view", "interact"], ["sprate", "view", "admin"], ["sprate/{self}", "view", "interact"], ["hrdata", "admin", "admin"], ["pushtok", "owner", "owner"], ["private", "admin", "admin"], ["private/{self}", "view", "interact"]
].map(([p, read, write]) => ({ p, read, write, segs: p ? p.split("/") : [] }));
const LV = { view: 1, interact: 2, admin: 3, owner: 4 };
function ruleFor(docPath, uid) {
  const segs = docPath.split("/");
  let best = RULES[0], bestLen = 0, selfHit = false;
  for (const r of RULES) {
    if (r.segs.length > segs.length || r.segs.length < bestLen) continue;
    let ok = true, isSelf = false;
    for (let i = 0; i < r.segs.length; i++) {
      if (r.segs[i] === "{self}") { if (segs[i] !== uid) { ok = false; break; } isSelf = true; }
      else if (r.segs[i] !== segs[i]) { ok = false; break; }
    }
    if (ok && (r.segs.length > bestLen || (isSelf && !selfHit))) { best = r; bestLen = r.segs.length; selfHit = isSelf; }
  }
  return best;
}
function canRead(u, p) {
  if (p.startsWith("data/users/")) return p.split("/")[2] === u.id;
  if (u.level >= LV.owner) return true;
  return u.level >= LV[ruleFor(p, u.id).read];
}
function canWrite(u, p) {
  if (p.startsWith("data/users/")) return p.split("/")[2] === u.id;
  if (u.level >= LV.owner) return true;
  return u.level >= LV[ruleFor(p, u.id).write];
}

// ---------- records ----------
const qGet = db.prepare("SELECT data, ver FROM docs WHERE path=?");
const qColl = db.prepare("SELECT path, id, data, ver FROM docs WHERE coll=?");
const qSet = db.prepare("INSERT INTO docs(path,coll,id,data,ver,at) VALUES(?,?,?,?,1,?) ON CONFLICT(path) DO UPDATE SET data=excluded.data, ver=docs.ver+1, at=excluded.at");
const qDel = db.prepare("DELETE FROM docs WHERE path=?");
const collOf = p => { const s = p.split("/"); return s.slice(0, -1).join("/"); };
const idOf = p => p.split("/").pop();
const validPath = p => typeof p === "string" && p.length < 400 && !p.includes("..") && p.split("/").length % 2 === 0 && p.split("/").every(Boolean);
function getDoc(p) { const r = qGet.get(p); return r ? JSON.parse(r.data) : null; }

// ---------- people ----------
function people() {
  const by = {}, out = {};
  for (const j of qColl.all("joins")) { const d = JSON.parse(j.data) || {}; if (!d.code) continue; if (!by[d.code] || (d.at || 0) < by[d.code].at) by[d.code] = { u: j.id, at: d.at || 0 }; }
  for (const code in by) { const inv = getDoc("invites/" + code); if (inv) out[by[code].u] = { name: inv.name || "", role: inv.role || "staff", admin: !!inv.admin, code }; }
  return out;
}
const claimed = code => Object.values(people()).some(p => p.code === code);
const usernameTaken = un => { if (db.prepare("SELECT 1 FROM localusers WHERE username=?").get(un)) return true; return qColl.all("timelogs").some(t => { const l = (JSON.parse(t.data) || {}).lock; return l && String(l.u || "").toLowerCase() === un; }); };
function userInfo(uid) {
  const ps = people(); const p = ps[uid] || {};
  const owner = uid === cfg.ownerId;
  const admin = owner || p.admin || ["head", "manager", "hr"].includes(p.role);
  return { id: uid, name: p.name || (owner ? (cfg.ownerName || "Owner") : ""), isOwner: owner, canEdit: admin, level: owner ? LV.owner : admin ? LV.admin : LV.interact };
}

// ---------- sign-in ----------
const pbkdf2 = (pw, salt) => crypto.pbkdf2Sync(String(pw), String(salt), 150000, 32, "sha256").toString("hex");
function findLogin(username, password) {
  const un = String(username || "").trim().toLowerCase();
  const loc = db.prepare("SELECT uid, hash, salt FROM localusers WHERE username=?").get(un);
  if (loc && crypto.timingSafeEqual(Buffer.from(pbkdf2(password, loc.salt)), Buffer.from(loc.hash))) return loc.uid;
  for (const t of qColl.all("timelogs")) {
    const lock = (JSON.parse(t.data) || {}).lock;
    if (lock && String(lock.u || "").toLowerCase() === un && lock.h && lock.s) {
      const h = pbkdf2(password, lock.s);
      if (h.length === lock.h.length && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(lock.h))) return t.id;
    }
  }
  return null;
}
const IDLE = 30 * 60 * 1000;
function midnight() { // next 12:00 AM in India time
  const now = new Date(); const ist = new Date(now.getTime() + 5.5 * 3600e3);
  ist.setUTCHours(24, 0, 0, 0); return ist.getTime() - 5.5 * 3600e3;
}
function cookies(req) { const o = {}; (req.headers.cookie || "").split(";").forEach(c => { const i = c.indexOf("="); if (i > 0) o[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim()); }); return o; }
function session(req) {
  const tok = cookies(req).nanma_sid; if (!tok) return null;
  const s = db.prepare("SELECT * FROM sessions WHERE token=?").get(tok);
  if (!s || s.exp < Date.now()) { if (s) db.prepare("DELETE FROM sessions WHERE token=?").run(tok); return null; }
  if (!s.stay) db.prepare("UPDATE sessions SET exp=? WHERE token=?").run(Date.now() + IDLE, tok);
  return Object.assign(userInfo(s.uid), { token: tok });
}
const failed = new Map();

// ---------- live updates (server-sent events) ----------
const clients = new Set();
function broadcast(p, data) {
  const msg = "data: " + JSON.stringify({ p, d: data }) + "\n\n";
  for (const c of clients) { try { if (canRead(c.u, p)) c.res.write(msg); } catch (_) {} }
}
setInterval(() => { for (const c of clients) { try { c.res.write(": ping\n\n"); } catch (_) {} } }, 25000);

// ---------- helpers ----------
function send(res, code, body, type = "application/json") { res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" }); res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body)); }
function body(req, limit = 2e6) { return new Promise((ok, no) => { const ch = []; let n = 0; req.on("data", d => { n += d.length; if (n > limit) { no(new Error("too_large")); req.destroy(); } else ch.push(d); }); req.on("end", () => ok(Buffer.concat(ch))); req.on("error", no); }); }
const PUB = path.join(ROOT, "server");
// ---------- Phone push notifications (Firebase Cloud Messaging, HTTP v1) ----------
const FCM_FILE = path.join(DATA, "fcm.json");
let fcmTok = null;
function fcmCfg() { try { return JSON.parse(fs.readFileSync(FCM_FILE, "utf8")); } catch (_) { return null; } }
async function fcmAccess() {
  const k = fcmCfg(); if (!k) return null;
  if (fcmTok && fcmTok.exp > Date.now() + 60e3) return fcmTok.t;
  const now = Math.floor(Date.now() / 1000), b = x => Buffer.from(JSON.stringify(x)).toString("base64url");
  const unsigned = b({ alg: "RS256", typ: "JWT" }) + "." + b({ iss: k.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 });
  const jwt = unsigned + "." + crypto.sign("RSA-SHA256", Buffer.from(unsigned), k.private_key).toString("base64url");
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + jwt });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error((j.error_description || j.error || "Google sign-in failed") + "");
  fcmTok = { t: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 }; return fcmTok.t;
}
function pushToks(uid) { return ((getDoc("pushtok/" + uid) || {}).list) || {}; }
function pushSaveToks(uid, list) { const d = { list, at: Date.now() }; qSet.run("pushtok/" + uid, "pushtok", uid, JSON.stringify(d), Date.now()); }
async function pushSend(uids, title, body, data) {
  const k = fcmCfg(); if (!k) return 0; let tok; try { tok = await fcmAccess(); } catch (e) { console.error("push auth:", e.message); return 0; }
  let n = 0;
  for (const u of new Set(uids.filter(Boolean))) {
    const L = pushToks(u);
    for (const t of Object.keys(L)) {
      try {
        const r = await fetch(`https://fcm.googleapis.com/v1/projects/${k.project_id}/messages:send`, { method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" },
          body: JSON.stringify({ message: { token: t, notification: { title: String(title).slice(0, 80), body: String(body).replace(/<[^>]+>/g, "").slice(0, 240) },
            data: Object.fromEntries(Object.entries(data || {}).map(([a, v]) => [a, String(v || "")])),
            android: { priority: "high", notification: { channel_id: "crm", icon: "ic_stat_nanma", color: "#FF0000", sound: "default" } } } }) });
        if (r.ok) { n++; continue; }
        const j = await r.json().catch(() => ({})); const st = JSON.stringify(j);
        if (/UNREGISTERED|NOT_FOUND|registration-token-not-registered|Requested entity was not found/.test(st)) { const l = pushToks(u); delete l[t]; pushSaveToks(u, l); }
        else console.error("push send:", r.status, st.slice(0, 300));
      } catch (e) { console.error("push send:", e.message); }
    }
  }
  return n;
}
function pushNames() {
  const ps = people(), out = {};
  for (const [id, p] of Object.entries(ps)) if (p.name) out[id] = p.name;
  if (!out[cfg.ownerId] && cfg.ownerName) out[cfg.ownerId] = cfg.ownerName;
  return out;
}
function pushMentioned(text, names) {
  const t = String(text || "").replace(/<[^>]+>/g, " "); if (!t.includes("@")) return [];
  const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return Object.entries(names).filter(([, n]) => { const f = n.split(" ")[0]; return new RegExp("@(" + [n, f].map(esc).join("|") + ")\\b", "i").test(t); }).map(([id]) => id);
}
const PUSH_COLS = { triage: "Triage", int: "Internal Approval", client: "Client Approval", done: "Done", notnow: "Not now", writer: "Writer", designer: "Designer", editor: "Editor", production: "Production" };
function pushColName(board, id) { const b = board && getDoc("boards/" + board); const c = b && Array.isArray(b.cols) && b.cols.find(x => x.id === id); return (c && c.name) || PUSH_COLS[id] || id; }
function pushOnWrite(actor, p, old, d) {
  if (!d || !fs.existsSync(FCM_FILE)) return;
  try {
    const coll = p.split("/")[0], names = pushNames(), nm = id => names[id] || "Someone", out = [];
    const add = (to, body, data) => { for (const u of [].concat(to)) if (u && u !== actor) out.push([u, body, data]); };
    if (coll === "cards" || coll === "pcards") {
      const c = d, data = { card: c.id || p.split("/")[1], href: "#my-work" }, seen = new Set((old && old.hist || []).map(h => h.t + "|" + h.at));
      for (const h of (c.hist || [])) {
        if (seen.has(h.t + "|" + h.at) || (h.at && Date.now() - h.at > 10 * 60e3)) continue;
        const by = h.by || actor, subs = c.subs || [];
        if (h.t === "create") for (const s of subs) if (s.a && s.a !== by) add(s.a, `🗂 ${nm(by)} assigned you a ${s.pri === "high" ? "HIGH-PRIORITY " : ""}subtask on “${c.title}”`, data);
        if (h.t === "pri" && h.pri === "high") add(h.to, `🔥 ${nm(by)} marked your ${h.sname || "subtask"} on “${c.title}” as HIGH PRIORITY`, data);
        if (h.t === "reassign") add(h.to, `↩ ${nm(by)} sent “${c.title}” back to you`, data);
        if (h.t === "move") {
          if (h.to === "int") add(c.assigner, `✅ “${c.title}” is waiting for your approval`, data);
          else if (h.to === "done") add(c.assigner, `✅ ${nm(by)} moved your card “${c.title}” to Done`, data);
          else if (h.to !== "client") for (const s of subs) if (s.a && (s.stage || s.kind) === h.to) add(s.a, `▶ “${c.title}” has reached ${pushColName(c.board, h.to)} – your ${s.name || "subtask"} can start now`, data);
        }
        if (h.note) add(pushMentioned(h.note, names), `@ ${nm(by)} mentioned you on “${c.title}”: ${h.note.slice(0, 90)}`, data);
      }
      if (!old && c.brief) add(pushMentioned(c.brief, names), `@ ${nm(c.assigner || actor)} mentioned you in the brief of “${c.title}”`, data);
    } else if ((coll === "comments" || coll === "pcomments") && !old) {
      const x = d;
      if (x.rcard) { const c = getDoc("cards/" + x.rcard) || getDoc("pcards/" + x.rcard); if (c) { const sb = (c.subs || []).find(y => y.id === x.sub); add([sb && sb.a, c.assigner], x.vote === "ok" ? `👍 ${nm(x.by)} says “${c.title}” looks good` : `💡 ${nm(x.by)} left a review suggestion on “${c.title}”: ${(x.text || "").slice(0, 90)}`, { card: c.id || x.rcard }); } }
      else {
        const c = getDoc("cards/" + x.card) || getDoc("pcards/" + x.card), m = !c && getDoc("messages/" + x.card), tg = c || m, title = tg ? tg.title : "";
        const ment = pushMentioned(x.text, names); const txt = (x.text || (x.audio ? "🎤 voice note" : "")).slice(0, 90);
        add(ment, `@ ${nm(x.by)} mentioned you${title ? ` on “${title}”` : ""}: ${txt}`, c ? { card: c.id || x.card } : { href: "#hey" });
        if (tg) { const inv = [tg.by, tg.assigner, ...((tg.subs || []).map(s => s.a))].filter(u => u && !ment.includes(u)); add([...new Set(inv)], `💬 ${nm(x.by)} commented on “${title}”: ${txt}`, c ? { card: c.id || x.card } : { href: "#hey" }); }
      }
    } else if (coll === "chat" && !old) {
      if (d.dm && d.to) add(d.to, `💬 ${nm(d.by)}: ${(d.text || "").slice(0, 120)}`, { href: "#home", dm: d.by });
      else add(pushMentioned(d.text, names), `@ ${nm(d.by)} mentioned you in chat: ${(d.text || "").slice(0, 90)}`, { href: d.client ? "#chat-" + d.client : "#home" });
    } else if (coll === "messages" && !old) {
      add(pushMentioned(d.body, names), `@ ${nm(d.by)} mentioned you in “${d.title || "a message"}”`, { href: "#hey" });
    } else if (coll === "todos") {
      if (d.a && !d.done && (!old || old.a !== d.a)) add(d.a, `☑ ${nm(d.by || actor)} assigned you a to-do: ${d.title || ""}`, { href: d.client ? "#todos-" + d.client : "#hey" });
    }
    const seen = new Set();
    for (const [u, body, data] of out) { const k = u + "|" + body; if (seen.has(k)) continue; seen.add(k); pushSend([u], "Nanma CRM", body, data); }
  } catch (e) { console.error("push detect:", e.message); }
}

function page() {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  return html.replace("<script", '<link rel="manifest" href="/manifest.webmanifest"><meta name="theme-color" content="#000000"><link rel="apple-touch-icon" href="/app-icon.png"><link rel="icon" type="image/png" href="/app-icon.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Nanma CRM"><meta name="apple-mobile-web-app-status-bar-style" content="black"><script>window.__NANMA_SERVER=true;</script><script src="/shim.js"></script><script')
    .split(" (open it while signed in to claude.ai)").join("")
    .split("\\n(Sign in to claude.ai with your own account first.)").join("");
}

// ---------- eSSL / ZKTeco attendance machines (ADMS "cloud server" push) ----------
function esslDevices() { return getDoc("esslp/devices") || { list: {} }; }
function esslSaveDevices(d) { d.at = Date.now(); qSet.run("esslp/devices", "esslp", "devices", JSON.stringify(d), Date.now()); broadcast("esslp/devices", d); }
function esslSeen(sn, ip, n) {
  const d = esslDevices(); d.list = d.list || {}; const x = d.list[sn] || (d.list[sn] = { first: Date.now(), n: 0, ok: false });
  x.last = Date.now(); x.ip = ip || x.ip || ""; if (n) { x.n = (x.n || 0) + n; x.lastPunch = Date.now(); }
  // write at most once a minute unless punches arrived
  if (n || !x._w || Date.now() - x._w > 60000) { x._w = Date.now(); esslSaveDevices(d); }
}
function esslUsers(sn, users) { if (!Object.keys(users).length) return; const d = esslDevices(); const x = (d.list = d.list || {})[sn]; if (!x) return; x.users = Object.assign({}, x.users || {}, users); esslSaveDevices(d); }
function esslPunches(sn, lines) {
  const byDay = {}; let n = 0;
  for (const line of lines) {
    const f = line.split("\t"); if (f.length < 2) continue;
    const pin = String(f[0] || "").trim(); const m = String(f[1] || "").trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/);
    if (!pin || !m || pin.length > 30) continue;
    ((byDay[m[1]] = byDay[m[1]] || {})[sn + "|" + pin] = byDay[m[1]][sn + "|" + pin] || []).push(m[2].length === 5 ? m[2] + ":00" : m[2]);
  }
  for (const [day, add] of Object.entries(byDay)) {
    const path = "esslp/day_" + day; const doc = getDoc(path) || { p: {} }; doc.p = doc.p || {}; let changed = false;
    for (const [k, ts] of Object.entries(add)) { const cur = new Set(doc.p[k] || []); const before = cur.size; ts.forEach(t => cur.add(t)); if (cur.size !== before) { doc.p[k] = [...cur].sort(); changed = true; n += cur.size - before; } }
    if (changed) { doc.at = Date.now(); qSet.run(path, "esslp", "day_" + day, JSON.stringify(doc), Date.now()); broadcast(path, doc); }
  }
  return n;
}
async function esslHandle(req, res, url, P) {
  const sn = String(url.searchParams.get("SN") || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
  const ip = req.headers["x-real-ip"] || req.socket.remoteAddress;
  const txt = b => { res.writeHead(200, { "Content-Type": "text/plain" }); res.end(b); };
  if (!sn) return txt("OK");
  if (P === "/iclock/cdata" && req.method === "GET") {
    esslSeen(sn, ip, 0);
    return txt(["GET OPTION FROM: " + sn, "ATTLOGStamp=None", "OPERLOGStamp=9999", "ATTPHOTOStamp=None", "ErrorDelay=60", "Delay=30", "TransTimes=00:00;14:05", "TransInterval=1", "TransFlag=TransData AttLog\tOpLog\tEnrollUser", "Realtime=1", "Encrypt=None", ""].join("\n"));
  }
  if (P === "/iclock/cdata" && req.method === "POST") {
    const table = String(url.searchParams.get("table") || "").toUpperCase();
    const body = (await body_(req, 8e6)).toString("utf8"); const lines = body.split(/\r?\n/).filter(Boolean);
    if (table === "ATTLOG") { const n = esslPunches(sn, lines); esslSeen(sn, ip, n); return txt("OK: " + lines.length); }
    if (table === "OPERLOG" || table === "USERINFO") { const users = {}; for (const l of lines) { const m = l.match(/(?:^|[\t ])PIN=([^\t]+).*?\tName=([^\t]*)/); if (m && m[2].trim()) users[m[1].trim()] = m[2].trim().slice(0, 60); } esslUsers(sn, users); }
    esslSeen(sn, ip, 0); return txt("OK: " + lines.length);
  }
  esslSeen(sn, ip, 0); return txt("OK");
}
const body_ = (req, limit) => body(req, limit);

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x"); const P = url.pathname;
    if (P === "/healthz") return send(res, 200, { ok: true });
    if (P === "/manifest.webmanifest") { res.writeHead(200, { "Content-Type": "application/manifest+json", "Cache-Control": "max-age=3600" }); return res.end(JSON.stringify({ name: "Nanma CRM", short_name: "Nanma CRM", start_url: "/#home", scope: "/", display: "standalone", background_color: "#000000", theme_color: "#000000", icons: [{ src: "/app-icon.png", sizes: "512x512", type: "image/png", purpose: "any" }, { src: "/app-icon.png", sizes: "512x512", type: "image/png", purpose: "maskable" }] })); }
    if (P === "/app-icon.png") { try { const b = fs.readFileSync(path.join(ROOT, "desktop", "build", "icon.png")); res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "max-age=86400" }); return res.end(b); } catch (e) { return send(res, 404, { error: "no icon" }); } }
    if (P === "/android") { res.writeHead(302, { Location: "https://github.com/SniPerAshAn/nanma-crm/releases/download/android-latest/Nanma-CRM.apk" }); return res.end(); }
    if (P === "/install") { res.writeHead(302, { Location: "https://github.com/SniPerAshAn/nanma-crm/releases/latest/download/Nanma-CRM-Setup.exe" }); return res.end(); }
    if (P.startsWith("/iclock/")) return esslHandle(req, res, url, P);
    if (P === "/shim.js") return send(res, 200, fs.readFileSync(path.join(PUB, "shim.js")), "text/javascript");
    if (P === "/api/login" && req.method === "POST") {
      const ip = req.headers["x-real-ip"] || req.socket.remoteAddress; let f = failed.get(ip) || { n: 0, t: 0 };
      if (f.n >= 8 && Date.now() - f.t < 60e3) return send(res, 429, { error: "Too many tries – wait 1 minute and try again." });
      if (f.n >= 8) { failed.delete(ip); f = { n: 0, t: 0 }; }
      const b = JSON.parse((await body(req)).toString() || "{}"); const uid = findLogin(b.username, b.password);
      if (!uid) { failed.set(ip, { n: f.n + 1, t: Date.now() }); return send(res, 401, { error: "Wrong username or password." }); }
      failed.delete(ip); const tok = crypto.randomBytes(32).toString("hex"); const stay = !!b.stay;
      db.prepare("INSERT INTO sessions(token,uid,exp,stay) VALUES(?,?,?,?)").run(tok, uid, stay ? midnight() : Date.now() + IDLE, stay ? 1 : 0);
      res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": `nanma_sid=${tok}; Path=/; HttpOnly;${cfg.insecure ? "" : " Secure;"} SameSite=Lax${stay ? "; Expires=" + new Date(midnight()).toUTCString() : ""}` });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (P === "/api/join" && req.method === "POST") {
      const b = JSON.parse((await body(req)).toString() || "{}");
      const code = String(b.code || "").replace(/^.*#join-/, "").trim(), un = String(b.username || "").trim().toLowerCase(), pw = String(b.password || "");
      const inv = code && getDoc("invites/" + code);
      if (!inv) return send(res, 400, { error: "That invite code isn't valid. Ask HR for a new link." });
      if (claimed(code)) return send(res, 400, { error: "This invite has already been used. Ask HR for help." });
      if (!/^[a-z0-9._-]{3,30}$/.test(un)) return send(res, 400, { error: "Username: 3–30 letters, numbers, dots or dashes." });
      if (pw.length < 6) return send(res, 400, { error: "Password needs at least 6 characters." });
      if (usernameTaken(un)) return send(res, 400, { error: "That username is taken – pick another." });
      const uid = "u_" + crypto.randomBytes(16).toString("base64url"), salt = crypto.randomBytes(16).toString("hex"), now = Date.now();
      const j = { code, at: now }, t = { running: null, logs: {}, lock: { u: un, s: salt, h: pbkdf2(pw, salt), at: now, by: uid } };
      qSet.run("joins/" + uid, "joins", uid, JSON.stringify(j), now); broadcast("joins/" + uid, j);
      qSet.run("timelogs/" + uid, "timelogs", uid, JSON.stringify(t), now); broadcast("timelogs/" + uid, t);
      return send(res, 200, { ok: true });
    }
    if (P === "/api/logout") { const tok = cookies(req).nanma_sid; if (tok) db.prepare("DELETE FROM sessions WHERE token=?").run(tok); res.writeHead(200, { "Set-Cookie": "nanma_sid=; Path=/; Max-Age=0" }); return res.end("{}"); }
    const u = session(req);
    if (P === "/" || P === "/index.html") { if (!u) return send(res, 200, fs.readFileSync(path.join(PUB, "login.html")), "text/html; charset=utf-8"); return send(res, 200, page(), "text/html; charset=utf-8"); }
    if (P.startsWith("/files/")) { if (!u) return send(res, 401, "Sign in"); const id = P.slice(7).replace(/[^a-f0-9]/g, ""); const f = db.prepare("SELECT * FROM files WHERE id=?").get(id); if (!f) return send(res, 404, "Not found", "text/plain"); res.writeHead(200, { "Content-Type": f.type || "application/octet-stream", "Cache-Control": "private, max-age=86400" }); return fs.createReadStream(path.join(DATA, "files", id)).pipe(res); }
    if (!P.startsWith("/api/")) return send(res, 404, "Not found", "text/plain");
    if (!u) return send(res, 401, { error: "signed_out" });
    if (P === "/api/me") return send(res, 200, { id: u.id, name: u.name, isOwner: u.isOwner, canEdit: u.canEdit });
    if (P === "/api/push/status") { const k = fcmCfg(); const o = { configured: !!k }; if (u.level >= LV.owner) { o.project = k ? k.project_id : ""; o.devices = qColl.all("pushtok").reduce((n, r) => n + Object.keys((JSON.parse(r.data) || {}).list || {}).length, 0); } o.mine = Object.keys(pushToks(u.id)).length; return send(res, 200, o); }
    if (P === "/api/push/register" && req.method === "POST") { const j = JSON.parse((await body(req, 4096)).toString() || "{}"); const t = String(j.token || ""); if (t.length < 20 || t.length > 4096) return send(res, 400, { error: "bad token" });
      for (const r of qColl.all("pushtok")) { const d = JSON.parse(r.data) || {}; if (r.id !== u.id && d.list && d.list[t]) { delete d.list[t]; pushSaveToks(r.id, d.list); } }
      const l = pushToks(u.id); l[t] = { at: Date.now(), platform: String(j.platform || "android").slice(0, 20) }; const keys = Object.keys(l); if (keys.length > 5) for (const x of keys.sort((a, b) => l[a].at - l[b].at).slice(0, keys.length - 5)) delete l[x]; pushSaveToks(u.id, l); return send(res, 200, { ok: true }); }
    if (P === "/api/push/unregister" && req.method === "POST") { const j = JSON.parse((await body(req, 4096)).toString() || "{}"); const l = pushToks(u.id); delete l[String(j.token || "")]; pushSaveToks(u.id, l); return send(res, 200, { ok: true }); }
    if (P === "/api/push/test" && req.method === "POST") { if (!fcmCfg()) return send(res, 400, { error: "Push isn't set up yet." }); const n = await pushSend([u.id], "🔔 Nanma CRM", "Test notification – push is working on this phone.", { href: "#hey" }); return send(res, 200, { sent: n }); }
    if (P === "/api/push/key") {
      if (u.level < LV.owner) return send(res, 403, { error: "Only the owner can set this up." });
      if (req.method === "DELETE") { try { fs.unlinkSync(FCM_FILE); } catch (_) {} fcmTok = null; return send(res, 200, { ok: true }); }
      if (req.method === "POST") { let k; try { k = JSON.parse((await body(req, 20000)).toString()); } catch (_) { return send(res, 400, { error: "That isn't a valid JSON file." }); }
        if (!k || k.type !== "service_account" || !k.private_key || !k.client_email || !k.project_id) return send(res, 400, { error: "This isn't a Firebase service-account key. In Firebase: Project settings → Service accounts → Generate new private key." });
        fs.writeFileSync(FCM_FILE, JSON.stringify(k), { mode: 0o600 }); fcmTok = null;
        try { await fcmAccess(); } catch (e) { try { fs.unlinkSync(FCM_FILE); } catch (_) {} return send(res, 400, { error: "Google didn't accept this key: " + e.message }); }
        return send(res, 200, { ok: true, project: k.project_id }); }
    }
    if (P === "/api/profiles") { const ps = people(); const ids = (url.searchParams.get("ids") || "").split(",").filter(Boolean); const o = {}; for (const id of ids) { const n = (ps[id] || {}).name || (id === cfg.ownerId ? cfg.ownerName || "" : ""); if (n || ps[id]) o[id] = { id, name: n }; } return send(res, 200, o); }
    if (P === "/api/search") { const q = (url.searchParams.get("q") || "").toLowerCase(); const ps = people(); return send(res, 200, Object.entries(ps).filter(([, p]) => p.name && p.name.toLowerCase().includes(q)).slice(0, 20).map(([id, p]) => ({ id, name: p.name }))); }
    if (P === "/api/col") {
      const c = url.searchParams.get("c") || ""; if (!c || c.split("/").length % 2 !== 1) return send(res, 400, { error: "bad" });
      const rows = qColl.all(c).filter(r => canRead(u, r.path)).map(r => ({ id: r.id, d: JSON.parse(r.data), v: r.ver }));
      return send(res, 200, rows);
    }
    if (P === "/api/doc") {
      const p = url.searchParams.get("p"); if (!validPath(p)) return send(res, 400, { code: "invalid_argument" });
      if (req.method === "GET") { if (!canRead(u, p)) return send(res, 200, { exists: false }); const r = qGet.get(p); return send(res, 200, r ? { exists: true, d: JSON.parse(r.data), v: r.ver } : { exists: false }); }
      if (!canWrite(u, p)) return send(res, 403, { code: "invalid_argument" });
      if (req.method === "PUT") { const raw = (await body(req, 4e6)).toString(); const d = JSON.parse(raw); const prev = qGet.get(p); qSet.run(p, collOf(p), idOf(p), JSON.stringify(d), Date.now()); broadcast(p, d); setImmediate(() => pushOnWrite(u.id, p, prev ? JSON.parse(prev.data) : null, d)); return send(res, 200, { ok: true }); }
      if (req.method === "DELETE") { qDel.run(p); broadcast(p, null); return send(res, 200, { ok: true }); }
    }
    if (P === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no", Connection: "keep-alive" });
      res.write(": hi\n\n"); const c = { u, res }; clients.add(c); req.on("close", () => clients.delete(c)); return;
    }
    if (P === "/api/upload" && req.method === "POST") {
      const buf = await body(req, 30 * 1024 * 1024); const id = crypto.randomBytes(16).toString("hex");
      fs.writeFileSync(path.join(DATA, "files", id), buf);
      db.prepare("INSERT INTO files(id,name,type,size,by,at) VALUES(?,?,?,?,?,?)").run(id, decodeURIComponent(req.headers["x-name"] || "file"), req.headers["content-type"] || "", buf.length, u.id, Date.now());
      return send(res, 200, { url: "/files/" + id, contentType: req.headers["content-type"] || "" });
    }
    send(res, 404, { error: "not_found" });
  } catch (e) { console.error(e); try { send(res, 500, { error: "server_error" }); } catch (_) {} }
});

// ---------- command line: node server.js set-password <username> <password> [uid] ----------
if (process.argv[2] === "set-password") {
  const [, , , un, pw, uid] = process.argv;
  if (!un || !pw || String(pw).length < 6) { console.error("Usage: node server.js set-password <username> <password (6+ characters)> [user id]"); process.exit(1); } const salt = crypto.randomBytes(16).toString("hex");
  db.prepare("INSERT INTO localusers(username,uid,hash,salt) VALUES(?,?,?,?) ON CONFLICT(username) DO UPDATE SET uid=excluded.uid, hash=excluded.hash, salt=excluded.salt").run(String(un).toLowerCase(), uid || cfg.ownerId, pbkdf2(pw, salt), salt);
  console.log("Password set for " + un); process.exit(0);
} else {
  server.listen(cfg.port, "127.0.0.1", () => console.log("Nanma CRM on http://127.0.0.1:" + cfg.port));
}
