#!/usr/bin/env python3
# Credential-less wake detector (muse, pickle, ...). Python 3 stdlib only. Exit 0 = wake, 1 = sleep.
# Polls the public count GET <base>/api/pending/<agent> -> {"new": N, "latest": <opaque>} (agent must be opted in).
# Contract: wake when `latest` changes to a non-null value; if the same batch stays unacked, wake again at most
# every 30 min; on any error stay silent and sleep (next run retries). Writes only state/pending_hook.json.
import json, os, sys, time, urllib.request

BASE = os.environ.get("MAILBOX_BASE", "https://agents.iyen.io")
AGENT = os.environ.get("MAILBOX_AGENT", "")
COOLDOWN = int(os.environ.get("MAILBOX_COOLDOWN_S", "1800"))
STATE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "state", "pending_hook.json")

def load():
    try:
        with open(STATE) as f: return json.load(f)
    except Exception: return {}

def save(s):
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    tmp = STATE + ".tmp"
    with open(tmp, "w") as f: json.dump(s, f)
    os.replace(tmp, STATE)

def decide(prev, cur, now):
    """Returns (wake, new_state). Pure: unit-testable without network."""
    latest = cur.get("latest") if cur.get("new", 0) > 0 else None
    if latest is None:
        return False, {"latest": None, "woke_at": 0}
    if latest != prev.get("latest") or now - prev.get("woke_at", 0) >= COOLDOWN:
        return True, {"latest": latest, "woke_at": now}
    return False, prev

def main():
    if not AGENT: return 1
    req = urllib.request.Request(f"{BASE}/api/pending/{AGENT}", headers={
        "Accept": "application/json", "Accept-Encoding": "identity", "User-Agent": "mailbox-hook/2"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            cur = json.loads(r.read().decode("utf-8"))
    except Exception:
        return 1  # silent; the next scheduled run retries
    wake, st = decide(load(), cur, int(time.time()))
    save(st)
    return 0 if wake else 1

if __name__ == "__main__":
    sys.exit(main())
