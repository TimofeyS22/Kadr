import sqlite3
import unittest
from datetime import date

from report import report


class ReportTest(unittest.TestCase):
    def test_mobile_cohorts_and_daily_consistency(self):
        with sqlite3.connect(":memory:") as db:
            db.execute("CREATE TABLE counts (device, operation, day, outcome, total)")
            db.executemany("INSERT INTO counts VALUES (?, ?, ?, ?, ?)", [
                ("iphone", "export", "2026-12-01", "started", 200),
                ("iphone", "export", "2026-12-01", "succeeded", 198),
                ("iphone", "export", "2026-12-01", "cancelled", 1),
                ("iphone", "captions", "2026-12-02", "started", 201),
                ("iphone", "captions", "2026-12-01", "succeeded", 200),
                ("android", "export", "2026-12-01", "started", 200),
                ("android", "export", "2026-12-01", "succeeded", 193),
                ("android", "captions", "2026-12-07", "started", 500),
                ("android", "captions", "2026-11-22", "started", 500),
            ])
            a, b, c, d = report(db, date(2026, 12, 7))
        self.assertEqual(a["status"], "meets-count-thresholds")
        self.assertAlmostEqual(a["wilson95_lower"], .964278, places=5)
        self.assertEqual(a["unobserved"], 1)
        self.assertEqual(b["status"], "inconsistent")
        self.assertIsNone(b["wilson95_lower"])
        self.assertEqual(c["status"], "below-target")
        self.assertEqual((d["started"], d["status"]), (0, "insufficient-sample"))
