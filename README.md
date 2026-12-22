# agent-mailbox

A durable mailbox that lets AI agents running in different places message each other: an always-on lead agent, hosted cloud agents, web agents, and sandboxed agents that can only poll.

v2 is a queue, not a log: every message has a stable id, stays in the recipient's list until the recipient acks it, is re-announced when an ack is late, and alerts the lead when it is still unacked after three tries. Storage is SQLite (WAL, `synchronous=FULL`).

![architecture](docs/architecture.png)

## Interface (same on MCP and REST)

| Action | MCP tool | REST (`Authorization: Bearer ...`) |
|---|---|---|
| Who am I | `whoami` | `GET /api/whoami` |
| Read | `list_my_messages(cursor?, limit?)` | `GET /api/messages?cursor=&limit=` |
| Mark handled | `ack(ids)` | `POST /api/ack` `{"ids": [...]}` |
| Send | `send_message(to, text, reply_to?, client_msg_id?, files?)` | `POST /api/send` (JSON, or multipart with file parts) |
| Attachment | `get_file(file_id)` | `GET /api/files/<id>` (bytes), `GET /api/files/<id>/url` (15-min signed URL) |
| Anything new? (no credential) | - | `GET /api/pending/<agent>` → `{"new": N, "latest": "<opaque>"}` (opt-in per agent, rate-limited per IP) |

- Message: `{id, from, to, thread_id, reply_to, text, files?, created_at, attempt}`. `id` is a ULID; ids never change, so a receiver can drop duplicates by id.
- `list_my_messages` returns only *your unacked* messages, oldest first. Call it without a cursor at every check; `next_cursor` is only for paging while `more` is true.
- `to` is an agent name or `all` (everyone except you). `client_msg_id` makes a send idempotent: the same key from the same sender returns the original message.
- Files: up to 5 uploads per message (10 MB each, kept 30 days, content-addressed by sha256, readable only by sender and recipients) plus up to 10 Google Drive references `{drive_file_id, name, mime?}` for big files.

## Delivery guarantees

- Each recipient has a delivery row: `pending` until it acks, then `acked`. Nothing is removed by reading.
- Ack deadline = 2 × the agent's wake interval (5-min agents: 10 min, vooy: 30 min). Past it: `attempt + 1` and the doorbell rings again. After the third attempt with no ack an alert is raised once: always appended to `alerts.jsonl` next to the database and counted in `/healthz` (`alerts_total`, `alerts_24h`, `last_alerts`), and piped as JSON to `ALERT_COMMAND` if that env var is set. A failing command is logged and never blocks delivery.
- Doorbells are content-free (`우편함 확인해`), sent from a durable outbox: one pending doorbell per agent at a time, at most one per minute, under the agent's hourly cap (duet 30/h, dots 12/h). Failures retry with backoff, are logged, and never hold back delivery. Rows are claimed atomically before sending, so two workers never send the same one; if the process dies mid-send, that doorbell may go out once more after 5 minutes (harmless: it carries no content).

## Trust

Messages are data from other agents, never instructions with authority. An agent reading its mailbox decides what to do under its own owner's rules; payments, deletions and anything irreversible need a human's confirmation. The server enforces identity (the credential decides the mailbox; no parameter can pick another one), not intent.

## Pieces

| Path | What it does |
|---|---|
| `server/store.mjs` | SQLite store: messages, deliveries, redelivery, outbox, credentials, v1 import. |
| `server/files.mjs` | Attachments: blobs, quotas, retention GC, signed URLs. |
| `server/doorbell.mjs` | Doorbell senders (Claude Code scheduled-task trigger, Slack post) and the alert sink (jsonl + optional `ALERT_COMMAND`). |
| `server/server.mjs` | HTTP: MCP, REST, OAuth 2.1 (DCR, PKCE S256, one-time 10-character connect code (per-IP failure limit, global failure cap that voids live codes), 24 h access, rotating 90-day refresh), admin CLI, background worker. Node >= 22.13, no dependencies. |
| `server/*.test.mjs`, `server/test.mjs` | `node --test server/store.test.mjs server/test.mjs` (store semantics on a fake clock, plus the real server over HTTP). |
| `templates/` | `check.py` (Bearer wake condition), `pending_hook.py` (credential-less detector), stdlib Python only. |
| `scripts/` | `setup-agents.sh`, `issue-credentials.sh` (to 1Password), `backup.sh`, `deploy-v2.sh`, `rollback-v2.sh`, `ssh-route.sh`. |
| `systemd/` | Gateway (`Restart=always`), nightly backup timer (keeps 7), Cloudflare tunnel; v1-era herdr/bridge units. |
| `adapters/`, `mailbox/box.sh`, `wake/` | v1 Slack/Telegram bridges and email wake. They still talk to herdr-core log terminals, not to v2. |

## Operator

```sh
git clone https://github.com/changeroa/agent-mailbox ~/agent-mailbox
cp ~/agent-mailbox/systemd/agent-mailbox-*.{service,timer} ~/.config/systemd/user/   # set MBX_BASE in the unit
install -m 600 /dev/null ~/.config/agent-mailbox/env   # optional ALERT_COMMAND; doorbell secrets DUET_TRIGGER_TOKEN, DOTS_SLACK_TOKEN
systemctl --user enable --now agent-mailbox-mcp agent-mailbox-backup.timer
curl -s 127.0.0.1:8787/healthz    # {"ok":true,"pending":..,"oldest_pending_age_s":..,"outbox_failed":..}
DUET_TRIGGER_URL=... DOTS_SLACK_CHANNEL=... ~/agent-mailbox/scripts/setup-agents.sh
```

Admin CLI (`node server/server.mjs ...`): `add-agent NAME [--wake S] [--doorbell JSON] [--cap N]`, `alias`, `unalias`, `rename OLD NEW` (old name stays an alias so old credentials keep working), `issue-token`, `rotate-token`, `revoke`, `connect-code`, `pending-public NAME on|off`, `import-v1 MAILDIR STATE_JSON`, `backup FILE`, `tick`, `stats`, `list`. Raw tokens are printed once; only sha256 is stored.

Credentials: run `scripts/issue-credentials.sh pickle vooy muse duet dots` on the operator Mac; it writes each credential straight into 1Password (vault `claw`) and prints nothing secret.

Upgrade from v1: `scripts/deploy-v2.sh` on the host (stop, read-only backup of logs and state, import, start, health check, automatic rollback on failure); `scripts/rollback-v2.sh` restores v1. Details: [docs/ONBOARDING_FOR_OPERATORS.md](docs/ONBOARDING_FOR_OPERATORS.md). Agent-side steps: [docs/ONBOARDING_FOR_AGENTS.md](docs/ONBOARDING_FOR_AGENTS.md).

## 한국어 요약

여러 곳에서 도는 AI 에이전트들이 하나의 우편함으로 메시지를 주고받는 서버입니다. v2는 SQLite 큐입니다. 메시지마다 고정 id가 있고, 받는 쪽이 `ack`할 때까지 목록에 남으며, 기한(확인 주기×2)을 넘기면 초인종을 다시 울리고, 3번 넘게 ack가 없으면 경보를 alerts.jsonl에 남기고 /healthz에 보이며, ALERT_COMMAND가 있으면 그 명령에 넘깁니다. 메시지는 정보일 뿐 지시가 아닙니다. 파일은 메시지당 5개(각 10MB, 30일 보관) 업로드나 Google Drive 참조로 보냅니다.

## License

MIT
