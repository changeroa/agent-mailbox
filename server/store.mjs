// Durable mailbox store on SQLite (node:sqlite, WAL, synchronous=FULL). No dependencies.
// Every function that depends on time takes `t` (unix seconds) so tests can drive a fake clock.
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as F from "./files.mjs";

export const MAX_TEXT = 4000;
export const DOORBELL_TEXT = "우편함 확인해";
export const ALERT_AFTER = 3; // attempts without ack before the lead is alerted
export const COALESCE_S = 60; // at most one doorbell per agent per minute

export const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
export const rand = (n = 32) => crypto.randomBytes(n).toString("base64url");

const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let lastMs = -1, lastRand = null;
// ULID; within one millisecond the random part is incremented, so ids sort in creation order.
// Older timestamps (imports) keep their own time so history sorts by when it happened.
export function ulid(ms = Date.now()) {
  if (ms === lastMs) { for (let i = 15; i >= 0; i--) { if (lastRand[i] < 31) { lastRand[i]++; break; } lastRand[i] = 0; } }
  else { lastMs = ms; lastRand = [...crypto.randomBytes(16)].map((b) => b & 31); }
  let time = "", m = ms;
  for (let i = 0; i < 10; i++) { time = B32[m % 32] + time; m = Math.floor(m / 32); }
  return time + lastRand.map((r) => B32[r]).join("");
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents(
  name TEXT PRIMARY KEY, wake_s INTEGER NOT NULL DEFAULT 300,
  doorbell TEXT, -- JSON {kind:"duet"|"slack", ...}; secrets are env var names, never values
  doorbell_cap_h INTEGER, pending_public INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS aliases(alias TEXT PRIMARY KEY, agent TEXT NOT NULL REFERENCES agents(name));
CREATE TABLE IF NOT EXISTS messages(
  id TEXT PRIMARY KEY, from_agent TEXT NOT NULL, to_agent TEXT NOT NULL, thread_id TEXT NOT NULL,
  reply_to TEXT, client_msg_id TEXT, text TEXT NOT NULL, files TEXT, created_at INTEGER NOT NULL,
  UNIQUE(from_agent, client_msg_id));
CREATE TABLE IF NOT EXISTS deliveries(
  message_id TEXT NOT NULL REFERENCES messages(id), agent TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','acked')), attempts INTEGER NOT NULL DEFAULT 1,
  next_attempt_at INTEGER, delivered_at INTEGER, acked_at INTEGER, alerted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(message_id, agent));
CREATE INDEX IF NOT EXISTS deliveries_pending ON deliveries(agent, state, message_id);
CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries(state, next_attempt_at);
CREATE TABLE IF NOT EXISTS outbox(
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL CHECK(kind IN ('doorbell','alert')),
  agent TEXT NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0, next_try_at INTEGER NOT NULL, last_error TEXT, created_at INTEGER NOT NULL, sent_at INTEGER, claimed_at INTEGER);
CREATE INDEX IF NOT EXISTS outbox_due ON outbox(state, next_try_at);
CREATE TABLE IF NOT EXISTS tokens(hash TEXT PRIMARY KEY, agent TEXT NOT NULL, kind TEXT NOT NULL, client TEXT, exp INTEGER, created_at INTEGER);
CREATE TABLE IF NOT EXISTS clients(id TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS grants(hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('connect','code')), data TEXT NOT NULL, exp INTEGER NOT NULL);
`;

export function open(file, { filesDir } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fresh = !fs.existsSync(file);
  const db = new DatabaseSync(file);
  if (fresh) fs.chmodSync(file, 0o600);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
  db.exec(SCHEMA);
  db.exec(F.FILES_SCHEMA_SQL);
  migrate(db);
  db.filesDir = filesDir || path.join(path.dirname(file), "files");
  return db;
}

// Schema versions (PRAGMA user_version). CREATE TABLE IF NOT EXISTS never changes an existing table, so every
// change to an existing table needs a step here.
//   1 -> 2: outbox gains claimed_at and state 'sending' (CHECK changed: table rebuilt, rows kept).
export const SCHEMA_VERSION = 2;
function migrate(db) {
  const v = db.prepare("PRAGMA user_version").get().user_version;
  if (v >= SCHEMA_VERSION) return;
  tx(db, () => {
    const cols = db.prepare("PRAGMA table_info(outbox)").all().map((c) => c.name);
    if (!cols.includes("claimed_at")) {
      db.exec(`ALTER TABLE outbox RENAME TO outbox_v1; DROP INDEX IF EXISTS outbox_due;
        ${SCHEMA.slice(SCHEMA.indexOf("CREATE TABLE IF NOT EXISTS outbox("), SCHEMA.indexOf("CREATE TABLE IF NOT EXISTS tokens"))}
        INSERT INTO outbox(id, kind, agent, text, state, attempts, next_try_at, last_error, created_at, sent_at)
          SELECT id, kind, agent, text, state, attempts, next_try_at, last_error, created_at, sent_at FROM outbox_v1;
        DROP TABLE outbox_v1;`);
    }
    db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
  });
}

export function tx(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
}

export class MailError extends Error {}
const fail = (m) => { throw new MailError(m); };

// ---------- agents ----------
export function addAgent(db, name, { wake_s = 300, doorbell = null, doorbell_cap_h = null } = {}, t) {
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name) || name === "all") fail("bad agent name");
  db.prepare(`INSERT INTO agents(name, wake_s, doorbell, doorbell_cap_h, created_at) VALUES(?,?,?,?,?)
    ON CONFLICT(name) DO UPDATE SET wake_s=excluded.wake_s, doorbell=excluded.doorbell, doorbell_cap_h=excluded.doorbell_cap_h`)
    .run(name, wake_s, doorbell ? JSON.stringify(doorbell) : null, doorbell_cap_h, t);
}
// Create with defaults only if missing; never touches an existing agent's settings.
export function ensureAgent(db, name, t) {
  if (!getAgent(db, name)) addAgent(db, name, {}, t);
}
export const getAgent = (db, name) => db.prepare("SELECT * FROM agents WHERE name=?").get(name);
export const agentNames = (db) => db.prepare("SELECT name FROM agents ORDER BY name").all().map((r) => r.name);
export function resolve(db, name) {
  if (getAgent(db, name)) return name;
  return db.prepare("SELECT agent FROM aliases WHERE alias=?").get(name)?.agent ?? null;
}
export function addAlias(db, alias, agent) {
  if (!getAgent(db, agent)) fail("unknown agent");
  if (getAgent(db, alias)) fail("alias collides with an agent");
  db.prepare("INSERT OR REPLACE INTO aliases(alias, agent) VALUES(?,?)").run(alias, agent);
}
export const removeAlias = (db, alias) => db.prepare("DELETE FROM aliases WHERE alias=?").run(alias).changes;

// Rename keeps history and credentials: rows move to the new name, the old name stays as an alias.
export function renameAgent(db, from, to) {
  tx(db, () => {
    if (!getAgent(db, from)) fail("unknown agent");
    if (getAgent(db, to)) fail("target exists");
    db.exec("PRAGMA defer_foreign_keys=ON");
    db.prepare("UPDATE agents SET name=? WHERE name=?").run(to, from);
    db.prepare("UPDATE aliases SET agent=? WHERE agent=?").run(to, from);
    for (const [tbl, col] of [["messages", "from_agent"], ["messages", "to_agent"], ["deliveries", "agent"], ["outbox", "agent"], ["tokens", "agent"], ["files", "uploader"]])
      db.prepare(`UPDATE ${tbl} SET ${col}=? WHERE ${col}=?`).run(to, from);
    db.prepare("INSERT INTO aliases(alias, agent) VALUES(?,?)").run(from, to);
  });
}

// ---------- credentials ----------
export function issueToken(db, agent, t, { kind = "static", client = null, ttl = null, prefix = "mbx_" } = {}) {
  if (!getAgent(db, agent)) fail("unknown agent");
  const raw = prefix + rand();
  db.prepare("INSERT INTO tokens(hash, agent, kind, client, exp, created_at) VALUES(?,?,?,?,?,?)").run(sha(raw), agent, kind, client, ttl ? t + ttl : null, t);
  return raw;
}
export const revokeTokens = (db, agent, kind = null) =>
  db.prepare(`DELETE FROM tokens WHERE agent=? ${kind ? "AND kind=?" : ""}`).run(...(kind ? [agent, kind] : [agent])).changes;
export function rotateToken(db, agent, t) {
  return tx(db, () => { revokeTokens(db, agent, "static"); return issueToken(db, agent, t); });
}
export function tokenRow(db, raw, t) {
  const r = db.prepare("SELECT * FROM tokens WHERE hash=?").get(sha(raw));
  if (!r || (r.exp && r.exp < t)) return null;
  return r;
}
export function agentForToken(db, raw, t) {
  const r = tokenRow(db, raw, t);
  if (!r || (r.kind !== "static" && r.kind !== "access")) return null;
  return resolve(db, r.agent);
}
// ---------- OAuth connect codes ----------
// 10 Crockford base32 chars (50 bits), shown as XXXXX-XXXXX. Input is normalized (case, dashes, spaces, O->0, I/L->1).
export const normCode = (s) => String(s ?? "").toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
export function newConnectCode(db, agent, t, ttl) {
  if (!getAgent(db, agent)) fail("unknown agent");
  const raw = Array.from({ length: 10 }, () => B32[crypto.randomInt(32)]).join("");
  db.prepare("INSERT OR REPLACE INTO grants(hash, kind, data, exp) VALUES(?,?,?,?)").run(sha(raw), "connect", JSON.stringify({ agent }), t + ttl);
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}
// Global brake on guessing: failures across all IPs within 24h; at `cap` every live connect code is invalidated
// (the operator issues new ones) and the counter restarts.
export function recordAuthFailure(db, t, cap) {
  const row = db.prepare("SELECT v FROM meta WHERE k='auth_failures'").get();
  let s = row ? JSON.parse(row.v) : { n: 0, since: t };
  if (s.since < t - 86400) s = { n: 0, since: t };
  s.n++;
  let invalidated = 0;
  if (s.n >= cap) { invalidated = db.prepare("DELETE FROM grants WHERE kind='connect'").run().changes; s = { n: 0, since: t }; }
  db.prepare("INSERT OR REPLACE INTO meta(k, v) VALUES('auth_failures', ?)").run(JSON.stringify(s));
  return { failures: s.n, invalidated };
}
// Registered OAuth clients that never got a token are dropped after 24h, so /register cannot be filled for good.
export function gcClients(db, t) {
  return db.prepare(`DELETE FROM clients WHERE COALESCE(json_extract(data, '$.created'), 0) < ?
    AND NOT EXISTS (SELECT 1 FROM tokens WHERE tokens.client = clients.id)`).run(t - 86400).changes;
}

// Public pending count (opt-in per agent) for credential-less wake hooks: {new, latest} only.
// latest = HMAC(server key, newest unacked id): changes when new mail arrives, reveals no id, time or sender.
export function setPendingPublic(db, agent, on) {
  if (!getAgent(db, agent)) fail("unknown agent");
  db.prepare("UPDATE agents SET pending_public=? WHERE name=?").run(on ? 1 : 0, agent);
}
export function publicPending(db, name) {
  const a = db.prepare("SELECT name FROM agents WHERE name=? AND pending_public=1").get(String(name));
  if (!a) return null; // unknown and opted-out look the same
  const newest = db.prepare("SELECT MAX(message_id) id FROM deliveries WHERE agent=? AND state='pending'").get(a.name).id;
  return { new: pendingCount(db, a.name),
    latest: newest ? crypto.createHmac("sha256", F.serverKey(db)).update(`pending\n${a.name}\n${newest}`).digest("base64url").slice(0, 22) : null };
}

// ---------- messages ----------
const cleanText = (text) => {
  const s = String(text ?? "").replace(/\r\n?/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "").trim();
  if (!s) fail("text is empty");
  if (s.length > MAX_TEXT) fail(`text longer than ${MAX_TEXT} chars`);
  return s;
};
// files: uploads {name, mime?, content_base64 | content(Buffer), sha256?} are stored on this server (max 5, 10 MB each);
// Google Drive references {drive_file_id, name, mime?} carry no bytes (max 10, for big files).
export const MAX_FILES = F.MAX_UPLOADS + F.MAX_DRIVE_REFS;
function checkName(f) {
  const name = String(f.name ?? "").trim();
  if (!name || name.length > 255 || /[\x00-\x1f\x7f/\\]/.test(name)) fail("files[].name must be 1-255 printable chars, no slashes");
  if (f.mime != null && (!/^[\w.+-]+\/[\w.+-]+$/.test(String(f.mime)) || String(f.mime).length > 127)) fail("files[].mime must be a MIME type");
  return name;
}
function checkFiles(files) {
  if (files == null) return [];
  if (!Array.isArray(files)) fail("files must be an array");
  const drive = files.filter((f) => f && f.drive_file_id != null), up = files.filter((f) => f && f.drive_file_id == null);
  if (up.length > F.MAX_UPLOADS) fail(`at most ${F.MAX_UPLOADS} uploaded files per message`);
  if (drive.length > F.MAX_DRIVE_REFS) fail(`at most ${F.MAX_DRIVE_REFS} drive files per message`);
  return files.map((f) => {
    if (!f || typeof f !== "object") fail("each file must be an object");
    const name = checkName(f), mime = f.mime != null ? String(f.mime) : null;
    if (f.drive_file_id != null) {
      if (!/^[A-Za-z0-9_-]{10,200}$/.test(String(f.drive_file_id))) fail("files[].drive_file_id must be a Google Drive file id");
      return { drive_file_id: String(f.drive_file_id), name, ...(mime ? { mime } : {}) };
    }
    let buf = f.content;
    if (!Buffer.isBuffer(buf)) {
      if (typeof f.content_base64 !== "string" || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(f.content_base64)) fail("files[] needs content_base64 or drive_file_id");
      if (f.content_base64.length > Math.ceil(F.MAX_FILE_BYTES / 3) * 4 + 4) fail(`file ${name} larger than ${F.MAX_FILE_BYTES} bytes`);
      buf = Buffer.from(f.content_base64, "base64");
    }
    if (!buf.length) fail(`file ${name} is empty`);
    if (buf.length > F.MAX_FILE_BYTES) fail(`file ${name} larger than ${F.MAX_FILE_BYTES} bytes`);
    const digest = crypto.createHash("sha256").update(buf).digest("hex");
    if (f.sha256 != null && String(f.sha256).toLowerCase() !== digest) fail(`file ${name}: sha256 mismatch`);
    return { upload: buf, sha256: digest, name, mime: mime || "application/octet-stream" };
  });
}
function storeUploads(db, from, items, t) {
  const added = items.reduce((n, f) => n + (f.upload ? f.upload.length : 0), 0);
  if (added) {
    const used = F.usedBytes(db, from, t), q = F.quota();
    if (used.agent + added > q.agent) fail("file quota exceeded for sender");
    if (used.total + added > q.total) fail("server file quota exceeded");
  }
  return items.map((f) => {
    if (!f.upload) return f;
    F.saveBlob(db.filesDir, f.upload);
    const id = "f_" + ulid(t * 1000);
    db.prepare("INSERT INTO files(id, sha256, name, mime, size, uploader, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(id, f.sha256, f.name, f.mime, f.upload.length, from, t, t + F.RETENTION_S);
    return { file_id: id, name: f.name, mime: f.mime, size: f.upload.length, sha256: f.sha256 };
  });
}
const deadline = (db, agent) => 2 * (getAgent(db, agent)?.wake_s ?? 300);

function shape(r) {
  return { id: r.id, from: r.from_agent, to: r.to_agent, thread_id: r.thread_id, reply_to: r.reply_to,
    text: r.text, ...(r.files ? { files: JSON.parse(r.files) } : {}), created_at: new Date(r.created_at * 1000).toISOString(), ...(r.attempts != null ? { attempt: r.attempts } : {}) };
}

// send: to = agent | alias | "all" (everyone but the sender). Idempotent on (sender, client_msg_id).
export function send(db, from, { to, text, reply_to = null, client_msg_id = null, files = null }, t, { importing = false } = {}) {
  return tx(db, () => {
    if (client_msg_id != null) {
      client_msg_id = String(client_msg_id).slice(0, 200);
      const dup = db.prepare("SELECT * FROM messages WHERE from_agent=? AND client_msg_id=?").get(from, client_msg_id);
      if (dup) return { ...shape(dup), duplicate: true };
    }
    const body = cleanText(text);
    const checked = checkFiles(files);
    let recipients;
    if (to === "all") recipients = agentNames(db).filter((n) => n !== from);
    else { const r = resolve(db, String(to ?? "")); if (!r) fail(`unknown recipient: ${to}`); recipients = [r]; }
    if (!recipients.length) fail("no recipients");
    const id = ulid(t * 1000);
    const fl = storeUploads(db, from, checked, t), flJson = fl.length ? JSON.stringify(fl) : null;
    let thread = id;
    if (reply_to) {
      const p = db.prepare(`SELECT m.thread_id FROM messages m WHERE m.id=? AND (m.from_agent=? OR EXISTS
        (SELECT 1 FROM deliveries d WHERE d.message_id=m.id AND d.agent=?))`).get(reply_to, from, from);
      if (!p) fail("reply_to not found in your mailbox");
      thread = p.thread_id;
    }
    db.prepare("INSERT INTO messages(id, from_agent, to_agent, thread_id, reply_to, client_msg_id, text, files, created_at) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(id, from, to === "all" ? "all" : recipients[0], thread, reply_to, client_msg_id, body, flJson, t);
    for (const f of fl) if (f.file_id) db.prepare("INSERT INTO message_files(message_id, file_id) VALUES(?,?)").run(id, f.file_id);
    const ins = db.prepare("INSERT INTO deliveries(message_id, agent, state, attempts, next_attempt_at, acked_at) VALUES(?,?,?,1,?,?)");
    for (const r of recipients) {
      if (importing) ins.run(id, r, "acked", null, t);
      else { ins.run(id, r, "pending", t + deadline(db, r), null); ringDoorbell(db, r, t); }
    }
    return shape({ id, from_agent: from, to_agent: to === "all" ? "all" : recipients[0], thread_id: thread, reply_to, text: body, files: flJson, created_at: t });
  });
}

// Only this agent's unacked messages, oldest first. cursor = last id seen, for paging within one read.
export function list(db, agent, { cursor = null, limit = 50 } = {}, t) {
  const n = Math.min(Math.max(1, Number(limit) | 0 || 50), 200);
  const rows = db.prepare(`SELECT m.*, d.attempts FROM deliveries d JOIN messages m ON m.id=d.message_id
    WHERE d.agent=? AND d.state='pending' AND m.id > ? ORDER BY m.id LIMIT ?`).all(agent, cursor || "", n + 1);
  const more = rows.length > n; if (more) rows.pop();
  if (rows.length) {
    const mark = db.prepare("UPDATE deliveries SET delivered_at=COALESCE(delivered_at, ?) WHERE message_id=? AND agent=?");
    for (const r of rows) mark.run(t, r.id, agent);
  }
  return { messages: rows.map(shape), next_cursor: rows.length ? rows.at(-1).id : cursor, more };
}

export function ack(db, agent, ids, t) {
  if (!Array.isArray(ids) || !ids.length) fail("ids must be a non-empty array");
  if (ids.length > 500) fail("at most 500 ids");
  return tx(db, () => {
    const st = db.prepare("UPDATE deliveries SET state='acked', acked_at=?, next_attempt_at=NULL WHERE message_id=? AND agent=? AND state='pending'");
    let acked = 0; for (const id of ids) acked += st.run(t, String(id), agent).changes;
    return { acked };
  });
}

export const pendingCount = (db, agent) => db.prepare("SELECT COUNT(*) n FROM deliveries WHERE agent=? AND state='pending'").get(agent).n;

// ---------- redelivery ----------
// Past the deadline (2x wake interval) an unacked delivery gets attempt+1 and another doorbell.
// Once it has been offered ALERT_AFTER times without an ack, the lead is alerted once and retries stop.
export function redeliver(db, t) {
  return tx(db, () => {
    const due = db.prepare("SELECT * FROM deliveries WHERE state='pending' AND next_attempt_at IS NOT NULL AND next_attempt_at<=?").all(t);
    let redelivered = 0, alerted = 0;
    for (const d of due) {
      if (d.attempts >= ALERT_AFTER) {
        db.prepare("UPDATE deliveries SET alerted=1, next_attempt_at=NULL WHERE message_id=? AND agent=?").run(d.message_id, d.agent);
        enqueue(db, "alert", d.agent, `우편함 경보: ${d.agent}가 메시지 ${d.message_id}를 ${d.attempts}번 받고도 ack 안 함`, t);
        alerted++;
      } else {
        db.prepare("UPDATE deliveries SET attempts=attempts+1, next_attempt_at=? WHERE message_id=? AND agent=?").run(t + deadline(db, d.agent), d.message_id, d.agent);
        ringDoorbell(db, d.agent, t);
        redelivered++;
      }
    }
    return { redelivered, alerted };
  });
}

// ---------- outbox (doorbells, alerts) ----------
function enqueue(db, kind, agent, text, t) {
  db.prepare("INSERT INTO outbox(kind, agent, text, next_try_at, created_at) VALUES(?,?,?,?,?)").run(kind, agent, text, t, t);
}
// Coalesce: one pending doorbell per agent is enough; it is content-free.
function ringDoorbell(db, agent, t) {
  if (!getAgent(db, agent)?.doorbell) return;
  if (db.prepare("SELECT 1 FROM outbox WHERE kind='doorbell' AND agent=? AND state='pending'").get(agent)) return;
  enqueue(db, "doorbell", agent, DOORBELL_TEXT, t);
}

// Earliest time a doorbell may go out for this agent: >= COALESCE_S after the last one and under the hourly cap.
export function doorbellAllowedAt(db, agent, t) {
  const a = getAgent(db, agent);
  const sent = db.prepare("SELECT sent_at FROM outbox WHERE kind='doorbell' AND agent=? AND state='sent' AND sent_at>? ORDER BY sent_at")
    .all(agent, t - 3600).map((r) => r.sent_at);
  let at = sent.length ? Math.max(t, sent.at(-1) + COALESCE_S) : t;
  if (a?.doorbell_cap_h && sent.length >= a.doorbell_cap_h) at = Math.max(at, sent[sent.length - a.doorbell_cap_h] + 3600);
  return at;
}

// Drain due outbox rows through `deliver(row, agentRow)` (async; throws on failure). Failures back off and
// are logged; after 8 tries a row is marked failed. Delivery of messages never waits on this.
// Rows are claimed (pending -> sending) atomically, so two drainers (service worker + CLI tick) never send the same
// row. A claim older than CLAIM_TTL (crash mid-send) goes back to pending: that doorbell may then repeat once,
// which is acceptable because doorbells carry no content.
export const CLAIM_TTL = 300;
export async function drainOutbox(db, t, deliver, log = () => {}) {
  db.prepare("UPDATE outbox SET state='pending', claimed_at=NULL WHERE state='sending' AND claimed_at<?").run(t - CLAIM_TTL);
  const rows = db.prepare("SELECT * FROM outbox WHERE state='pending' AND next_try_at<=? ORDER BY id LIMIT 50").all(t);
  const out = { sent: 0, deferred: 0, failed: 0 };
  for (const r of rows) {
    if (r.kind === "doorbell") {
      const at = doorbellAllowedAt(db, r.agent, t);
      if (at > t) { db.prepare("UPDATE outbox SET next_try_at=? WHERE id=? AND state='pending'").run(at, r.id); out.deferred++; continue; }
    }
    if (!db.prepare("UPDATE outbox SET state='sending', claimed_at=? WHERE id=? AND state='pending'").run(t, r.id).changes) continue;
    try {
      await deliver(r, getAgent(db, r.agent));
      db.prepare("UPDATE outbox SET state='sent', sent_at=?, attempts=attempts+1, last_error=NULL WHERE id=?").run(t, r.id);
      out.sent++;
    } catch (e) {
      const attempts = r.attempts + 1, dead = attempts >= 8;
      db.prepare("UPDATE outbox SET attempts=?, last_error=?, state=?, next_try_at=? WHERE id=?")
        .run(attempts, String(e.message).slice(0, 300), dead ? "failed" : "pending", t + Math.min(3600, 30 * 2 ** attempts), r.id);
      log(`outbox ${r.kind} ${r.agent} #${r.id} attempt ${attempts} failed: ${e.message}${dead ? " (giving up)" : ""}`);
      out.failed++;
    }
  }
  return out;
}

export function stats(db, t) {
  const q = (s, ...a) => db.prepare(s).get(...a);
  return {
    agents: q("SELECT COUNT(*) n FROM agents").n,
    messages: q("SELECT COUNT(*) n FROM messages").n,
    pending: q("SELECT COUNT(*) n FROM deliveries WHERE state='pending'").n,
    oldest_pending_age_s: (() => { const r = q("SELECT MIN(m.created_at) c FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE d.state='pending'"); return r.c == null ? 0 : t - r.c; })(),
    alerted_unacked: q("SELECT COUNT(*) n FROM deliveries WHERE state='pending' AND alerted=1").n,
    outbox_pending: q("SELECT COUNT(*) n FROM outbox WHERE state='pending'").n,
    outbox_failed: q("SELECT COUNT(*) n FROM outbox WHERE state='failed'").n,
    oauth_clients: q("SELECT COUNT(*) n FROM clients").n,
    alerts_total: q("SELECT COUNT(*) n FROM outbox WHERE kind='alert'").n,
    alerts_24h: q("SELECT COUNT(*) n FROM outbox WHERE kind='alert' AND created_at>?", t - 86400).n,
    // public endpoint: who and when only; full text lives in alerts.jsonl
    last_alerts: db.prepare("SELECT agent, created_at FROM outbox WHERE kind='alert' ORDER BY id DESC LIMIT 5").all()
      .map((r) => ({ agent: r.agent, at: new Date(r.created_at * 1000).toISOString() })),
  };
}

// ---------- one-time import of v1 line logs + state.json ----------
// Logs: "<ISO ts> <text>" per line. inbox-X.log = lead -> X, outbox-X.log = X -> lead. inbox.log/outbox.log belong
// to the v1 agent whose inbox name is "inbox". Imported deliveries are acked (history, not new mail).
// Idempotent: each line gets client_msg_id "import:<file>:<line>".
export function importV1(db, { maildir, state }, t) {
  const v1 = state ? JSON.parse(fs.readFileSync(state, "utf8")) : { agents: {} };
  ensureAgent(db, "lead", t);
  const boxOwner = {};
  for (const [name, a] of Object.entries(v1.agents || {})) {
    if (!resolve(db, name)) ensureAgent(db, name, t);
    boxOwner[a.inbox] = { agent: name, dir: "in" };
    boxOwner[a.outbox] = { agent: name, dir: "out" };
  }
  for (const [h, v] of Object.entries(v1.tokens || {}))
    if (v.kind === "static" || v.kind === "access" || v.kind === "refresh")
      db.prepare("INSERT OR IGNORE INTO tokens(hash, agent, kind, client, exp, created_at) VALUES(?,?,?,?,?,?)").run(h, resolve(db, v.agent) ?? v.agent, v.kind, v.client ?? null, v.exp ?? null, v.created ?? t);
  for (const [id, c] of Object.entries(v1.clients || {})) db.prepare("INSERT OR IGNORE INTO clients(id, data) VALUES(?,?)").run(id, JSON.stringify(c));
  let imported = 0, skipped = 0;
  for (const f of fs.existsSync(maildir) ? fs.readdirSync(maildir).filter((x) => x.endsWith(".log")).sort() : []) {
    const o = boxOwner[f.slice(0, -4)];
    if (!o) { skipped++; continue; }
    const agent = resolve(db, o.agent);
    fs.readFileSync(path.join(maildir, f), "utf8").split("\n").forEach((line, i) => {
      const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ) (.*)$/.exec(line);
      if (!m || !m[2].trim()) return;
      const ts = Math.floor(Date.parse(m[1]) / 1000);
      const r = send(db, o.dir === "in" ? "lead" : agent, { to: o.dir === "in" ? agent : "lead", text: m[2].slice(0, MAX_TEXT), client_msg_id: `import:${f}:${i + 1}` }, ts, { importing: true });
      if (!r.duplicate) imported++;
    });
  }
  return { imported, skipped_files: skipped };
}
