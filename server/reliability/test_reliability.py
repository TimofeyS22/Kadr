from contextlib import redirect_stderr
from datetime import datetime, timedelta, timezone
from http.client import HTTPConnection
from io import StringIO
import json
from pathlib import Path
from queue import Queue
import sqlite3
from tempfile import TemporaryDirectory
from threading import Thread
import unittest

from app import Counter, PATH, RETENTION, parse

ORIGIN = "https://chetko-montazh.ru"


class ReliabilityTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.database = Path(directory.name) / "counts.sqlite"
        self.today = datetime.now(timezone.utc).date()
        self.event = dict(day=self.today.isoformat(), operation="export", device="desktop", outcome="started")
        self.info = Queue()
        self.log = StringIO()
        stderr = redirect_stderr(self.log)
        stderr.__enter__()
        self.addCleanup(stderr.__exit__, None, None, None)
        worker = Thread(target=self.run_server, daemon=True)
        worker.start()
        self.server = self.info.get(timeout=5)
        self.addCleanup(worker.join, 5)
        self.addCleanup(self.server.shutdown)

    def run_server(self):
        with Counter(("127.0.0.1", 0), self.database, ORIGIN) as server:
            self.info.put(server)
            server.serve_forever(poll_interval=0.01)

    def post(self, event=None, origin=ORIGIN, **headers):
        conn = HTTPConnection(*self.server.server_address, timeout=3)
        headers = {"Content-Type": "application/json", "Origin": origin, **headers}
        body = event if isinstance(event, bytes) else json.dumps(self.event if event is None else event).encode()
        try:
            conn.request("POST", PATH, body, headers)
            response = conn.getresponse()
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            self.assertEqual(response.read(), b"")
            return response.status
        finally:
            conn.close()

    def test_sums_counts_and_never_stores_submitted_headers(self):
        for outcome in ("started", "started", "failed", "interrupted"):
            self.assertEqual(self.post(dict(self.event, outcome=outcome), Cookie="private-marker"), 204)
        with sqlite3.connect(self.database) as db:
            rows = db.execute("SELECT outcome,total FROM counts ORDER BY outcome").fetchall()
        self.assertEqual(rows, [("failed", 1), ("interrupted", 1), ("started", 2)])
        self.assertNotIn(b"private-marker", self.database.read_bytes())
        self.assertEqual(self.log.getvalue(), "")

    def test_device_cohorts_are_separate_and_legacy_clients_are_rejected(self):
        for device in ("desktop", "iphone", "ipad", "android"):
            for outcome in ("started", "failed"):
                self.assertEqual(self.post(dict(self.event, device=device, outcome=outcome)), 204)
        with sqlite3.connect(self.database) as db:
            rows = db.execute("SELECT device, SUM(total) FROM counts GROUP BY device").fetchall()
        self.assertEqual(dict(rows), {"desktop": 2, "iphone": 2, "ipad": 2, "android": 2})
        conn = HTTPConnection(*self.server.server_address, timeout=3)
        try:
            conn.request("POST", "/api/reliability/v1/count", json.dumps(self.event),
                         {"Origin": ORIGIN, "Content-Type": "application/json"})
            self.assertEqual(conn.getresponse().status, 404)
        finally:
            conn.close()
        self.assertEqual(self.log.getvalue(), "")

    def test_rejects_extra_duplicate_malformed_out_of_vocab_and_cross_origin_data(self):
        samples = [
            dict(self.event, text="private.mp4"), dict(self.event, day="2026-02-31"),
            dict(self.event, device="unknown"), dict(self.event, device=["iphone"]),
            dict(self.event, device="iPhone 15"), dict(self.event, operation="private"),
            dict(self.event, outcome="private"), dict(self.event, operation="import", outcome="cancelled"),
            dict(self.event, day=(self.today + timedelta(days=1)).isoformat()),
            dict(self.event, day=(self.today - timedelta(days=RETENTION)).isoformat()),
            json.dumps(self.event).encode()[:-1] + b', "device": "ipad"}', b'{', b'\xff',
        ]
        for body in samples:
            self.assertEqual(self.post(body), 400, body)
        self.assertEqual(self.post(b"x" * 129), 413)
        self.assertEqual(self.post(origin="https://another.example"), 403)
        self.assertEqual(self.post(**{"Content-Type": "text/plain"}), 415)
        with sqlite3.connect(self.database) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM counts").fetchone(), (0,))
        self.assertEqual(self.log.getvalue(), "")

    def test_preserves_start_cohort_in_retention_window_and_prunes_expired_rows(self):
        earliest = (self.today - timedelta(days=RETENTION - 1)).isoformat()
        expired = (self.today - timedelta(days=RETENTION)).isoformat()
        body = json.dumps(dict(self.event, day=earliest, outcome="interrupted")).encode()
        self.assertEqual(parse(body, self.today), (earliest, "desktop", "export", "interrupted"))
        with Counter(("127.0.0.1", 0), self.database, ORIGIN) as counter:
            with counter.db:
                counter.db.executemany("INSERT INTO counts VALUES (?, 'desktop', 'export', 'started', 1)", [(earliest,), (expired,)])
                counter.prune(self.today)
            self.assertEqual(counter.db.execute("SELECT day FROM counts").fetchall(), [(earliest,)])


if __name__ == "__main__":
    unittest.main()
