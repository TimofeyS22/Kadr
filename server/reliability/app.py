"""Loopback HTTP intake. Valid messages increment aggregate SQLite rows only."""
import argparse
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import re
import sqlite3

PATH = "/api/reliability/v1/count"
FIELDS = {"day", "device", "operation", "outcome"}
DEVICES = ("iphone", "ipad", "android", "desktop")
OPERATIONS = ("export", "captions", "reel", "import")
OUTCOMES = ("started", "succeeded", "failed", "cancelled", "interrupted")
RETENTION = 45
MAX_BODY = 128


def distinct_keys(pairs):
    values = dict(pairs)
    if len(values) != len(pairs):
        raise ValueError("duplicate key")
    return values


def parse(body, today):
    try:
        event = json.loads(body.decode("utf-8"), object_pairs_hook=distinct_keys)
        if not isinstance(event, dict) or set(event) != FIELDS:
            return None
        day, device, operation, outcome = (event[k] for k in ("day", "device", "operation", "outcome"))
        first = (today - timedelta(days=RETENTION - 1)).isoformat()
        if not isinstance(day, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", day):
            return None
        if not first <= datetime.fromisoformat(day).date().isoformat() <= today.isoformat():
            return None
        if device not in DEVICES or operation not in OPERATIONS or outcome not in OUTCOMES:
            return None
        if operation == "import" and outcome == "cancelled":
            return None
        return day, device, operation, outcome
    except (ValueError, RecursionError):
        return None


class Counter(HTTPServer):
    def __init__(self, address, database, origin):
        self.origin = origin
        self.db = sqlite3.connect(database)
        self.db.execute("""
            CREATE TABLE IF NOT EXISTS counts (
                day TEXT NOT NULL, device TEXT NOT NULL, operation TEXT NOT NULL,
                outcome TEXT NOT NULL, total INTEGER NOT NULL,
                PRIMARY KEY (day, device, operation, outcome)
            ) WITHOUT ROWID
        """)
        super().__init__(address, Intake)
        self.timeout = 1

    def prune(self, today):
        first = (today - timedelta(days=RETENTION - 1)).isoformat()
        self.db.execute("DELETE FROM counts WHERE day < ?", (first,))

    def handle_error(self, request, client_address):
        # BaseServer prints the client address and the exception by default.
        pass

    def server_close(self):
        super().server_close()
        self.db.close()


class Intake(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(3)
        super().setup()

    def log_message(self, fmt, *args):
        pass

    def reply(self, status):
        self.close_connection = True
        self.send_response_only(status)
        self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    def send_error(self, code, message=None, explain=None):
        self.reply(code)

    def do_POST(self):
        if self.path != PATH:
            return self.reply(404)
        if self.headers.get("Origin") != self.server.origin:
            return self.reply(403)
        if self.headers.get("Content-Type") != "application/json" or self.headers.get("Transfer-Encoding"):
            return self.reply(415)
        lengths = self.headers.get_all("Content-Length", [])
        if len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,3}", lengths[0]):
            return self.reply(400)
        size = int(lengths[0])
        if size > MAX_BODY:
            return self.reply(413)
        body = self.rfile.read(size)
        today = datetime.now(timezone.utc).date()
        update = parse(body, today) if len(body) == size else None
        if update is None:
            return self.reply(400)
        try:
            with self.server.db:
                self.server.db.execute("""
                    INSERT INTO counts VALUES (?, ?, ?, ?, 1)
                    ON CONFLICT(day, device, operation, outcome) DO UPDATE SET total = total + 1
                """, update)
        except sqlite3.Error:
            return self.reply(503)
        self.reply(204)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--db", required=True)
    cli.add_argument("--origin", required=True)
    cli.add_argument("--port", type=int, default=8766)
    args = cli.parse_args()
    with Counter(("127.0.0.1", args.port), args.db, args.origin) as server:
        last_pruned = None
        while True:
            today = datetime.now(timezone.utc).date()
            if today != last_pruned:
                with server.db:
                    server.prune(today)
                last_pruned = today
            server.handle_request()
