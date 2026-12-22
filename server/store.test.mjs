// node --test  -- store semantics on a temp SQLite file, driven by a fake clock (no sleeps)
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import * as S from "./store.mjs";
import { DatabaseSync } from "node:sqlite";
import * as F from "./files.mjs";
import { makeDeliver } from "./doorbell.mjs";

let db, dir;
const T0 = 1_800_000_000;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mbx-store-"));
  db = S.open(path.join(dir, "m.db"));
  S.addAgent(db, "alice", { wake_s: 300 }, T0);
  S.addAgent(db, "bob", { wake_s: 300 }, T0);
  S.addAgent(db, "duet", { wake_s: 300, doorbell: { kind: "duet", url: "https://x", token_env: "X" }, doorbell_cap_h: 30 }, T0);
  S.addAgent(db, "dots", { wake_s: 300, doorbell: { kind: "slack", channel: "C1", token_env: "Y" }, doorbell_cap_h: 12 }, T0);
});
const ids = (r) => r.messages.map((m) => m.id);
const outbox = (agent, state) => db.prepare("SELECT * FROM outbox WHERE agent=? AND state=? ORDER BY id").all(agent, state);

test("list: only my unacked, oldest first; cursor pages without duplicates", () => {
  const sent = [];
  for (let i = 0; i < 7; i++) sent.push(S.send(db, "alice", { to: "bob", text: `m${i}` }, T0 + i).id);
  S.send(db, "bob", { to: "alice", text: "not for bob" }, T0);
  const seen = [];
  let cursor = null, more = true;
  while (more) { const r = S.list(db, "bob", { cursor, limit: 3 }, T0 + 10); seen.push(...ids(r)); cursor = r.next_cursor; more = r.more; }
  assert.deepEqual(seen, sent);
  assert.equal(new Set(seen).size, 7);
  assert.deepEqual(ids(S.list(db, "bob", {}, T0 + 10)), sent, "same ids again without ack");
});

test("ack hides; acking someone else's message does nothing", () => {
  const a = S.send(db, "alice", { to: "bob", text: "x" }, T0).id;
  const b = S.send(db, "alice", { to: "bob", text: "y" }, T0).id;
  assert.deepEqual(S.ack(db, "alice", [a], T0), { acked: 0 });
  assert.deepEqual(S.ack(db, "bob", [a, "nope"], T0), { acked: 1 });
  assert.deepEqual(ids(S.list(db, "bob", {}, T0)), [b]);
  assert.deepEqual(S.ack(db, "bob", [a], T0), { acked: 0 }, "second ack is a no-op");
});

test("isolation and 'all': each agent sees only its deliveries; sender excluded", () => {
  const m = S.send(db, "alice", { to: "all", text: "hi all" }, T0);
  assert.equal(m.to, "all");
  assert.equal(S.list(db, "alice", {}, T0).messages.length, 0);
  for (const a of ["bob", "duet", "dots"]) assert.deepEqual(ids(S.list(db, a, {}, T0)), [m.id]);
  S.ack(db, "bob", [m.id], T0);
  assert.equal(S.pendingCount(db, "duet"), 1, "one agent's ack does not ack others");
  assert.throws(() => S.send(db, "alice", { to: "mallory", text: "x" }, T0), /unknown recipient/);
});

test("send is idempotent on client_msg_id per sender", () => {
  const a = S.send(db, "alice", { to: "bob", text: "x", client_msg_id: "c1" }, T0);
  const b = S.send(db, "alice", { to: "bob", text: "x", client_msg_id: "c1" }, T0 + 5);
  assert.equal(b.id, a.id); assert.equal(b.duplicate, true);
  assert.equal(S.pendingCount(db, "bob"), 1);
  assert.notEqual(S.send(db, "bob", { to: "alice", text: "x", client_msg_id: "c1" }, T0).id, a.id, "other sender, same key is distinct");
});

test("reply_to threads, and only to a message in your own mailbox", () => {
  const root = S.send(db, "alice", { to: "bob", text: "q" }, T0);
  const r = S.send(db, "bob", { to: "alice", text: "a", reply_to: root.id }, T0 + 1);
  assert.equal(r.thread_id, root.id);
  assert.throws(() => S.send(db, "duet", { to: "alice", text: "z", reply_to: root.id }, T0), /reply_to not found/);
});

test("redelivery after 2x wake interval, alert after 3 attempts, once", () => {
  const m = S.send(db, "alice", { to: "bob", text: "x" }, T0).id;
  assert.deepEqual(S.redeliver(db, T0 + 599), { redelivered: 0, alerted: 0 });
  assert.deepEqual(S.redeliver(db, T0 + 600), { redelivered: 1, alerted: 0 });
  assert.equal(S.list(db, "bob", {}, T0 + 600).messages[0].attempt, 2);
  assert.deepEqual(S.redeliver(db, T0 + 1200), { redelivered: 1, alerted: 0 });
  assert.deepEqual(S.redeliver(db, T0 + 1800), { redelivered: 0, alerted: 1 });
  assert.deepEqual(S.redeliver(db, T0 + 99999), { redelivered: 0, alerted: 0 }, "alert is sent once");
  const al = db.prepare("SELECT * FROM outbox WHERE kind='alert'").all();
  assert.equal(al.length, 1); assert.match(al[0].text, new RegExp(m));
  assert.equal(S.stats(db, T0 + 1800).alerted_unacked, 1);
  assert.equal(S.list(db, "bob", {}, T0).messages.length, 1, "still listed until acked");
});

test("acked messages are never redelivered", () => {
  const m = S.send(db, "alice", { to: "bob", text: "x" }, T0).id;
  S.ack(db, "bob", [m], T0 + 10);
  assert.deepEqual(S.redeliver(db, T0 + 10_000), { redelivered: 0, alerted: 0 });
});

test("doorbells: only for configured agents, coalesced, <=1/min, hourly cap, content-free", async () => {
  S.send(db, "alice", { to: "bob", text: "no doorbell" }, T0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM outbox").get().n, 0);
  for (let i = 0; i < 5; i++) S.send(db, "alice", { to: "dots", text: `secret ${i}` }, T0);
  assert.equal(outbox("dots", "pending").length, 1, "coalesced into one pending doorbell");
  const calls = [];
  const deliver = async (row) => { calls.push(row.text); };
  await S.drainOutbox(db, T0, deliver);
  assert.deepEqual(calls, [S.DOORBELL_TEXT]);
  S.send(db, "alice", { to: "dots", text: "again" }, T0 + 10);
  assert.deepEqual(await S.drainOutbox(db, T0 + 10, deliver), { sent: 0, deferred: 1, failed: 0 });
  assert.equal(outbox("dots", "pending")[0].next_try_at, T0 + 60);
  await S.drainOutbox(db, T0 + 60, deliver);
  assert.equal(calls.length, 2);
  // hourly cap 12: ring every minute; the 13th within the hour waits for the window
  let t = T0 + 60;
  while (outbox("dots", "sent").length < 12) { t += 60; S.send(db, "alice", { to: "dots", text: "x" }, t); await S.drainOutbox(db, t, deliver); }
  t += 60; S.send(db, "alice", { to: "dots", text: "x" }, t);
  await S.drainOutbox(db, t, deliver);
  assert.equal(outbox("dots", "sent").length, 12);
  assert.equal(outbox("dots", "pending")[0].next_try_at, T0 + 3600, "deferred to when the oldest send leaves the hour");
  assert.ok(calls.every((c) => c === S.DOORBELL_TEXT), "never carries message content");
});

test("doorbell failures retry with backoff, never block delivery, give up after 8", async () => {
  const m = S.send(db, "alice", { to: "duet", text: "x" }, T0).id;
  const logs = [];
  const boom = async () => { throw new Error("HTTP 500"); };
  let t = T0;
  for (let i = 0; i < 8; i++) { await S.drainOutbox(db, t, boom, (l) => logs.push(l)); t = outbox("duet", "pending")[0]?.next_try_at ?? t; }
  assert.equal(outbox("duet", "failed").length, 1);
  assert.equal(logs.length, 8); assert.match(logs.at(-1), /giving up/);
  assert.deepEqual(ids(S.list(db, "duet", {}, t)), [m], "message still delivered");
});

test("public pending count: opt-in, {new, latest} only, latest opaque and changes only with new mail", () => {
  assert.equal(S.publicPending(db, "bob"), null, "off by default");
  assert.equal(S.publicPending(db, "nobody"), null);
  S.setPendingPublic(db, "bob", true);
  assert.deepEqual(S.publicPending(db, "bob"), { new: 0, latest: null });
  const m1 = S.send(db, "alice", { to: "bob", text: "x" }, T0).id;
  const p1 = S.publicPending(db, "bob");
  assert.deepEqual(Object.keys(p1).sort(), ["latest", "new"]);
  assert.equal(p1.new, 1);
  assert.match(p1.latest, /^[A-Za-z0-9_-]{22}$/);
  assert.ok(!p1.latest.includes(m1.slice(0, 10)), "no ULID timestamp leaks");
  assert.deepEqual(S.publicPending(db, "bob"), p1, "stable while nothing changes");
  const m2 = S.send(db, "alice", { to: "bob", text: "y" }, T0 + 1).id;
  const p2 = S.publicPending(db, "bob");
  assert.notEqual(p2.latest, p1.latest);
  S.ack(db, "bob", [m1], T0 + 2);
  assert.deepEqual(S.publicPending(db, "bob"), { new: 1, latest: p2.latest }, "acking older mail keeps latest");
  S.ack(db, "bob", [m2], T0 + 2);
  assert.deepEqual(S.publicPending(db, "bob"), { new: 0, latest: null });
  S.setPendingPublic(db, "bob", false);
  assert.equal(S.publicPending(db, "bob"), null);
});

test("tokens: sha256 stored, rotate/revoke, alias keeps old credential working after rename", () => {
  const tok = S.issueToken(db, "bob", T0);
  assert.ok(db.prepare("SELECT 1 FROM tokens WHERE hash=?").get(S.sha(tok)));
  assert.ok(!db.prepare("SELECT 1 FROM tokens WHERE hash=?").get(tok));
  S.send(db, "alice", { to: "bob", text: "before rename" }, T0);
  S.renameAgent(db, "bob", "vooy");
  assert.equal(S.agentForToken(db, tok, T0), "vooy");
  assert.equal(S.list(db, "vooy", {}, T0).messages.length, 1);
  assert.equal(S.send(db, "alice", { to: "bob", text: "via alias" }, T0).to, "vooy");
  const tok2 = S.rotateToken(db, "vooy", T0);
  assert.equal(S.agentForToken(db, tok, T0), null);
  assert.equal(S.agentForToken(db, tok2, T0), "vooy");
  S.revokeTokens(db, "vooy");
  assert.equal(S.agentForToken(db, tok2, T0), null);
});

test("import v1 logs: idempotent, acked history, booing renamed with alias", () => {
  const mail = path.join(dir, "mail"); fs.mkdirSync(mail);
  fs.writeFileSync(path.join(mail, "inbox-booing.log"), "2026-11-19T01:00:00Z hello booing\ngarbage\n2026-11-19T02:00:00Z second\n");
  fs.writeFileSync(path.join(mail, "outbox-booing.log"), "2026-11-19T03:00:00Z ack hello\n");
  fs.writeFileSync(path.join(mail, "inbox.log"), "2026-11-01T00:00:00Z for instinct\n");
  const state = path.join(dir, "state.json");
  fs.writeFileSync(state, JSON.stringify({ agents: { booing: { inbox: "inbox-booing", outbox: "outbox-booing" }, instinct: { inbox: "inbox", outbox: "outbox" } },
    tokens: { [S.sha("mbx_old")]: { agent: "booing", kind: "static", created: 1 } } }));
  assert.deepEqual(S.importV1(db, { maildir: mail, state }, T0), { imported: 4, skipped_files: 0 });
  assert.deepEqual(S.importV1(db, { maildir: mail, state }, T0), { imported: 0, skipped_files: 0 }, "re-run imports nothing");
  S.renameAgent(db, "booing", "vooy");
  const h = db.prepare("SELECT m.from_agent f, m.to_agent t, m.text, m.created_at c, d.state FROM messages m JOIN deliveries d ON d.message_id=m.id ORDER BY m.id").all();
  assert.deepEqual(h.map((r) => [r.f, r.t, r.text, r.state]), [
    ["lead", "instinct", "for instinct", "acked"], ["lead", "vooy", "hello booing", "acked"], ["lead", "vooy", "second", "acked"], ["vooy", "lead", "ack hello", "acked"]]);
  assert.equal(h[1].c, Date.parse("2026-11-19T01:00:00Z") / 1000);
  assert.equal(S.agentForToken(db, "mbx_old", T0), "vooy");
  assert.equal(S.pendingCount(db, "vooy"), 0, "history is not new mail");
});

// ---------- attachments ----------
const b64 = (s) => Buffer.from(s).toString("base64");
test("files: stored content-addressed, recipient-only, sha256 checked", () => {
  const m = S.send(db, "alice", { to: "bob", text: "see file", files: [{ name: "a.txt", mime: "text/plain", content_base64: b64("hello") },
    { drive_file_id: "1AbCdEfGhIjKlMnOp", name: "big.mov" }] }, T0);
  const [f, d] = m.files;
  assert.deepEqual({ ...f, file_id: undefined }, { file_id: undefined, name: "a.txt", mime: "text/plain", size: 5, sha256: crypto.createHash("sha256").update("hello").digest("hex") });
  assert.deepEqual(d, { drive_file_id: "1AbCdEfGhIjKlMnOp", name: "big.mov" });
  assert.equal(fs.readFileSync(F.blobPath(db.filesDir, f.sha256), "utf8"), "hello");
  assert.ok(F.fileFor(db, f.file_id, "bob", T0));
  assert.ok(F.fileFor(db, f.file_id, "alice", T0));
  assert.equal(F.fileFor(db, f.file_id, "duet", T0), undefined);
  assert.deepEqual(S.list(db, "bob", {}, T0).messages[0].files, m.files);
  assert.throws(() => S.send(db, "alice", { to: "bob", text: "x", files: [{ name: "a", content_base64: b64("x"), sha256: "0".repeat(64) }] }, T0), /sha256 mismatch/);
});

test("files: size and count limits, quota, no partial message on failure", () => {
  const big = Buffer.alloc(F.MAX_FILE_BYTES + 1);
  assert.throws(() => S.send(db, "alice", { to: "bob", text: "x", files: [{ name: "big", content: big }] }, T0), /larger than/);
  const six = Array.from({ length: 6 }, (_, i) => ({ name: `f${i}`, content_base64: b64(`x${i}`) }));
  assert.throws(() => S.send(db, "alice", { to: "bob", text: "x", files: six }, T0), /at most 5 uploaded/);
  const drive = Array.from({ length: 11 }, () => ({ drive_file_id: "1AbCdEfGhIjKlMnOp", name: "d" }));
  assert.throws(() => S.send(db, "alice", { to: "bob", text: "x", files: drive }, T0), /at most 10 drive/);
  assert.throws(() => S.send(db, "alice", { to: "bob", text: "x", files: [{ name: "../evil", content_base64: b64("x") }] }, T0), /no slashes/);
  process.env.MBX_FILE_QUOTA_AGENT = "10";
  try {
    S.send(db, "alice", { to: "bob", text: "x", files: [{ name: "a", content_base64: b64("123456") }] }, T0);
    assert.throws(() => S.send(db, "alice", { to: "bob", text: "y", files: [{ name: "b", content_base64: b64("123456") }] }, T0), /quota/);
  } finally { delete process.env.MBX_FILE_QUOTA_AGENT; }
  assert.equal(db.prepare("SELECT COUNT(*) n FROM messages").get().n, 1, "failed sends leave no message");
});

test("files: 30-day expiry, then GC removes row and blob", () => {
  const f = S.send(db, "alice", { to: "bob", text: "x", files: [{ name: "a", content_base64: b64("bye") }] }, T0).files[0];
  const exp = T0 + F.RETENTION_S;
  assert.ok(F.fileFor(db, f.file_id, "bob", exp - 1));
  assert.equal(F.fileFor(db, f.file_id, "bob", exp), undefined);
  assert.deepEqual(F.gc(db, db.filesDir, exp), { files_expired: 1, blobs_removed: 1 });
  assert.equal(fs.existsSync(F.blobPath(db.filesDir, f.sha256)), false);
});

test("signed URL: valid for 15 minutes, bound to file and agent", () => {
  const f = S.send(db, "alice", { to: "bob", text: "x", files: [{ name: "a", content_base64: b64("z") }] }, T0).files[0];
  const q = (p) => new URL("http://x" + p).searchParams;
  const s = F.signPath(db, f.file_id, "bob", T0);
  assert.equal(F.verifySigned(db, f.file_id, q(s.path), T0 + F.SIGNED_URL_TTL), "bob");
  assert.equal(F.verifySigned(db, f.file_id, q(s.path), T0 + F.SIGNED_URL_TTL + 1), null);
  assert.equal(F.verifySigned(db, "f_OTHER", q(s.path), T0), null);
  assert.equal(F.verifySigned(db, f.file_id, q(s.path.replace("a=bob", "a=duet")), T0), null);
});

test("alert sink: always appended to alerts.jsonl; failing ALERT_COMMAND is logged and never blocks", async () => {
  const alertsFile = path.join(dir, "alerts.jsonl"), seen = path.join(dir, "seen.json");
  const m = S.send(db, "alice", { to: "bob", text: "x" }, T0).id;
  for (const t of [600, 1200, 1800]) S.redeliver(db, T0 + t);
  const logs = [];
  const failing = makeDeliver({ env: { ALERT_COMMAND: "cat > /dev/null; echo boom >&2; exit 3" }, alertsFile, log: (l) => logs.push(l) });
  assert.deepEqual(await S.drainOutbox(db, T0 + 1800, failing), { sent: 1, deferred: 0, failed: 0 });
  const lines = fs.readFileSync(alertsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].agent, "bob"); assert.match(lines[0].text, new RegExp(m));
  assert.match(logs[0], /ALERT_COMMAND failed .*exit 3: boom/);
  assert.equal(S.list(db, "bob", {}, T0 + 1800).messages[0].id, m, "message still delivered");
  // a working command receives the same JSON on stdin
  const m2 = S.send(db, "alice", { to: "bob", text: "y" }, T0 + 2000).id;
  for (const t of [2600, 3200, 3800]) S.redeliver(db, T0 + t);
  const ok = makeDeliver({ env: { ALERT_COMMAND: `cat > ${seen}` }, alertsFile });
  await S.drainOutbox(db, T0 + 3800, ok);
  assert.match(JSON.parse(fs.readFileSync(seen, "utf8")).text, new RegExp(m2));
  assert.equal(fs.readFileSync(alertsFile, "utf8").trim().split("\n").length, 2);
  const st = S.stats(db, T0 + 3800);
  assert.equal(st.alerts_total, 2);
  assert.deepEqual(st.last_alerts.map((a) => a.agent), ["bob", "bob"]);
  assert.ok(!JSON.stringify(st).includes(m), "health exposes no message ids");
});

test("connect codes: 10 base32 chars, typo-tolerant input; failure cap voids live codes", () => {
  const code = S.newConnectCode(db, "bob", T0, 86400);
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
  assert.equal(S.normCode(code.toLowerCase().replace("-", " ")), code.replace("-", ""));
  assert.equal(S.normCode("o1-iL"), "0111");
  const live = () => db.prepare("SELECT COUNT(*) n FROM grants WHERE kind='connect'").get().n;
  S.newConnectCode(db, "alice", T0, 86400);
  for (let i = 1; i < 5; i++) assert.deepEqual(S.recordAuthFailure(db, T0 + i, 5), { failures: i, invalidated: 0 });
  assert.equal(live(), 2);
  assert.deepEqual(S.recordAuthFailure(db, T0 + 5, 5), { failures: 0, invalidated: 2 });
  assert.equal(live(), 0);
  S.recordAuthFailure(db, T0 + 10, 5);
  assert.deepEqual(S.recordAuthFailure(db, T0 + 10 + 86401, 5), { failures: 1, invalidated: 0 }, "count restarts after 24h");
});

test("OAuth clients: unused ones older than 24h are removed, used or recent ones stay", () => {
  const ins = db.prepare("INSERT INTO clients(id, data) VALUES(?,?)");
  for (let i = 0; i < 501; i++) ins.run(`old${i}`, JSON.stringify({ created: T0 - 90000 }));
  ins.run("recent", JSON.stringify({ created: T0 - 100 }));
  ins.run("used", JSON.stringify({ created: T0 - 90000 }));
  S.issueToken(db, "bob", T0, { kind: "access", client: "used", ttl: 3600 });
  assert.equal(S.gcClients(db, T0), 501);
  assert.deepEqual(db.prepare("SELECT id FROM clients ORDER BY id").all().map((r) => r.id), ["recent", "used"]);
});

test("outbox rows are claimed atomically: a second drainer never sends the same row; stale claims recover", async () => {
  S.send(db, "alice", { to: "dots", text: "x" }, T0);
  const calls = [];
  let inner;
  await S.drainOutbox(db, T0, async (row) => { calls.push(row.id); inner = await S.drainOutbox(db, T0, async (r) => calls.push(r.id)); });
  assert.equal(calls.length, 1);
  assert.deepEqual(inner, { sent: 0, deferred: 0, failed: 0 });
  S.send(db, "alice", { to: "dots", text: "y" }, T0 + 100);
  const id = outbox("dots", "pending")[0].id;
  db.prepare("UPDATE outbox SET state='sending', claimed_at=? WHERE id=?").run(T0 + 100, id); // crashed mid-send
  assert.equal((await S.drainOutbox(db, T0 + 100 + S.CLAIM_TTL - 1, async () => calls.push(id))).sent, 0);
  assert.equal((await S.drainOutbox(db, T0 + 100 + S.CLAIM_TTL + 1, async () => calls.push(id))).sent, 1);
});

test("re-running the import never resets an existing agent's settings", () => {
  S.addAgent(db, "lead", { wake_s: 900, doorbell: { kind: "slack", channel: "C9", token_env: "Z" }, doorbell_cap_h: 5 }, T0);
  const mail = path.join(dir, "mail2"); fs.mkdirSync(mail);
  S.importV1(db, { maildir: mail, state: null }, T0);
  const a = S.getAgent(db, "lead");
  assert.deepEqual([a.wake_s, a.doorbell_cap_h, JSON.parse(a.doorbell).channel], [900, 5, "C9"]);
});

test("migration: a database with the 2146cf6 outbox schema upgrades in place, rows kept, drain works", async () => {
  const file = path.join(dir, "old.db");
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE outbox(
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL CHECK(kind IN ('doorbell','alert')),
    agent TEXT NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sent','failed')),
    attempts INTEGER NOT NULL DEFAULT 0, next_try_at INTEGER NOT NULL, last_error TEXT, created_at INTEGER NOT NULL, sent_at INTEGER);
    CREATE INDEX outbox_due ON outbox(state, next_try_at);
    INSERT INTO outbox(kind, agent, text, next_try_at, created_at) VALUES('doorbell', 'dots', 'x', ${T0}, ${T0});
    INSERT INTO outbox(kind, agent, text, state, next_try_at, created_at, sent_at) VALUES('alert', 'bob', 'old alert', 'sent', ${T0}, ${T0}, ${T0});`);
  old.close();
  const up = S.open(file);
  assert.equal(up.prepare("PRAGMA user_version").get().user_version, S.SCHEMA_VERSION);
  assert.deepEqual(up.prepare("SELECT id, kind, state FROM outbox ORDER BY id").all().map((r) => ({ ...r })),
    [{ id: 1, kind: "doorbell", state: "pending" }, { id: 2, kind: "alert", state: "sent" }]);
  S.addAgent(up, "dots", { doorbell: { kind: "slack", channel: "C", token_env: "Y" } }, T0);
  const sent = [];
  assert.deepEqual(await S.drainOutbox(up, T0, async (r) => sent.push(r.id)), { sent: 1, deferred: 0, failed: 0 });
  assert.deepEqual(sent, [1]);
  S.addAgent(up, "alice", {}, T0);
  S.send(up, "alice", { to: "dots", text: "new" }, T0 + 1000);
  assert.ok(up.prepare("SELECT id FROM outbox WHERE id > 2").get(), "new rows get fresh ids after the rebuild");
  up.close();
  const again = S.open(file); // idempotent re-open
  assert.equal(again.prepare("SELECT COUNT(*) n FROM outbox").get().n, 3);
  assert.ok(again.prepare("SELECT 1 FROM sqlite_master WHERE name='outbox_due'").get(), "index recreated");
});
