// node --test  -- runs the real server process against a temp database (background worker off)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { once } from "node:events";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mbx-"));
const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, MBX_DB: path.join(dir, "m.db"), MBX_PORT: String(PORT), MBX_BASE: BASE, MBX_TICK_MS: "0", MBX_PENDING_PER_MIN: "8", MBX_AUTH_FAIL_CAP: "30", MBX_TOKEN_FAILS_PER_10MIN: "5" };
const srv = new URL("./server.mjs", import.meta.url).pathname;
const cli = (...a) => execFileSync("node", ["--no-warnings", srv, ...a], { env }).toString().trim();
let proc, tokA, tokB, pendingUrl;

before(async () => {
  cli("add-agent", "alice");
  cli("add-agent", "bob", "--wake", "900");
  tokA = cli("issue-token", "alice");
  tokB = cli("issue-token", "bob");
  cli("pending-public", "bob", "on");
  pendingUrl = `${BASE}/api/pending/bob`;
  proc = spawn("node", ["--no-warnings", srv], { env, stdio: ["ignore", "pipe", "inherit"] });
  await once(proc.stdout, "data"); // "mailbox v2 on ..." means listening
});
after(() => { proc?.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

const mcp = async (tok, method, params, id = 1) => {
  const r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  return { status: r.status, headers: r.headers, json: r.status === 200 ? await r.json() : null };
};
const call = async (tok, name, args) => (await mcp(tok, "tools/call", { name, arguments: args })).json.result;
const rest = (tok, p, body) => fetch(BASE + p, body === undefined ? { headers: { authorization: `Bearer ${tok}` } }
  : { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: JSON.stringify(body) });

test("no or bad token -> 401 with resource metadata", async () => {
  for (const t of [null, "mbx_wrong"]) {
    const r = await mcp(t, "tools/list");
    assert.equal(r.status, 401);
    assert.match(r.headers.get("www-authenticate"), /resource_metadata=".*oauth-protected-resource/);
  }
  assert.equal((await fetch(`${BASE}/api/messages`)).status, 401);
});

test("handshake: initialize, tools/list has the v2 tools", async () => {
  const i = await mcp(tokA, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(i.json.result.serverInfo.version, "2.0.0");
  const l = await mcp(tokA, "tools/list");
  assert.deepEqual(l.json.result.tools.map((t) => t.name).sort(), ["ack", "get_file", "list_my_messages", "send_message", "whoami"]);
});

test("MCP and REST share one mailbox: send, list, ack, isolation", async () => {
  assert.equal((await call(tokA, "whoami", { agent: "bob" })).structuredContent.agent, "alice", "identity from credential only");
  const sent = (await call(tokA, "send_message", { to: "bob", text: "hi bob", client_msg_id: "k1" })).structuredContent;
  const again = await (await rest(tokA, "/api/send", { to: "bob", text: "hi bob", client_msg_id: "k1" })).json();
  assert.equal(again.id, sent.id); assert.equal(again.duplicate, true);
  assert.deepEqual((await call(tokA, "list_my_messages", {})).structuredContent.messages, [], "sender does not see it");
  const got = await (await rest(tokB, "/api/messages")).json();
  assert.deepEqual(got.messages.map((m) => [m.id, m.from, m.text, m.attempt]), [[sent.id, "alice", "hi bob", 1]]);
  const p = await (await fetch(pendingUrl)).json();
  assert.equal(p.new, 1); assert.equal(typeof p.latest, "string");
  assert.deepEqual(await (await rest(tokB, "/api/ack", { ids: [sent.id] })).json(), { acked: 1 });
  assert.deepEqual((await call(tokB, "list_my_messages", {})).structuredContent.messages, []);
  assert.deepEqual(await (await fetch(pendingUrl)).json(), { new: 0, latest: null });
});

test("errors are 400 / isError, never 500", async () => {
  assert.equal((await rest(tokA, "/api/send", { to: "nobody", text: "x" })).status, 400);
  assert.equal((await rest(tokA, "/api/ack", { ids: [] })).status, 400);
  assert.equal((await call(tokA, "send_message", { to: "bob", text: "" })).isError, true);
  const bad = await fetch(`${BASE}/api/send`, { method: "POST", headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" }, body: "{" });
  assert.equal(bad.status, 400);
});

test("public pending: opted-out/unknown 404, per-IP rate limit (cf-connecting-ip); healthz has queue stats", async () => {
  assert.equal((await fetch(`${BASE}/api/pending/alice`, { headers: { "cf-connecting-ip": "203.0.113.1" } })).status, 404, "alice did not opt in");
  const codes = [];
  // 17 calls span at most one minute boundary, so one window must see >= 9 > limit 8
  for (let i = 0; i < 17; i++) codes.push((await fetch(pendingUrl, { headers: { "cf-connecting-ip": "203.0.113.9" } })).status);
  assert.equal(codes[0], 200);
  assert.ok(codes.includes(429), codes.join());
  assert.ok(codes.every((c) => c === 200 || c === 429));
  assert.equal((await fetch(pendingUrl, { headers: { "cf-connecting-ip": "203.0.113.10" } })).status, 200, "other IP unaffected");
  const h = await (await fetch(`${BASE}/healthz`)).json();
  assert.equal(h.ok, true);
  for (const k of ["pending", "oldest_pending_age_s", "outbox_pending", "outbox_failed", "alerted_unacked"]) assert.equal(typeof h[k], "number");
});

test("files over HTTP: MCP base64 upload, REST multipart, recipient-only download, signed URL", async () => {
  const content = Buffer.from("file body ✓");
  const m = (await call(tokA, "send_message", { to: "bob", text: "with file", files: [{ name: "n.txt", mime: "text/plain", content_base64: content.toString("base64") }] })).structuredContent;
  const fid = m.files[0].file_id;
  const g = (await call(tokB, "get_file", { file_id: fid })).structuredContent;
  assert.equal(Buffer.from(g.content_base64, "base64").toString(), content.toString());
  assert.equal((await call(tokA, "get_file", { file_id: fid })).isError, false, "sender may read own upload");
  const dl = await rest(tokB, `/api/files/${fid}`);
  assert.equal(dl.status, 200); assert.equal(dl.headers.get("x-sha256"), m.files[0].sha256);
  assert.deepEqual(Buffer.from(await dl.arrayBuffer()), content);
  cli("add-agent", "carol");
  const tokC = cli("issue-token", "carol");
  assert.equal((await rest(tokC, `/api/files/${fid}`)).status, 410, "not a recipient");
  const signed = await fetch(g.url);
  assert.equal(signed.status, 200); assert.deepEqual(Buffer.from(await signed.arrayBuffer()), content);
  assert.equal((await fetch(g.url.replace(/s=[^&]+/, "s=AAAA"))).status, 403);

  const fd = new FormData();
  fd.set("to", "bob"); fd.set("text", "multipart"); fd.set("client_msg_id", "mp1");
  fd.append("file", new Blob([Buffer.from([0, 1, 2, 255])], { type: "application/octet-stream" }), "bin.dat");
  fd.set("files", JSON.stringify([{ drive_file_id: "1AbCdEfGhIjKlMnOp", name: "huge.mov" }]));
  const r = await fetch(`${BASE}/api/send`, { method: "POST", headers: { authorization: `Bearer ${tokA}` }, body: fd });
  const mp = await r.json();
  assert.equal(r.status, 200, JSON.stringify(mp));
  assert.deepEqual(mp.files.map((f) => [f.name, f.size ?? null, f.drive_file_id ?? null]), [["bin.dat", 4, null], ["huge.mov", null, "1AbCdEfGhIjKlMnOp"]]);
  const u = await (await rest(tokB, `/api/files/${mp.files[0].file_id}/url`)).json();
  assert.deepEqual(Buffer.from(await (await fetch(u.url)).arrayBuffer()), Buffer.from([0, 1, 2, 255]));
});

test("OAuth: DCR + PKCE + one-time connect code binds to that agent; refresh rotates", async () => {
  const meta = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
  const reg = await (await fetch(meta.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], client_name: "test", token_endpoint_auth_method: "none" }) })).json();
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const q = { response_type: "code", client_id: reg.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: challenge, code_challenge_method: "S256", state: "s1" };
  const code = cli("connect-code", "bob");
  const bad = await fetch(`${BASE}/authorize`, { method: "POST", body: new URLSearchParams({ ...q, connect_code: "00000000" }), redirect: "manual" });
  assert.equal(bad.status, 200); // form shown again
  const ok = await fetch(`${BASE}/authorize`, { method: "POST", body: new URLSearchParams({ ...q, connect_code: code }), redirect: "manual" });
  assert.equal(ok.status, 302);
  const loc = new URL(ok.headers.get("location"));
  assert.equal(loc.searchParams.get("state"), "s1");
  const reuse = await fetch(`${BASE}/authorize`, { method: "POST", body: new URLSearchParams({ ...q, connect_code: code }), redirect: "manual" });
  assert.equal(reuse.status, 200, "connect code is one-time");
  const tokForm = { grant_type: "authorization_code", code: loc.searchParams.get("code"), redirect_uri: q.redirect_uri, client_id: reg.client_id };
  const wrongPkce = await fetch(`${BASE}/token`, { method: "POST", body: new URLSearchParams({ ...tokForm, code_verifier: "nope" }) });
  assert.equal(wrongPkce.status, 400);
  const code2 = cli("connect-code", "bob"); // the failed attempt consumed the auth code
  const ok2 = await fetch(`${BASE}/authorize`, { method: "POST", body: new URLSearchParams({ ...q, connect_code: code2 }), redirect: "manual" });
  const t = await (await fetch(`${BASE}/token`, { method: "POST", body: new URLSearchParams({ ...tokForm, code: new URL(ok2.headers.get("location")).searchParams.get("code"), code_verifier: verifier }) })).json();
  assert.equal((await call(t.access_token, "whoami", {})).structuredContent.agent, "bob");
  assert.equal((await mcp(t.refresh_token, "tools/list")).status, 401, "refresh token is not an access token");
  const t2 = await (await fetch(`${BASE}/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: reg.client_id }) })).json();
  assert.ok(t2.access_token);
  const again = await fetch(`${BASE}/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: reg.client_id }) });
  assert.equal(again.status, 400, "old refresh token rotated out");
});

test("rename keeps the old credential via alias; revoke kills tokens", async () => {
  cli("rename", "bob", "vooy");
  assert.equal((await call(tokB, "whoami", {})).structuredContent.agent, "vooy");
  assert.equal((await rest(tokA, "/api/send", { to: "bob", text: "old name still routes" })).status, 200);
  cli("revoke", "alice");
  assert.equal((await mcp(tokA, "tools/list")).status, 401);
});

// helpers for the OAuth hardening tests
async function newClient(ip = "198.51.100.200") {
  const r = await fetch(`${BASE}/register`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], client_name: "t", token_endpoint_auth_method: "none" }) });
  return { status: r.status, json: r.status === 201 ? await r.json() : null };
}
const authorize = (client_id, connect_code, ip) => fetch(`${BASE}/authorize`, { method: "POST", redirect: "manual",
  headers: { "cf-connecting-ip": ip, "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ response_type: "code", client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    code_challenge: "x".repeat(43), code_challenge_method: "S256", connect_code }) });

test("brute force: 10 wrong codes per IP -> 429; global cap voids the real code", async () => {
  const { json: c } = await newClient();
  cli("add-agent", "victim");
  const real = cli("connect-code", "victim");
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push((await authorize(c.client_id, "AAAAA-AAAAA", "192.0.2.1")).status);
  assert.deepEqual(codes, [...Array(10).fill(200), 429]);
  assert.equal((await authorize(c.client_id, real, "192.0.2.1")).status, 429, "blocked IP cannot use even a real code");
  // /token has its own per-IP failure limit (5 in this test) and never feeds the connect-code cap
  const tokenTry = () => fetch(`${BASE}/token`, { method: "POST", headers: { "cf-connecting-ip": "192.0.2.1" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "x", client_id: c.client_id }) });
  const ts = [];
  for (let i = 0; i < 6; i++) ts.push((await tokenTry()).status);
  assert.deepEqual(ts, [400, 400, 400, 400, 400, 429]);
  // spread guesses over more IPs until the global cap (30 in this test) voids live codes
  for (let ip = 2; ip <= 4; ip++) for (let i = 0; i < 10; i++) await authorize(c.client_id, "BBBBB-BBBBB", `192.0.2.${ip}`);
  const r = await authorize(c.client_id, real, "192.0.2.50");
  assert.equal(r.status, 200, "real code no longer redirects");
  assert.match(await r.text(), /Wrong or expired code/);
  const fresh = cli("connect-code", "victim");
  assert.equal((await authorize(c.client_id, fresh.toLowerCase(), "192.0.2.51")).status, 302, "new code works, case-insensitive");
});

test("/register: per-IP limit 10/h", async () => {
  const st = [];
  for (let i = 0; i < 11; i++) st.push((await newClient("198.51.100.7")).status);
  assert.deepEqual(st, [...Array(10).fill(201), 429]);
  assert.equal((await newClient("198.51.100.8")).status, 201, "other IP unaffected");
});

test("body limits: 128 KB except send_message; get_file inlines uploads above 1 MB", async () => {
  const big = { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "whoami", arguments: { pad: "x".repeat(200 * 1024) } } };
  const r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tokB}` }, body: JSON.stringify(big) });
  assert.equal(r.status, 413);
  const bytes = crypto.randomBytes(2 * 1024 * 1024);
  const tokD = (cli("add-agent", "dave"), cli("issue-token", "dave"));
  const m = (await call(tokD, "send_message", { to: "vooy", text: "2MB", files: [{ name: "b.bin", content_base64: bytes.toString("base64") }] })).structuredContent;
  const g = (await call(tokB, "get_file", { file_id: m.files[0].file_id })).structuredContent;
  assert.ok(Buffer.from(g.content_base64, "base64").equals(bytes));
});
