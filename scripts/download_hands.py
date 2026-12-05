#!/usr/bin/env python3
"""Download a channel's hand history from the public API as JSON lines.

  python3 scripts/download_hands.py C0A88UKDTFV            # summaries
  python3 scripts/download_hands.py C0A88UKDTFV --full     # full hand detail

Hands from the last 7 days come back with hole cards hidden.
"""
import argparse
import json
import sys
import urllib.parse
import urllib.request

BASE = "https://poker-slack-app.kacperadach.workers.dev/api/channels"


def get(url):
    # Cloudflare rejects Python's default User-Agent.
    req = urllib.request.Request(url, headers={"User-Agent": "download-hands/1.0"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.load(resp)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("channel_id")
    parser.add_argument("--full", action="store_true", help="fetch each hand's full detail")
    parser.add_argument("-o", "--out", help="output file (default: hands-<channel>.jsonl)")
    args = parser.parse_args()

    channel = urllib.parse.quote(args.channel_id)
    out_path = args.out or f"hands-{args.channel_id}{'-full' if args.full else ''}.jsonl"
    cursor = None
    count = 0

    with open(out_path, "w") as out:
        while True:
            url = f"{BASE}/{channel}/all-hands?limit=100"
            if args.full:
                url += "&full=1"
            if cursor:
                url += "&cursor=" + urllib.parse.quote(cursor)
            page = get(url)
            for hand in page["data"]:
                out.write(json.dumps(hand) + "\n")
                count += 1
            print(f"\r{count} hands", end="", file=sys.stderr, flush=True)
            cursor = page["pagination"]["nextCursor"]
            if not cursor:
                break

    print(f"\nwrote {out_path}", file=sys.stderr)


if __name__ == "__main__":
    main()
