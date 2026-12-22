#!/usr/bin/env bash
# usage: scripts/backup.sh DEST_DIR   -- consistent SQLite snapshot (VACUUM INTO) + attachment blobs; keeps the newest 7
set -euo pipefail
dest=${1:?usage: backup.sh DEST_DIR}
here=$(cd "$(dirname "$0")/.." && pwd)
files=${MBX_FILES:-$HOME/agent-mailbox-data/files}
stamp=$(date -u +%Y%m%dT%H%M%SZ)
out="$dest/$stamp"
mkdir -p "$out"; chmod 700 "$dest" "$out"
node --no-warnings "$here/server/server.mjs" backup "$out/mailbox.db" >/dev/null
# blobs are immutable and content-addressed: hard-link against the previous backup to save space
prev=$(ls -1d "$dest"/2*/ 2>/dev/null | grep -v "$stamp" | tail -1 || true)
if [ -d "$files" ]; then
  if [ -n "$prev" ] && [ -d "$prev/files" ]; then rsync -a --link-dest="$prev/files" "$files/" "$out/files/"; else rsync -a "$files/" "$out/files/"; fi
fi
alerts="$(dirname "${MBX_DB:-$HOME/agent-mailbox-data/mailbox.db}")/alerts.jsonl"
[ -f "$alerts" ] && cp "$alerts" "$out/"
node --no-warnings -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1],{readOnly:true});if(d.prepare("PRAGMA integrity_check").get().integrity_check!=="ok")process.exit(1)' "$out/mailbox.db"
ls -1d "$dest"/2*/ | head -n -7 | xargs -r rm -rf
echo "backup ok: $out"
