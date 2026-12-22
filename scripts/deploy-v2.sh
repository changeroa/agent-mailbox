#!/usr/bin/env bash
# usage (on oracle-1): scripts/deploy-v2.sh   -- v1 (line logs + state.json) -> v2 (SQLite). Re-runnable.
# Stops the unit, backs up v1 data read-only, imports, installs the v2 unit, starts, health-checks.
# On a failed health check it runs rollback-v2.sh itself.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
stamp=$(date -u +%Y%m%dT%H%M%SZ)
bk="$HOME/agent-mailbox-v1-backup-$stamp"
data="$HOME/agent-mailbox-data"
unit="$HOME/.config/systemd/user/agent-mailbox-mcp.service"
systemctl --user stop agent-mailbox-mcp
mkdir -p "$bk"; cp -a "$HOME/mailbox" "$HOME/mailbox-mcp" "$unit" "$bk/"
chmod -R a-w "$bk"; echo "v1 backup: $bk"
echo "$bk" > "$HOME/.agent-mailbox-last-v1-backup"
mkdir -p "$data"; chmod 700 "$data"
export MBX_DB="$data/mailbox.db" MBX_FILES="$data/files"
node --no-warnings "$here/server/server.mjs" import-v1 "$bk/mailbox" "$bk/mailbox-mcp/state.json"
if node --no-warnings "$here/server/server.mjs" list | grep -q '"name": "booing"'; then
  node --no-warnings "$here/server/server.mjs" rename booing vooy
fi
base=$(grep -o 'MBX_BASE=[^ ]*' "$bk/agent-mailbox-mcp.service" | head -1 | cut -d= -f2)
sed "s#^Environment=MBX_BASE=.*#Environment=MBX_BASE=${base:-https://agents.iyen.io}#" "$here/systemd/agent-mailbox-mcp.service" > "$unit"
cp "$here/systemd/agent-mailbox-backup.service" "$here/systemd/agent-mailbox-backup.timer" "$HOME/.config/systemd/user/"
mkdir -p "$HOME/.config/agent-mailbox"; touch "$HOME/.config/agent-mailbox/env"; chmod 600 "$HOME/.config/agent-mailbox/env"
systemctl --user daemon-reload
systemctl --user enable --now agent-mailbox-backup.timer
systemctl --user start agent-mailbox-mcp
for i in $(seq 1 20); do
  if curl -fsS http://127.0.0.1:8787/healthz | grep -q '"version":"2.0.0"'; then
    curl -fsS http://127.0.0.1:8787/healthz; echo; echo "deploy ok"; exit 0
  fi
  sleep 1
done
echo "health check failed: rolling back" >&2
"$here/scripts/rollback-v2.sh" "$bk"
exit 1
