#!/usr/bin/env python3
# Wake condition for a scheduled agent (e.g. pickle). Python 3 stdlib only. Exit 0 = wake (mail waiting), 1 = sleep.
# Needs env MAILBOX_TOKEN (Bearer). Writes only state/last_check.json. Never prints the token or message text.
import json, os, sys, time, urllib.request, urllib.error

BASE = os.environ.get("MAILBOX_BASE", "https://agents.iyen.io")
STATE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "state")

def main():
    tok = os.environ.get("MAILBOX_TOKEN")
    if not tok:
        print("MAILBOX_TOKEN missing"); return 0  # wake so a human/agent notices the setup problem
    req = urllib.request.Request(BASE + "/api/messages?limit=1", headers={
        "Authorization": "Bearer " + tok, "Accept": "application/json", "Accept-Encoding": "identity", "User-Agent": "mailbox-check/2"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            n = len(json.loads(r.read().decode("utf-8")).get("messages", []))
    except urllib.error.HTTPError as e:
        print("mailbox HTTP", e.code); return 0 if e.code == 401 else 1  # 401: credential broken -> wake to report
    except Exception as e:
        print("mailbox unreachable:", type(e).__name__); return 1
    os.makedirs(STATE, exist_ok=True)
    with open(os.path.join(STATE, "last_check.json"), "w") as f:
        json.dump({"at": int(time.time()), "pending": n}, f)
    return 0 if n > 0 else 1

if __name__ == "__main__":
    sys.exit(main())
