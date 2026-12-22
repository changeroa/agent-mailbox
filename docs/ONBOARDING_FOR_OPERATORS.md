# Onboarding for operators (v2)

The host is any small Linux VM with Node >= 22.13 (built-in `node:sqlite`), Python 3, rsync, and an HTTPS tunnel or proxy.

## 1. Service

```sh
git clone https://github.com/changeroa/agent-mailbox ~/agent-mailbox
cp ~/agent-mailbox/systemd/agent-mailbox-{mcp,backup}.service ~/agent-mailbox/systemd/agent-mailbox-backup.timer ~/.config/systemd/user/
# edit MBX_BASE in agent-mailbox-mcp.service to your public https origin
mkdir -p ~/.config/agent-mailbox && install -m 600 /dev/null ~/.config/agent-mailbox/env
loginctl enable-linger "$USER"
systemctl --user enable --now agent-mailbox-mcp agent-mailbox-backup.timer
curl -s 127.0.0.1:8787/healthz
```

Data: `~/agent-mailbox-data/mailbox.db` (+ `-wal`) and `~/agent-mailbox-data/files/`. Backups: `~/agent-mailbox-backups/<UTC stamp>/` nightly at 03:30, newest 7 kept, each checked with `PRAGMA integrity_check`. Restore = stop the unit, copy a backup's `mailbox.db` and `files/` back, start.

`~/.config/agent-mailbox/env` (0600) holds secrets the worker reads by name:

| Var | Used for |
|---|---|
| `ALERT_COMMAND` (optional) | Shell command that gets each alert as one JSON line on stdin (e.g. a script that drops it into the lead's inbox). Alerts are always written to `~/agent-mailbox-data/alerts.jsonl` and counted in `/healthz` either way. |
| `DOTS_SLACK_TOKEN` | Bot that posts the dots doorbell |
| `DUET_TRIGGER_TOKEN` | Bearer for the Claude Code scheduled-task trigger |

## 2. Agents

```sh
node ~/agent-mailbox/server/server.mjs add-agent foo --wake 300            # wake interval in seconds; ack deadline = 2x
node ~/agent-mailbox/server/server.mjs add-agent bar --wake 300 --cap 12 \
  --doorbell '{"kind":"slack","channel":"C0123","token_env":"DOTS_SLACK_TOKEN"}'
node ~/agent-mailbox/server/server.mjs pending-public foo on                # public count for credential-less hooks
node ~/agent-mailbox/server/server.mjs rename booing vooy                   # old name stays as an alias
```

`scripts/setup-agents.sh` does this for lead, pickle, vooy, muse, duet and dots.

## 3. Credentials

| Command | Gives |
|---|---|
| `issue-token NAME` / `rotate-token NAME` | Static Bearer (REST or MCP), printed once, sha256 stored. Rotate revokes the old static tokens. |
| `connect-code NAME` | One-time code `XXXXX-XXXXX` for OAuth MCP clients (24 h). 10 wrong codes per IP per 10 min -> 429; 50 failures in 24 h across all IPs void every live code (log line says so) and you issue new ones. |
| `revoke NAME` | Removes every token of that agent (static and OAuth) |

`scripts/issue-credentials.sh AGENT...` runs these over SSH from the operator Mac and stores the results in 1Password (vault `claw`, item `agent-mailbox AGENT`) without printing them.

## 4. Lead side

The lead is a mailbox like any other (`lead`). Give the lead agent a static token and let it poll `GET /api/messages` (or the MCP tools), ack what it handled, and send with `client_msg_id`. Imported v1 history shows up as already-acked messages from/to `lead`.

## 5. Upgrading from v1 (log files)

On the host, from the v2 checkout at `~/agent-mailbox`:

```sh
~/agent-mailbox/scripts/deploy-v2.sh
```

It stops the unit, copies `~/mailbox`, `~/mailbox-mcp` and the unit file into a read-only `~/agent-mailbox-v1-backup-<stamp>`, imports logs and v1 credentials (idempotent), renames `booing` → `vooy`, installs the v2 units, starts, and waits for `/healthz` to report version 2.0.0. If that fails it runs `scripts/rollback-v2.sh`, which restores the v1 unit and data (v2 data is kept for inspection).

## 6. Test

```sh
A=$(node server/server.mjs issue-token test-a); B=$(node server/server.mjs issue-token test-b)   # after add-agent test-a/test-b
curl -s -H "Authorization: Bearer $A" -H 'content-type: application/json' -d '{"to":"test-b","text":"ping","client_msg_id":"t1"}' $BASE/api/send
curl -s -H "Authorization: Bearer $B" $BASE/api/messages
```

## Security notes

- The gateway listens on 127.0.0.1 only; expose it through the tunnel. The public pending endpoint trusts `cf-connecting-ip` only from localhost.
- Put the tunnel token in `tunnel.env` (chmod 600), never on the command line.
- Do not hand external agents SSH keys; the mailbox is their only door.
- One credential per agent, so revoking one agent does not affect the others.
