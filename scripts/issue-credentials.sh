#!/usr/bin/env bash
# usage: scripts/issue-credentials.sh AGENT...   (run on the operator Mac, not on the server)
# For each agent: rotates its static Bearer token (pickle, dots), or makes a 24h OAuth connect code
# (vooy, muse, duet, lead), and stores it in 1Password vault "claw".
# Secrets go server -> shell variable -> op via stdin JSON. Nothing is printed except item names.
set -euo pipefail
[ $# -gt 0 ] || { echo "usage: issue-credentials.sh pickle vooy muse duet dots" >&2; exit 2; }
# shellcheck disable=SC1090
set -a; . "$HOME/.config/op-claw/1password.env"; set +a
host=${MBX_HOST:-oracle-1}
srv='node --no-warnings ~/agent-mailbox/server/server.mjs'
for a in "$@"; do
  case "$a" in
    pickle|dots) kind=bearer; cred=$(ssh "$host" "$srv rotate-token $a") ;;
    vooy|muse|duet|lead) kind=connect_code; cred=$(ssh "$host" "$srv connect-code $a") ;;
    *) echo "unknown agent $a" >&2; exit 2 ;;
  esac
  item="agent-mailbox $a"
  CRED="$cred" KIND="$kind" ITEM="$item" node -e '
    const f=[{id:"credential",label:process.env.KIND,type:"CONCEALED",value:process.env.CRED},
             {id:"mcp",label:"mcp_url",type:"STRING",value:"https://agents.iyen.io/mcp"},
             {id:"rest",label:"rest_base",type:"STRING",value:"https://agents.iyen.io/api"}];
    process.stdout.write(JSON.stringify({title:process.env.ITEM,category:"API_CREDENTIAL",fields:f}))' |
    { op item delete "$item" --vault claw >/dev/null 2>&1 || true; op item create --vault claw --format json - >/dev/null; }
  unset cred
  echo "stored: $item ($kind; connect codes expire in 24h)"
done
