#!/usr/bin/env bash
# usage: scripts/setup-agents.sh   -- creates/updates the five v2 mailboxes and the lead mailbox. Issues no credentials.
# Doorbell secrets are env var NAMES read by the service from ~/.config/agent-mailbox/env.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
m() { node --no-warnings "$here/server/server.mjs" "$@"; }
: "${DUET_TRIGGER_URL:?set DUET_TRIGGER_URL to the Claude Code scheduled-task trigger URL}"
: "${DOTS_SLACK_CHANNEL:?set DOTS_SLACK_CHANNEL to the channel id dots subscribes to}"
m add-agent lead --wake 300
m add-agent pickle --wake 300
# vooy: rename the v1 mailbox "booing" (history + old credential kept; "booing" stays an alias)
if m list | grep -q '"name": "booing"'; then m rename booing vooy; fi
m add-agent vooy --wake 900
m add-agent muse --wake 300
m add-agent duet --wake 300 --cap 30 --doorbell "{\"kind\":\"duet\",\"url\":\"$DUET_TRIGGER_URL\",\"token_env\":\"DUET_TRIGGER_TOKEN\",\"headers\":{\"anthropic-beta\":\"experimental-cc-routine-2026-04-01\",\"anthropic-version\":\"2023-06-01\"}}"
m add-agent dots --wake 300 --cap 12 --doorbell "{\"kind\":\"slack\",\"channel\":\"$DOTS_SLACK_CHANNEL\",\"token_env\":\"DOTS_SLACK_TOKEN\"}"
# credential-less wake detectors poll the public count (opt-in)
m pending-public pickle on
m pending-public muse on
m list
