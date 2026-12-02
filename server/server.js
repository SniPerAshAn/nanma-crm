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
  ["dms", "view", "interact"], ["sprate", "view", "admin"], ["mtg", "view", "interact"], ["portal", "admin", "admin"], ["cmsg", "view", "interact"], ["creq", "view", "interact"], ["pmtg", "admin", "admin"], ["sprate/{self}", "view", "interact"], ["hrdata", "admin", "admin"], ["mine", "admin", "admin"], ["mine/{self}", "view", "admin"], ["pushtok", "owner", "owner"], ["private", "admin", "admin"], ["private/{self}", "view", "interact"]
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
const AI_FILE = path.join(DATA, "ai.json"); const AI_USE = path.join(DATA, "ai-usage.json");
function aiCfg() { try { return JSON.parse(fs.readFileSync(AI_FILE, "utf8")); } catch (_) { return null; } }
function aiUse() { try { return JSON.parse(fs.readFileSync(AI_USE, "utf8")); } catch (_) { return {}; } }
const istDay = () => new Date(Date.now() + 330 * 60e3).toISOString().slice(0, 10);
async function aiCall(key, model, system, prompt) {
  let r; try { r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model) + ":generateContent", { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0.8, maxOutputTokens: 2048 } }) }); } catch (e) { throw new Error("Couldn't reach Google's AI service from the server – try again in a minute."); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const m = (j.error && j.error.message) || ("HTTP " + r.status); const e = new Error(r.status === 429 ? "The free AI limit is used up for now – try again in a minute, or tomorrow if the daily limit is reached." : m); e.status = r.status; throw e; }
  const t = (((j.candidates || [])[0] || {}).content || {}).parts || []; const out = t.map(x => x.text || "").join("").trim();
  if (!out) throw new Error("The AI didn't return any text. Try rewording the request."); return out;
}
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
    } else if ((coll === "mtg" || coll === "pmtg") && !old) {
      const when = d.start ? new Date(d.start).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
      add(d.ppl || [], `📅 ${nm(d.by || actor)} invited you to “${d.title || "a meeting"}”${when ? " – " + when : ""}`, { href: "#meeting-" + p.split("/")[1] });
    } else if (coll === "todos") {
      if (d.a && !d.done && (!old || old.a !== d.a)) add(d.a, `☑ ${nm(d.by || actor)} assigned you a to-do: ${d.title || ""}`, { href: d.client ? "#todos-" + d.client : "#hey" });
    }
    const seen = new Set();
    for (const [u, body, data] of out) { const k = u + "|" + body; if (seen.has(k)) continue; seen.add(k); pushSend([u], "Nanma CRM", body, data); }
  } catch (e) { console.error("push detect:", e.message); }
}

// ---------- meeting reminders & internal-approval guard ----------
function istParts(ms) { const d = new Date(ms + 330 * 60e3); return { day: d.getUTCDay(), min: d.getUTCHours() * 60 + d.getUTCMinutes(), date: d.toISOString().slice(0, 10) }; }
function officeHoursBetween(a, b) { // Mon–Sat, 9:30–18:00 India time, minus holidays/off days from the CRM calendar
  const cal = getDoc("crm/calendar") || {}; let t = 0; const step = 5 * 60e3;
  for (let x = a; x < b; x += step) { const p = istParts(x); if (p.day === 0) continue; const dd = (cal.days || {})[p.date]; if (dd && (dd.type === "holiday" || dd.type === "off")) continue; if (p.min >= 570 && p.min < 1080) t += Math.min(step, b - x); }
  return t / 3600e3;
}
function memberMeta() { const out = {}; const ps = people(); for (const [u, p] of Object.entries(ps)) { const inv = getDoc("invites/" + p.code) || {}; out[u] = { role: p.role, desig: inv.desig || "", name: p.name }; } return out; }
async function guardTick() {
  try {
    if (!fs.existsSync(FCM_FILE)) return;
    const team = getDoc("crm/team") || {}; const h1 = Number((team.apprem || {}).h1) || 2, h2 = Number((team.apprem || {}).h2) || 4;
    const first = !getDoc("crm/apprem"); const st = getDoc("crm/apprem") || {}; let changed = first; const now = Date.now(); const meta = memberMeta();
    const hrCeo = Object.keys(meta).filter(u => meta[u].role === "hr" || /\bceo\b|chief executive/i.test(meta[u].desig)); if (!hrCeo.includes(cfg.ownerId)) hrCeo.push(cfg.ownerId);
    const live = [...qColl.all("mtg"), ...qColl.all("pmtg")].map(r => JSON.parse(r.data)).filter(m => m.live && !m.live.end);
    const inMtg = u => live.some(m => (m.ppl || []).includes(u));
    const seen = new Set();
    for (const r of [...qColl.all("cards"), ...qColl.all("pcards")]) {
      const c = JSON.parse(r.data); if (!c || c.col !== "int" || c.deleted) continue; const id = r.id; seen.add(id);
      const mv = (c.hist || []).filter(h => h.t === "move" && h.to === "int").sort((a, b) => b.at - a.at)[0]; if (!mv) continue;
      let x = st[id]; if (!x || x.since !== mv.at) { x = st[id] = { since: mv.at }; changed = true; }
      const hrs = officeHoursBetween(mv.at, now); const who = [c.assigner]; const bk = (team.backup || {})[c.assigner]; if (bk && inMtg(c.assigner)) who.push(bk);
      if (first) { if (hrs >= h1) x.r1 = now; if (hrs >= h2) x.r2 = now; }
      if (hrs >= h1 && !x.r1) { x.r1 = now; changed = true; await pushSend(who, "Nanma CRM", `⏰ “${c.title}” has waited ${h1} h for your internal approval`, { card: id, href: "#review" }); }
      if (hrs >= h2 && !x.r2) { x.r2 = now; changed = true; await pushSend(hrCeo.filter(u => u !== c.assigner), "Nanma CRM", `⚠ “${c.title}” has waited ${h2} h for internal approval by ${(meta[c.assigner] || {}).name || "the approver"}`, { card: id, href: "#review" }); }
    }
    for (const k of Object.keys(st)) if (!seen.has(k)) { delete st[k]; changed = true; }
    // meeting reminders 10 minutes before
    for (const r of [...qColl.all("mtg"), ...qColl.all("pmtg")]) {
      const m = JSON.parse(r.data); if (!m || !m.start) continue; const dur = (Number(m.dur) || 60) * 60e3; let t = m.start; const step = m.repeat === "daily" ? 864e5 : m.repeat === "weekly" ? 7 * 864e5 : 0;
      if (step && t + dur < now) t += Math.ceil((now - dur - t) / step) * step;
      const k = "m_" + r.id + "_" + t; if (t - now <= 10 * 60e3 && t - now > 0 && !st[k] && !first) { st[k] = { since: t, mtg: 1 }; changed = true; seen.add(k);
        await pushSend(m.ppl || [], "Nanma CRM", `📅 “${m.title || "Meeting"}” starts in ${Math.max(1, Math.round((t - now) / 60e3))} min`, { href: "#meeting-" + r.id }); }
      else if (st[k]) seen.add(k);
    }
    for (const k of Object.keys(st)) if (k.startsWith("m_") && st[k].since < now - 864e5) { delete st[k]; changed = true; }
    if (changed) qSet.run("crm/apprem", "crm", "apprem", JSON.stringify(st), Date.now());
  } catch (e) { console.error("guard:", e.message); }
}
setInterval(guardTick, 60e3);

// ---------- client portal (private link per client) ----------
const PORTAL_HTML = "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex\"><title>Client portal \u2013 Nanma Branding</title>\n<style>\n*{box-sizing:border-box}body{margin:0;background:#EFEFEF;font-family:system-ui,-apple-system,\"Segoe UI\",Roboto,sans-serif;color:#000}\nheader{background:#000;color:#fff;padding:14px 20px;display:flex;align-items:center;gap:14px;flex-wrap:wrap}\n.wm{font-weight:800;font-size:22px;letter-spacing:-.5px}.wm span{color:#FF0000}\nmain{max-width:1060px;margin:0 auto;padding:18px 16px 60px;display:grid;gap:16px}\n.panel{background:#fff;border:1px solid #DDD;border-radius:14px;padding:16px 18px;display:grid;gap:10px}\nh1{font-size:26px;margin:0}h2{font-size:18px;margin:0}.muted{color:#666}.small{font-size:14px}.xs{font-size:12px}\n.tabs{display:flex;gap:6px;flex-wrap:wrap}.tab{border:1px solid #CCC;background:#fff;border-radius:999px;padding:8px 14px;font-weight:700;cursor:pointer;font-size:14px}.tab.on{background:#000;color:#fff;border-color:#000}\n.badge{background:#FF0000;color:#fff;border-radius:999px;padding:1px 7px;font-size:12px;margin-left:4px}\n.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:14px}\n.card{border:1px solid #DDD;border-radius:12px;padding:12px;display:grid;gap:8px;background:#fff}\n.chip{display:inline-block;border-radius:999px;padding:2px 10px;font-size:12px;font-weight:700;background:#EEE}\n.chip.good{background:#E3F4E8;color:#11632F}.chip.warn{background:#FFF1D6;color:#8A5A00}.chip.info{background:#E7F1FB;color:#0B4F8A}\n.btn{border:0;border-radius:10px;padding:10px 16px;font-weight:700;cursor:pointer;font-size:14px;background:#000;color:#fff}.btn.green{background:#11823B}.btn.ghost{background:#fff;color:#000;border:1px solid #BBB}\ntextarea,input{width:100%;border:1px solid #BBB;border-radius:10px;padding:10px;font:inherit}\nimg.out{max-width:100%;max-height:420px;border-radius:10px;border:1px solid #DDD;object-fit:contain;background:#fafafa}\n.msgs{display:grid;gap:8px;max-height:460px;overflow:auto;padding:4px}.m{max-width:80%;padding:9px 12px;border-radius:12px;white-space:pre-wrap;font-size:15px}.m.me{justify-self:end;background:#000;color:#fff}.m.them{justify-self:start;background:#F1F1F1}\n.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.bar{height:8px;border-radius:6px;background:#EEE;overflow:hidden}.bar>div{height:100%;background:#11823B}\n.empty{padding:20px;text-align:center;color:#666}\n</style></head><body>\n<header><span class=\"wm\">nanma<span>.</span></span><span id=\"cname\" style=\"font-weight:700\"></span><span class=\"xs\" style=\"margin-left:auto;opacity:.75\">Client portal</span></header>\n<main id=\"app\"><div class=\"panel\"><p class=\"muted\">Loading\u2026</p></div></main>\n<script>\nconst TOK=location.pathname.split(\"/\")[2];let D=null,tab=\"approve\",busy=false;\nconst esc=s=>String(s==null?\"\":s).replace(/[&<>\"']/g,c=>({\"&\":\"&amp;\",\"<\":\"&lt;\",\">\":\"&gt;\",'\"':\"&quot;\",\"'\":\"&#39;\"}[c]));\nconst day=d=>d?new Date(d+\"T00:00:00\").toLocaleDateString(\"en-IN\",{day:\"numeric\",month:\"short\"}):\"\";\nconst when=t=>new Date(t).toLocaleString(\"en-IN\",{day:\"numeric\",month:\"short\",hour:\"2-digit\",minute:\"2-digit\"});\nasync function load(){try{const r=await fetch(\"/api/portal/\"+TOK+\"/data\");if(!r.ok){document.getElementById(\"app\").innerHTML='<div class=\"panel\"><h1>This link isn\\'t active</h1><p class=\"muted\">Please ask your Nanma Branding contact for a new link.</p></div>';return;}D=await r.json();render();}catch(e){}}\nfunction out(o){if(!o)return'<p class=\"xs muted\">The team will attach the work here.</p>';let h=\"\";if(o.file){h+=/^image\\//.test(o.file.type||\"\")?`<a href=\"${esc(o.file.url)}\" target=\"_blank\" rel=\"noopener\"><img class=\"out\" src=\"${esc(o.file.url)}\" alt=\"${esc(o.file.name)}\"></a>`:/^video\\//.test(o.file.type||\"\")?`<video src=\"${esc(o.file.url)}\" controls style=\"max-width:100%;border-radius:10px\"></video>`:`<a href=\"${esc(o.file.url)}\" target=\"_blank\" rel=\"noopener\">\ud83d\udcce ${esc(o.file.name)}</a>`;}if(o.link)h+=`<a href=\"${esc(o.link)}\" target=\"_blank\" rel=\"noopener\" style=\"word-break:break-all\">\ud83d\udd17 Open the work</a>`;if(o.text)h+=`<div style=\"white-space:pre-wrap;background:#F6F6F6;border-radius:10px;padding:10px;max-height:320px;overflow:auto\">${esc(o.text)}</div>`;return h;}\nfunction render(){document.getElementById(\"cname\").textContent=D.client.name;const A=D.approvals,W=D.cards.filter(c=>c.state===\"work\"),Dn=D.cards.filter(c=>c.state===\"done\"),Rq=D.requests;\n const T=[[\"approve\",\"Waiting for your approval\",A.length],[\"progress\",\"Progress\",0],[\"requests\",\"Requests\",0],[\"messages\",\"Messages\",D.unread||0]];\n let body=\"\";\n if(tab===\"approve\")body=A.length?`<div class=\"grid\">${A.map(c=>`<div class=\"card\"><strong>${esc(c.title)}</strong><span class=\"xs muted\">${esc(c.format||\"\")}${c.since?\" \u00b7 sent \"+when(c.since):\"\"}</span>${out(c.out)}${c.req?`<div class=\"chip warn\">You asked for changes: ${esc(c.req.note)}</div>`:\"\"}\n   <textarea rows=\"2\" id=\"n-${esc(c.id)}\" placeholder=\"Changes you'd like (needed if you request changes)\"></textarea><div class=\"row\"><button class=\"btn green\" data-ok=\"${esc(c.id)}\">\u2713 Approve</button><button class=\"btn ghost\" data-no=\"${esc(c.id)}\">Request changes</button></div></div>`).join(\"\")}</div>`:`<div class=\"empty\">Nothing waiting for your approval right now. \ud83c\udf89</div>`;\n if(tab===\"progress\"){const tot=W.length+Dn.length;body=`<div class=\"row\"><div class=\"panel\" style=\"flex:1;min-width:160px\"><span class=\"small muted\">In progress</span><strong style=\"font-size:28px\">${W.length}</strong></div><div class=\"panel\" style=\"flex:1;min-width:160px\"><span class=\"small muted\">Done this month</span><strong style=\"font-size:28px\">${D.doneMonth}</strong></div><div class=\"panel\" style=\"flex:1;min-width:160px\"><span class=\"small muted\">Waiting for you</span><strong style=\"font-size:28px\">${A.length}</strong></div></div>\n  <div class=\"panel\"><h2>Being worked on</h2>${W.length?W.map(c=>`<div class=\"row\" style=\"border-bottom:1px solid #EEE;padding:8px 0\"><div style=\"flex:1;min-width:200px\"><strong>${esc(c.title)}</strong><div class=\"xs muted\">${esc(c.format||\"\")}${c.due?\" \u00b7 planned \"+day(c.due):\"\"}</div></div><span class=\"chip info\">${esc(c.stage)}</span></div>`).join(\"\"):'<p class=\"muted small\">Nothing in progress.</p>'}</div>\n  <div class=\"panel\"><h2>Recently completed</h2>${Dn.length?Dn.slice(0,25).map(c=>`<div class=\"row\" style=\"border-bottom:1px solid #EEE;padding:8px 0\"><div style=\"flex:1\"><strong>${esc(c.title)}</strong><div class=\"xs muted\">${esc(c.format||\"\")}</div></div><span class=\"chip good\">Done${c.doneAt?\" \u00b7 \"+new Date(c.doneAt).toLocaleDateString(\"en-IN\",{day:\"numeric\",month:\"short\"}):\"\"}</span></div>`).join(\"\"):'<p class=\"muted small\">Nothing completed yet.</p>'}</div>`;}\n if(tab===\"requests\")body=`<div class=\"panel\"><h2>New request</h2><input id=\"rq-t\" maxlength=\"150\" placeholder=\"What do you need? e.g. Diwali offer poster\"><textarea id=\"rq-d\" rows=\"4\" maxlength=\"3000\" placeholder=\"Details \u2013 sizes, text, references, links\"></textarea><div class=\"row\"><label class=\"small\">Needed by <input type=\"date\" id=\"rq-due\" style=\"width:auto\"></label><button class=\"btn\" id=\"rq-send\">Send request</button></div></div>\n  <div class=\"panel\"><h2>Your requests</h2>${Rq.length?Rq.map(r=>`<div style=\"border-bottom:1px solid #EEE;padding:8px 0\"><div class=\"row\"><strong style=\"flex:1\">${esc(r.title)}</strong><span class=\"chip ${r.st===\"done\"?\"good\":r.st===\"card\"?\"info\":\"warn\"}\">${r.st===\"done\"?\"Done\":r.st===\"card\"?\"In progress\":\"Received\"}</span></div><div class=\"xs muted\">${when(r.at)}${r.due?\" \u00b7 needed by \"+day(r.due):\"\"}</div>${r.details?`<div class=\"small\" style=\"white-space:pre-wrap\">${esc(r.details)}</div>`:\"\"}</div>`).join(\"\"):'<p class=\"muted small\">No requests yet.</p>'}</div>`;\n if(tab===\"messages\")body=`<div class=\"panel\"><h2>Messages with the Nanma team</h2><div class=\"msgs\" id=\"msgs\">${D.messages.length?D.messages.map(m=>`<div class=\"m ${m.from===\"client\"?\"me\":\"them\"}\">${m.from!==\"client\"?`<div class=\"xs\" style=\"font-weight:700;margin-bottom:2px\">${esc(m.name||\"Nanma\")}</div>`:\"\"}${esc(m.text)}<div class=\"xs\" style=\"opacity:.6;margin-top:3px\">${when(m.at)}</div></div>`).join(\"\"):'<p class=\"muted small\">Send your first message below.</p>'}</div><div class=\"row\"><textarea id=\"msg-t\" rows=\"2\" maxlength=\"3000\" placeholder=\"Type a message\u2026\" style=\"flex:1\"></textarea><button class=\"btn\" id=\"msg-send\">Send</button></div></div>`;\n document.getElementById(\"app\").innerHTML=`<div><h1>Hello, ${esc(D.client.name)}</h1><p class=\"muted small\" style=\"margin:4px 0 0\">Approve work, follow progress, and send requests to your Nanma Branding team.</p></div><div class=\"tabs\">${T.map(([k,l,n])=>`<button class=\"tab${tab===k?\" on\":\"\"}\" data-tab=\"${k}\">${l}${n?`<span class=\"badge\">${n}</span>`:\"\"}</button>`).join(\"\")}</div>${body}`;\n const ms=document.getElementById(\"msgs\");if(ms)ms.scrollTop=ms.scrollHeight;}\nasync function post(p,b){if(busy)return null;busy=true;try{const r=await fetch(\"/api/portal/\"+TOK+\"/\"+p,{method:\"POST\",headers:{\"Content-Type\":\"application/json\"},body:JSON.stringify(b)});const j=await r.json().catch(()=>({}));if(!r.ok){alert(j.error||\"Something went wrong \u2013 please try again.\");return null;}return j;}finally{busy=false;}}\ndocument.addEventListener(\"click\",async e=>{const t=e.target.closest(\"button\");if(!t)return;\n if(t.dataset.tab){tab=t.dataset.tab;if(tab===\"messages\")D.unread=0;render();if(tab===\"messages\")post(\"seen\",{});return;}\n if(t.dataset.ok){if(!confirm(\"Approve this work?\"))return;if(await post(\"approve\",{card:t.dataset.ok,ok:true,note:(document.getElementById(\"n-\"+t.dataset.ok)||{}).value||\"\"}))load();return;}\n if(t.dataset.no){const n=((document.getElementById(\"n-\"+t.dataset.no)||{}).value||\"\").trim();if(!n){alert(\"Please write what you'd like changed.\");return;}if(await post(\"approve\",{card:t.dataset.no,ok:false,note:n}))load();return;}\n if(t.id===\"rq-send\"){const ti=document.getElementById(\"rq-t\").value.trim();if(!ti){alert(\"Please write what you need.\");return;}if(await post(\"request\",{title:ti,details:document.getElementById(\"rq-d\").value,due:document.getElementById(\"rq-due\").value}))load();return;}\n if(t.id===\"msg-send\"){const x=document.getElementById(\"msg-t\").value.trim();if(!x)return;if(await post(\"msg\",{text:x}))load();return;}});\nload();setInterval(()=>{const a=document.activeElement;if(!a||!/TEXTAREA|INPUT/.test(a.tagName))load();},30000);\n</script></body></html>\n";
const PORTAL_RATE = new Map();
function portalCardOut(c) {
  let best = null;
  for (const sb of c.subs || []) { if (!sb.a) continue; const L = getDoc("timelogs/" + sb.a) || {}; const e = (L.logs || {})[c.id + "__" + sb.id]; if (!e || !e.out) continue;
    for (const o of Object.values(e.out)) if (o && (!best || (o.at || 0) > (best.at || 0))) best = o; }
  return best;
}
function portalData(tok, pd) {
  const cid = pd.client; const cl = getDoc("clients/" + cid) || {}; const now = Date.now(); const ym = new Date(now + 330 * 60e3).toISOString().slice(0, 7);
  const files = new Set(); const fix = o => { if (!o) return null; const x = Object.assign({}, o); if (x.file && x.file.url) { const id = String(x.file.url).split("/files/")[1]; if (id) { files.add(id.replace(/[^a-f0-9]/g, "")); x.file = Object.assign({}, x.file, { url: "/portal/" + tok + "/file/" + id.replace(/[^a-f0-9]/g, "") }); } } return { file: x.file || null, link: x.link || "", text: x.text || "", at: x.at || 0 }; };
  const cards = [], approvals = []; let doneMonth = 0;
  for (const r of qColl.all("cards")) { const c = JSON.parse(r.data); if (!c || c.client !== cid || c.deleted || c.col === "notnow") continue; c.id = r.id;
    const b = c.board && getDoc("boards/" + c.board); if (b && b.restricted) continue;
    const due = (c.subs || []).map(x => x.day || "").filter(Boolean).sort().pop() || "";
    if (c.col === "client") { const mv = (c.hist || []).filter(h => h.t === "move" && h.to === "client").sort((a, b) => b.at - a.at)[0];
      const req = c.creq && (!mv || c.creq.at > mv.at) ? c.creq : null; approvals.push({ id: c.id, title: c.title, format: c.format || "", since: mv ? mv.at : 0, out: fix(portalCardOut(c)), req }); continue; }
    if (c.col === "done") { const d = c.doneAt || 0; if (d && new Date(d + 330 * 60e3).toISOString().slice(0, 7) === ym) doneMonth++; if (now - d < 62 * 864e5) cards.push({ id: c.id, title: c.title, format: c.format || "", state: "done", doneAt: d }); continue; }
    cards.push({ id: c.id, title: c.title, format: c.format || "", state: "work", due, stage: c.col === "triage" ? "Planned" : c.col === "int" ? "Internal review" : pushColName(c.board, c.col) });
  }
  cards.sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0) || String(a.due || "9").localeCompare(String(b.due || "9")));
  approvals.sort((a, b) => a.since - b.since);
  const names = pushNames();
  const messages = qColl.all("cmsg").map(r => Object.assign({ id: r.id }, JSON.parse(r.data))).filter(m => m.client === cid).sort((a, b) => a.at - b.at).slice(-200).map(m => ({ from: m.from === "client" ? "client" : "team", name: m.from === "client" ? "" : (names[m.by] || "Nanma team"), text: m.text, at: m.at }));
  const unread = messages.filter(m => m.from === "team" && m.at > (pd.seen || 0)).length;
  const requests = qColl.all("creq").map(r => JSON.parse(r.data)).filter(x => x.client === cid).sort((a, b) => b.at - a.at).slice(0, 50).map(x => ({ title: x.title, details: x.details || "", due: x.due || "", at: x.at, st: x.st || "new" }));
  return { data: { client: { name: cl.name || "Client" }, cards, approvals, doneMonth, messages, unread, requests }, files };
}
function portalNotify(cid, body, href, extra) { const cl = getDoc("clients/" + cid) || {}; pushSend([...new Set([...(cl.people || []), ...(extra || [])])], "Nanma CRM – " + (cl.name || "Client"), body, { href }); }
async function portalHandle(req, res, P) {
  const parts = P.split("/"); const api = parts[1] === "api"; const tok = String(api ? parts[3] : parts[2] || "").replace(/[^A-Za-z0-9_-]/g, "");
  const pd = tok && tok.length >= 20 && getDoc("portal/" + tok);
  if (!api && parts.length <= 3) { if (!pd || !pd.on) return send(res, 404, "<!DOCTYPE html><meta name=viewport content='width=device-width'><body style='font-family:system-ui;padding:40px;text-align:center'><h1>This link isn't active</h1><p>Please ask your Nanma Branding contact for a new link.</p>", "text/html; charset=utf-8"); return send(res, 200, PORTAL_HTML, "text/html; charset=utf-8"); }
  if (!pd || !pd.on) return send(res, 404, { error: "This link isn't active." });
  const k = tok, rl = PORTAL_RATE.get(k) || { t: Date.now(), n: 0 }; if (Date.now() - rl.t > 60e3) { rl.t = Date.now(); rl.n = 0; } rl.n++; PORTAL_RATE.set(k, rl); if (rl.n > 120) return send(res, 429, { error: "Too many requests – wait a minute." });
  if (!api && parts[3] === "file") { const id = String(parts[4] || "").replace(/[^a-f0-9]/g, ""); const { files } = portalData(tok, pd); if (!files.has(id)) return send(res, 404, "Not found", "text/plain"); const f = db.prepare("SELECT * FROM files WHERE id=?").get(id); if (!f) return send(res, 404, "Not found", "text/plain"); res.writeHead(200, { "Content-Type": f.type || "application/octet-stream", "Cache-Control": "private, max-age=3600" }); return fs.createReadStream(path.join(DATA, "files", id)).pipe(res); }
  const act = parts[4] || "";
  if (act === "data" && req.method === "GET") return send(res, 200, portalData(tok, pd).data);
  if (req.method !== "POST") return send(res, 404, { error: "not_found" });
  const b = JSON.parse((await body(req, 1e5)).toString() || "{}"); const cid = pd.client; const now = Date.now(); const cl = getDoc("clients/" + cid) || {};
  if (act === "seen") { pd.seen = now; qSet.run("portal/" + tok, "portal", tok, JSON.stringify(pd), now); return send(res, 200, { ok: true }); }
  if (act === "approve") {
    const p = "cards/" + String(b.card || "").replace(/[^A-Za-z0-9_-]/g, ""); const c = getDoc(p); if (!c || c.client !== cid || c.col !== "client") return send(res, 400, { error: "This item isn't waiting for approval any more." });
    const note = String(b.note || "").trim().slice(0, 2000); const old = JSON.parse(JSON.stringify(c)); c.hist = c.hist || [];
    if (b.ok) { c.col = "done"; c.doneAt = now; c.hist.unshift({ at: now, by: "portal", t: "move", cid: c.board, from: "client", to: "done", note: "Approved by the client in the portal" + (note ? ": " + note : "") }); delete c.creq; }
    else { if (!note) return send(res, 400, { error: "Please write what you'd like changed." }); c.creq = { note, at: now }; c.hist.unshift({ at: now, by: "portal", t: "cnote", note: "Client asked for changes: " + note }); }
    if (c.hist.length > 150) c.hist.length = 150;
    qSet.run(p, "cards", p.split("/")[1], JSON.stringify(c), now); broadcast(p, c, old);
    portalNotify(cid, b.ok ? `✅ ${cl.name || "The client"} approved “${c.title}”` : `✏ ${cl.name || "The client"} asked for changes on “${c.title}”: ${note.slice(0, 120)}`, "#client-" + cid, [c.assigner]);
    return send(res, 200, { ok: true });
  }
  if (act === "msg") { const text = String(b.text || "").trim().slice(0, 3000); if (!text) return send(res, 400, { error: "Empty message." }); const id = crypto.randomBytes(9).toString("base64url"); const d = { client: cid, from: "client", text, at: now };
    qSet.run("cmsg/" + id, "cmsg", id, JSON.stringify(d), now); broadcast("cmsg/" + id, d); portalNotify(cid, `💬 ${cl.name || "Client"}: ${text.slice(0, 120)}`, "#cportal-" + cid); return send(res, 200, { ok: true }); }
  if (act === "request") { const title = String(b.title || "").trim().slice(0, 150); if (!title) return send(res, 400, { error: "Please write what you need." }); const id = crypto.randomBytes(9).toString("base64url");
    const d = { client: cid, title, details: String(b.details || "").trim().slice(0, 3000), due: /^\d{4}-\d{2}-\d{2}$/.test(b.due || "") ? b.due : "", at: now, st: "new" };
    qSet.run("creq/" + id, "creq", id, JSON.stringify(d), now); broadcast("creq/" + id, d); portalNotify(cid, `📥 New request from ${cl.name || "the client"}: ${title}`, "#cportal-" + cid); return send(res, 200, { ok: true }); }
  return send(res, 404, { error: "not_found" });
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
  // write at most every 5 minutes unless punches arrived (each save redraws open pages)
  if (n || !x._w || Date.now() - x._w > 300000) { x._w = Date.now(); esslSaveDevices(d); }
}
function esslUserLines(lines) {
  const users = {};
  for (const l of lines) { const kv = {}; for (let part of l.split("\t")) { part = part.replace(/^\s*(user|USER)\s+/, ""); const i = part.indexOf("="); if (i > 0) kv[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim(); }
    if (kv.pin && kv.name && kv.pin.length < 30) users[kv.pin] = kv.name.slice(0, 60); }
  return users;
}
function esslUsers(sn, users) { if (!Object.keys(users).length) return; const d = esslDevices(); const x = (d.list = d.list || {})[sn]; if (!x) return; x.users = Object.assign({}, x.users || {}, users); esslSaveDevices(d); }
const ESSL_FROM = "2026-11-01"; // punches before this day are ignored
try { const r = db.prepare("DELETE FROM docs WHERE coll='esslp' AND id LIKE 'day_%' AND id < ?").run("day_" + ESSL_FROM); if (r.changes) console.log("eSSL: removed " + r.changes + " days of punches before " + ESSL_FROM); } catch (e) { console.error("eSSL cleanup:", e.message); }

// one-time: on 1 Dec 2026 the machine clock was on UTC (5h30 behind), so morning punches before 06:00 are moved forward
try { if (!getDoc("esslp/tzfix1")) { const doc = getDoc("esslp/day_2026-12-01"); let k = 0;
  if (doc && doc.p) { for (const key of Object.keys(doc.p)) doc.p[key] = [...new Set(doc.p[key].map(t => { if (t < "06:00") { k++; const x = new Date(Date.parse("2026-12-01T" + t + "Z") + 330 * 60e3).toISOString(); return x.slice(11, 19); } return t; }))].sort();
    if (k) qSet.run("esslp/day_2026-12-01", "esslp", "day_2026-12-01", JSON.stringify(doc), Date.now()); }
  qSet.run("esslp/tzfix1", "esslp", "tzfix1", JSON.stringify({ at: Date.now(), moved: k }), Date.now()); console.log("eSSL: moved " + k + " punches on 1 Dec from UTC to India time"); } } catch (e) { console.error("eSSL tzfix:", e.message); }

function esslResending(sn) { try { const x = (esslDevices().list || {})[sn]; return !!(x && x.resend); } catch (_) { return false; } }
function esslPunches(sn, lines) {
  const byDay = {}; let n = 0;
  for (const line of lines) {
    let pin, m;
    if (/(^|\t)pin=/i.test(line)) { const kv = {}; for (const part of line.split("\t")) { const i = part.indexOf("="); if (i > 0) kv[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim(); }
      pin = String(kv.pin || "").trim(); if (pin === "0") pin = ""; m = String(kv.time || kv.checktime || "").match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/); }
    else { const f = line.split("\t"); if (f.length < 2) continue; pin = String(f[0] || "").trim(); m = String(f[1] || "").trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/); }
    if (!pin || !m || pin.length > 30 || m[1] < ESSL_FROM) continue;
    { const pt = Date.parse(m[1] + "T" + (m[2].length === 5 ? m[2] + ":00" : m[2]) + "Z"), nowIst = Date.now() + 330 * 60e3, lag = (nowIst - pt) / 60e3;
      if (lag > 320 && lag < 345 && !esslResending(sn)) { const f = new Date(pt + 330 * 60e3).toISOString(); m = [null, f.slice(0, 10), f.slice(11, 19)]; } }
    ((byDay[m[1]] = byDay[m[1]] || {})[sn + "|" + pin] = byDay[m[1]][sn + "|" + pin] || []).push(m[2].length === 5 ? m[2] + ":00" : m[2]);
  }
  for (const [day, add] of Object.entries(byDay)) {
    const path = "esslp/day_" + day; const doc = getDoc(path) || { p: {} }; doc.p = doc.p || {}; let changed = false;
    for (const [k, ts] of Object.entries(add)) { const cur = new Set(doc.p[k] || []); const before = cur.size; ts.forEach(t => cur.add(t)); if (cur.size !== before) { doc.p[k] = [...cur].sort(); changed = true; n += cur.size - before; } }
    if (changed) { doc.at = Date.now(); qSet.run(path, "esslp", "day_" + day, JSON.stringify(doc), Date.now()); broadcast(path, doc); }
  }
  return n;
}
function esslLog(sn, entry) {
  const d = esslDevices(); const x = d.list && d.list[sn]; if (!x) return;
  const keepGet = entry.m !== "GET" || !(x.log || []).some(l => l.m === "GET" && l.p === entry.p && Date.now() - l.at < 300000);
  if (!keepGet) return;
  x.log = [Object.assign({ at: Date.now() }, entry)].concat(x.log || []).slice(0, 30);
  x._lw = Date.now(); esslSaveDevices(d);
}
const ESSL_SKIPLOG = {};
async function esslHandle(req, res, url, P0) {
  const sn = String(url.searchParams.get("SN") || url.searchParams.get("sn") || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
  const ip = req.headers["x-real-ip"] || req.socket.remoteAddress;
  const P = P0.replace(/\.aspx$/i, "").replace(/\/+$/, "");
  const txt = b => { res.sendDate = false; res.writeHead(200, { "Content-Type": "text/plain" }); res.end(b); };
  if (!sn) return txt("OK");
  const OPTS = ["GET OPTION FROM: " + sn, "ATTLOGStamp=None", "OPERLOGStamp=9999", "ATTPHOTOStamp=None", "ErrorDelay=60", "Delay=30", "TransTimes=00:00;14:05", "TransInterval=1", "TransFlag=TransData AttLog\tOpLog\tEnrollUser", "Realtime=1", "Encrypt=None", "ServerVer=2.4.1", "PushProtVer=2.4.1", "TimeZone=330", ""].join("\n");
  if (req.method === "GET" && P !== "/iclock/cdata") { esslSeen(sn, ip, 0); esslLog(sn, { m: "GET", p: P0, q: url.search.slice(0, 120) }); }
  if (P === "/iclock/registry") { esslSeen(sn, ip, 0); const raw = req.method === "POST" ? (await body_(req, 1e6)).toString("utf8") : ""; esslLog(sn, { m: req.method, p: P0, first: raw.slice(0, 120) }); return txt("RegistryCode=" + crypto.createHash("md5").update("nanma-" + sn).digest("hex").slice(0, 10)); }
  if (P === "/iclock/push") { esslSeen(sn, ip, 0); return txt(["ServerVersion=3.0.1", "ServerName=ADMS", "PushVersion=3.0.1", "ErrorDelay=60", "RequestDelay=30", "TransTimes=00:00;14:05", "TransInterval=1", "TransTables=User Transaction", "Realtime=1", "SessionID=" + crypto.randomBytes(8).toString("hex"), "TimeoutSec=10", "TimeZone=330", ""].join("\n")); }
  if (P === "/iclock/getrequest") {
    const d = esslDevices(), x = d.list && d.list[sn];
    if (x && x.ok && !x.bf) {
      const day = n => new Date(Date.now() + 5.5 * 3600e3 - n * 864e5).toISOString().slice(0, 10);
      x.bf = Date.now(); x.resend = true; esslSaveDevices(d); esslLog(sn, { m: "CMD", p: "asked the machine to resend punches (" + day(7) + " to " + day(0) + ") and its staff list" });
      // older firmware: CHECK + stamp 0 on the next handshake makes it re-upload; newer firmware: DATA QUERY
      return txt("C:" + (100 + (Date.now() % 800)) + ":CHECK\nC:" + (901 + (Date.now() % 90)) + ":DATA QUERY ATTLOG StartTime=" + day(7) + " 00:00:00\tEndTime=" + day(0) + " 23:59:59\nC:" + (991 + (Date.now() % 8)) + ":DATA QUERY USERINFO\n");
    }
    if (x && x.resend && x.bf && Date.now() - x.bf > 30 * 60e3) { x.resend = false; esslSaveDevices(d); }
    return txt("OK");
  }
  if (P === "/iclock/devicecmd") { const raw = req.method === "POST" ? (await body_(req, 1e6)).toString("utf8") : ""; esslSeen(sn, ip, 0); esslLog(sn, { m: "REPLY", p: P0, first: raw.slice(0, 120) }); return txt("OK"); }
  if (P === "/iclock/cdata" && req.method === "GET") {
    esslLog(sn, { m: "GET", p: P0, q: url.search.slice(0, 120) });
    esslSeen(sn, ip, 0);
    const dv = esslDevices().list || {}, xx = dv[sn];
    if (xx && xx.ok && xx.resend) return txt(OPTS.replace("ATTLOGStamp=None", "ATTLOGStamp=0").replace("OPERLOGStamp=9999", "OPERLOGStamp=0"));
    return txt(OPTS);
  }
  if (P === "/iclock/cdata" && req.method === "POST") {
    const table = String(url.searchParams.get("table") || url.searchParams.get("tablename") || "").toUpperCase();
    const body = (await body_(req, 8e6)).toString("utf8"); const lines = body.split(/\r?\n/).filter(Boolean);
    const oldOnly = lines.length && lines.every(l => { const mm = l.match(/(\d{4}-\d{2}-\d{2})[ T]\d{2}:\d{2}/); return mm && mm[1] < ESSL_FROM; });
    if (!oldOnly || !ESSL_SKIPLOG[sn] || Date.now() - ESSL_SKIPLOG[sn] > 120000) { if (oldOnly) ESSL_SKIPLOG[sn] = Date.now(); esslLog(sn, { m: "POST", p: P0, t: table, lines: lines.length, first: (oldOnly ? "skipped – older than " + ESSL_FROM + " · " : "") + (lines[0] || "").slice(0, 100) }); }
    if (table === "ATTLOG" || table === "RTLOG" || table === "TRANSACTION" || (!table && lines.some(l => /^\S+\t\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(l)))) {
      { const dv = esslDevices(); const xx = dv.list && dv.list[sn]; if (xx && xx.resend) { xx.resend = false; xx.resentAt = Date.now(); esslSaveDevices(dv); } } const n = esslPunches(sn, lines); esslSeen(sn, ip, n); return txt("OK: " + lines.length); }
    if (table === "OPERLOG" || table === "USERINFO" || table === "USER") esslUsers(sn, esslUserLines(lines));
    esslSeen(sn, ip, 0); return txt("OK: " + lines.length);
  }
  if (req.method === "POST") { const raw = (await body_(req, 8e6)).toString("utf8"); const lines = raw.split(/\r?\n/).filter(Boolean); esslLog(sn, { m: "POST", p: P0, t: String(url.searchParams.get("table") || ""), lines: lines.length, first: (lines[0] || "").slice(0, 120) });
    esslUsers(sn, esslUserLines(lines));
    if (lines.some(l => /^\S+\t\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(l) || /(^|\t)pin=/i.test(l))) { const n = esslPunches(sn, lines); esslSeen(sn, ip, n); return txt("OK: " + lines.length); } }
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
    if (P.startsWith("/portal/") || P.startsWith("/api/portal/")) return portalHandle(req, res, P);
    const u = session(req);
    if (P === "/" || P === "/index.html") { if (!u) return send(res, 200, fs.readFileSync(path.join(PUB, "login.html")), "text/html; charset=utf-8"); return send(res, 200, page(), "text/html; charset=utf-8"); }
    if (P.startsWith("/files/")) { if (!u) return send(res, 401, "Sign in"); const id = P.slice(7).replace(/[^a-f0-9]/g, ""); const f = db.prepare("SELECT * FROM files WHERE id=?").get(id); if (!f) return send(res, 404, "Not found", "text/plain"); res.writeHead(200, { "Content-Type": f.type || "application/octet-stream", "Cache-Control": "private, max-age=86400" }); return fs.createReadStream(path.join(DATA, "files", id)).pipe(res); }
    if (!P.startsWith("/api/")) return send(res, 404, "Not found", "text/plain");
    if (!u) return send(res, 401, { error: "signed_out" });
    if (P === "/api/me") return send(res, 200, { id: u.id, name: u.name, isOwner: u.isOwner, canEdit: u.canEdit });
    if (P === "/api/essl/device" && req.method === "POST") {
      if (u.level < LV.admin) return send(res, 403, { error: "Only HR/admins can manage the machine." });
      const j = JSON.parse((await body(req, 4096)).toString() || "{}"); const d = esslDevices(); d.list = d.list || {}; const x = d.list[j.sn];
      if (!x) return send(res, 404, { error: "Machine not found." });
      if (j.act === "ok") Object.assign(x, { ok: true, okBy: u.id, okAt: Date.now() });
      else if (j.act === "off") x.ok = false;
      else if (j.act === "del") delete d.list[j.sn];
      else if (j.act === "resync") { x.bf = 0; x.resend = false; x.log = [{ at: Date.now(), m: "CMD", p: "fetch requested – waiting for the machine to check in (every 30 s)" }].concat(x.log || []).slice(0, 30); }
      else return send(res, 400, { error: "Unknown action." });
      esslSaveDevices(d); return send(res, 200, { ok: true });
    }
    if (P === "/api/push/status") { const k = fcmCfg(); const o = { configured: !!k }; if (u.level >= LV.owner) { o.project = k ? k.project_id : ""; o.devices = qColl.all("pushtok").reduce((n, r) => n + Object.keys((JSON.parse(r.data) || {}).list || {}).length, 0); } o.mine = Object.keys(pushToks(u.id)).length; return send(res, 200, o); }
    if (P === "/api/push/register" && req.method === "POST") { const j = JSON.parse((await body(req, 4096)).toString() || "{}"); const t = String(j.token || ""); if (t.length < 20 || t.length > 4096) return send(res, 400, { error: "bad token" });
      for (const r of qColl.all("pushtok")) { const d = JSON.parse(r.data) || {}; if (r.id !== u.id && d.list && d.list[t]) { delete d.list[t]; pushSaveToks(r.id, d.list); } }
      const l = pushToks(u.id); l[t] = { at: Date.now(), platform: String(j.platform || "android").slice(0, 20) }; const keys = Object.keys(l); if (keys.length > 5) for (const x of keys.sort((a, b) => l[a].at - l[b].at).slice(0, keys.length - 5)) delete l[x]; pushSaveToks(u.id, l); return send(res, 200, { ok: true }); }
    if (P === "/api/push/unregister" && req.method === "POST") { const j = JSON.parse((await body(req, 4096)).toString() || "{}"); const l = pushToks(u.id); delete l[String(j.token || "")]; pushSaveToks(u.id, l); return send(res, 200, { ok: true }); }
    if (P === "/api/push/test" && req.method === "POST") { if (!fcmCfg()) return send(res, 400, { error: "Push isn't set up yet." }); const n = await pushSend([u.id], "🔔 Nanma CRM", "Test notification – push is working on this phone.", { href: "#hey" }); return send(res, 200, { sent: n }); }
    if (P === "/api/ai/status") { const c = aiCfg(), use = aiUse(), d = istDay(); return send(res, 200, { on: !!(c && c.key), model: c ? c.model : "", today: (use[d] || {}).n || 0, mine: ((use[d] || {}).u || {})[u.id] || 0, perUser: c ? (c.perUser || 40) : 40, perDay: c ? (c.perDay || 400) : 400 }); }
    if (P === "/api/ai/key") {
      if (u.level < LV.owner) return send(res, 403, { error: "Only the owner can set this up." });
      if (req.method === "DELETE") { try { fs.unlinkSync(AI_FILE); } catch (_) {} return send(res, 200, { ok: true }); }
      const b = JSON.parse((await body(req, 5000)).toString() || "{}"); const key = String(b.key || "").trim(); const model = String(b.model || "gemini-flash-latest").trim();
      if (!/^[A-Za-z0-9_-]{20,80}$/.test(key)) return send(res, 400, { error: "That doesn't look like a Gemini API key. It starts with AIza… – copy it from Google AI Studio." });
      try { await aiCall(key, model, "Reply with one word.", "Say OK"); } catch (e) { return send(res, 400, { error: "Google didn't accept this key: " + e.message }); }
      fs.writeFileSync(AI_FILE, JSON.stringify({ key, model, perUser: Number(b.perUser) || 40, perDay: Number(b.perDay) || 400, at: Date.now(), by: u.id }), { mode: 0o600 }); return send(res, 200, { ok: true });
    }
    if (P === "/api/ai/run" && req.method === "POST") {
      const c = aiCfg(); if (!c || !c.key) return send(res, 400, { error: "The AI helper isn't set up yet. The owner adds the free Gemini key in Team." });
      { const mm = memberMeta()[u.id] || {}; const ok = u.isOwner || mm.role === "hr" || mm.role === "head" || mm.role === "manager" || /\bceo\b|chief executive|\baccountant\b|\baccounts\b|finance/i.test(mm.desig || ""); if (!ok) return send(res, 403, { error: "The AI helper is only for managers, department heads, the accountant, the CEO and HR." }); }
      const use = aiUse(), d = istDay(); const day = use[d] || (use[d] = { n: 0, u: {} });
      if ((day.u[u.id] || 0) >= (c.perUser || 40)) return send(res, 429, { error: "You've used your " + (c.perUser || 40) + " AI requests for today. More tomorrow." });
      if (day.n >= (c.perDay || 400)) return send(res, 429, { error: "The team's free AI limit for today is used up. More tomorrow." });
      const b = JSON.parse((await body(req, 60000)).toString() || "{}"); const prompt = String(b.prompt || "").slice(0, 30000); if (!prompt.trim()) return send(res, 400, { error: "Nothing to send." });
      const system = "You are the writing assistant inside the Nanma CRM of Nanma Branding, a branding and digital marketing agency in Kerala, India. Write clear, ready-to-use text. No preamble, no explanations unless asked. Follow the requested language exactly (English, Malayalam script, or Manglish = Malayalam in English letters).";
      try { const out = await aiCall(c.key, c.model || "gemini-flash-latest", system, prompt); day.n++; day.u[u.id] = (day.u[u.id] || 0) + 1;
        for (const k of Object.keys(use)) if (k < new Date(Date.now() - 40 * 864e5).toISOString().slice(0, 10)) delete use[k];
        fs.writeFileSync(AI_USE, JSON.stringify(use)); return send(res, 200, { text: out, left: (c.perUser || 40) - day.u[u.id] }); }
      catch (e) { return send(res, e.status === 429 ? 429 : 502, { error: e.message }); }
    }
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
