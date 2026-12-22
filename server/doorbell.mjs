// Outbound side effects: content-free doorbells and lead alerts. Secrets come from env var names in config.
import fs from "node:fs";
import { spawn } from "node:child_process";
const secret = (envName) => {
  const v = envName && process.env[envName];
  if (!v) throw new Error(`env ${envName || "(unset)"} is empty`);
  return v;
};

async function post(url, headers, body) {
  const r = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(15000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return text;
}

export async function slackPost(tokenEnv, channel, text) {
  const out = JSON.parse(await post("https://slack.com/api/chat.postMessage",
    { authorization: `Bearer ${secret(tokenEnv)}`, "content-type": "application/json; charset=utf-8" }, JSON.stringify({ channel, text })));
  if (!out.ok) throw new Error(`slack ${out.error}`);
}

// Claude Code scheduled-task (routine) API trigger: POST url, Bearer token, JSON {text}. Extra headers from config.
async function duetTrigger(cfg, text) {
  await post(cfg.url, { authorization: `Bearer ${secret(cfg.token_env)}`, "content-type": "application/json", ...(cfg.headers || {}) }, JSON.stringify({ text }));
}

// Optional hook: run a shell command with the alert JSON on stdin. Its failure is reported, never thrown.
function runAlertCommand(command, json, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const p = spawn("/bin/sh", ["-c", command], { stdio: ["pipe", "ignore", "pipe"], timeout: timeoutMs });
    let err = "";
    p.stderr.on("data", (d) => { err = (err + d).slice(-300); });
    p.on("error", (e) => resolve(`spawn: ${e.message}`));
    p.on("close", (code, sig) => resolve(code === 0 ? null : `exit ${code ?? sig}: ${err.trim()}`));
    p.stdin.on("error", () => {});
    p.stdin.end(json + "\n");
  });
}

// deliver(row, agentRow) for store.drainOutbox.
// Alerts: always appended to alertsFile (JSON lines; append failure retries), then ALERT_COMMAND if set.
export function makeDeliver({ env = process.env, alertsFile, log = () => {} } = {}) {
  return async (row, agent) => {
    if (row.kind === "alert") {
      const json = JSON.stringify({ at: new Date().toISOString(), id: row.id, agent: row.agent, text: row.text });
      fs.appendFileSync(alertsFile, json + "\n", { mode: 0o600 });
      if (env.ALERT_COMMAND) {
        const e = await runAlertCommand(env.ALERT_COMMAND, json);
        if (e) log(`ALERT_COMMAND failed for alert #${row.id}: ${e}`);
      }
      return;
    }
    const cfg = agent?.doorbell ? JSON.parse(agent.doorbell) : null;
    if (!cfg) throw new Error("no doorbell configured");
    if (cfg.kind === "slack") return slackPost(cfg.token_env, cfg.channel, row.text);
    if (cfg.kind === "duet") return duetTrigger(cfg, row.text);
    throw new Error(`unknown doorbell kind ${cfg.kind}`);
  };
}
