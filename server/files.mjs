// Attachments: content-addressed blobs on disk (<dir>/<sha256>), metadata in SQLite.
// Limits: 10 MB per file, 5 uploaded files per message, per-sender and total quotas, 30-day retention.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_UPLOADS = 5;
export const MAX_DRIVE_REFS = 10;
export const RETENTION_S = 30 * 24 * 3600;
export const SIGNED_URL_TTL = 15 * 60;
export const INLINE_MAX = MAX_FILE_BYTES; // get_file inlines every upload: MCP-only agents may not be able to fetch URLs
export const quota = () => ({
  agent: Number(process.env.MBX_FILE_QUOTA_AGENT || 1024 ** 3),
  total: Number(process.env.MBX_FILE_QUOTA_TOTAL || 10 * 1024 ** 3),
});

export const FILES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS files(
  id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
  uploader TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS files_exp ON files(expires_at);
CREATE TABLE IF NOT EXISTS message_files(message_id TEXT NOT NULL, file_id TEXT NOT NULL, PRIMARY KEY(message_id, file_id));
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);`;

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
export const blobPath = (dir, sha) => path.join(dir, sha);

// Durable write: tmp file, fsync, rename. Same content -> same path, so a re-upload is a no-op.
export function saveBlob(dir, buf) {
  const sha = sha256(buf), dst = blobPath(dir, sha);
  if (fs.existsSync(dst)) return sha;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${dst}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try { fs.writeSync(fd, buf); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, dst);
  return sha;
}

// Uploaded file still alive and visible to this agent (sender or a recipient of a message carrying it)?
export function fileFor(db, id, agent, t) {
  return db.prepare(`SELECT f.* FROM files f WHERE f.id=? AND f.expires_at>? AND (f.uploader=? OR EXISTS(
    SELECT 1 FROM message_files mf JOIN deliveries d ON d.message_id=mf.message_id WHERE mf.file_id=f.id AND d.agent=?))`).get(String(id), t, agent, agent);
}
export const fileExists = (db, id) => !!db.prepare("SELECT 1 FROM files WHERE id=?").get(String(id));

export function usedBytes(db, agent, t) {
  return {
    agent: db.prepare("SELECT COALESCE(SUM(size),0) n FROM files WHERE uploader=? AND expires_at>?").get(agent, t).n,
    total: db.prepare("SELECT COALESCE(SUM(size),0) n FROM files WHERE expires_at>?").get(t).n,
  };
}

// Signed download URL path for agents that cannot set headers: /f/<id>?a=<agent>&e=<exp>&s=<hmac>
export function serverKey(db) {
  let r = db.prepare("SELECT v FROM meta WHERE k='url_key'").get();
  if (!r) { db.prepare("INSERT OR IGNORE INTO meta(k, v) VALUES('url_key', ?)").run(crypto.randomBytes(32).toString("hex")); r = db.prepare("SELECT v FROM meta WHERE k='url_key'").get(); }
  return r.v;
}
const mac = (db, id, agent, exp) => crypto.createHmac("sha256", serverKey(db)).update(`${id}\n${agent}\n${exp}`).digest("base64url");
export function signPath(db, id, agent, t) {
  const exp = t + SIGNED_URL_TTL;
  return { path: `/f/${id}?a=${encodeURIComponent(agent)}&e=${exp}&s=${mac(db, id, agent, exp)}`, expires_at: new Date(exp * 1000).toISOString() };
}
export function verifySigned(db, id, q, t) {
  const agent = q.get("a") || "", exp = Number(q.get("e") || 0), s = q.get("s") || "";
  if (!exp || exp < t) return null;
  const want = Buffer.from(mac(db, id, agent, exp)), got = Buffer.from(s);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  return agent;
}

// Retention: drop expired rows, then blobs no live row points at. Returns counts.
export function gc(db, dir, t) {
  const gone = db.prepare("SELECT id FROM files WHERE expires_at<=?").all(t).map((r) => r.id);
  for (const id of gone) db.prepare("DELETE FROM files WHERE id=?").run(id);
  let blobs = 0;
  if (fs.existsSync(dir)) {
    const live = new Set(db.prepare("SELECT DISTINCT sha256 FROM files").all().map((r) => r.sha256));
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      // skip fresh blobs: another process may have written one whose row is not committed yet
      if (/^[0-9a-f]{64}$/.test(f) && !live.has(f) && fs.statSync(p).mtimeMs / 1000 < t - 3600) { fs.rmSync(p, { force: true }); blobs++; }
    }
  }
  return { files_expired: gone.length, blobs_removed: blobs };
}
