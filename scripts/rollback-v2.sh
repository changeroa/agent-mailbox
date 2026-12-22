#!/usr/bin/env bash
# usage (on oracle-1): scripts/rollback-v2.sh [V1_BACKUP_DIR]  -- restores the v1 unit and data; keeps v2 data for inspection.
set -euo pipefail
bk=${1:-$(cat "$HOME/.agent-mailbox-last-v1-backup")}
[ -f "$bk/agent-mailbox-mcp.service" ] || { echo "no v1 backup at $bk" >&2; exit 1; }
systemctl --user stop agent-mailbox-mcp || true
cp "$bk/agent-mailbox-mcp.service" "$HOME/.config/systemd/user/agent-mailbox-mcp.service"
chmod u+w "$HOME/.config/systemd/user/agent-mailbox-mcp.service"
# v1 kept writing nowhere while v2 ran; restore its state exactly as it was at deploy time
rsync -a --delete "$bk/mailbox-mcp/" "$HOME/mailbox-mcp/"; chmod -R u+w "$HOME/mailbox-mcp"
rsync -a "$bk/mailbox/" "$HOME/mailbox/"; chmod -R u+w "$HOME/mailbox"
systemctl --user daemon-reload
systemctl --user start agent-mailbox-mcp
sleep 2
curl -fsS http://127.0.0.1:8787/healthz && echo " rollback ok (v1)"
echo "NOTE: mail sent while v2 ran is NOT in v1. It stays in ${MBX_DB:-$HOME/agent-mailbox-data/mailbox.db} (kept, not deleted)."
