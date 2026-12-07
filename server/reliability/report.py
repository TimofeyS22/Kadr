"""Read the four mobile export/caption cohorts for the last 14 complete UTC days."""
import argparse
from datetime import datetime, timedelta, timezone
from math import sqrt
from pathlib import Path
import sqlite3
from statistics import NormalDist

TARGETS = {"export": .98, "captions": .97}
TERMINAL = ("succeeded", "failed", "cancelled", "interrupted")


def lower_bound(success, started):
    """Lower end of the two-sided Wilson 95% score interval."""
    z = NormalDist().inv_cdf(.975)
    p = success / started
    return (p + z*z/(2*started) - z*sqrt((p*(1-p) + z*z/(4*started))/started)) / (1 + z*z/started)


def report(db, today):
    first = today - timedelta(days=14)
    rows = db.execute("""
        SELECT device, operation, day, outcome, total FROM counts
        WHERE day >= ? AND day < ? AND device IN ('iphone', 'android')
          AND operation IN ('export', 'captions')
    """, (first.isoformat(), today.isoformat()))
    groups = {}
    for device, operation, day, outcome, count in rows:
        groups.setdefault((device, operation), {}).setdefault(day, {})[outcome] = count
    for device in ("iphone", "android"):
        for operation, target in TARGETS.items():
            days = groups.get((device, operation), {})
            totals = {key: sum(day.get(key, 0) for day in days.values())
                      for key in ("started", *TERMINAL)}
            started, success = totals["started"], totals["succeeded"]
            # Excess terminal receipts on one day can be hidden by lost outcomes on another.
            inconsistent = any(sum(day.get(key, 0) for key in TERMINAL) > day.get("started", 0)
                               for day in days.values())
            lower = lower_bound(success, started) if started and not inconsistent else None
            if inconsistent:
                status = "inconsistent"
            elif started < 200:
                status = "insufficient-sample"
            elif success / started < target or lower < .95:
                status = "below-target"
            else:
                status = "meets-count-thresholds"
            yield {"device": device, "operation": operation, **totals,
                   "unobserved": started - sum(totals[key] for key in TERMINAL),
                   "wilson95_lower": lower, "status": status}


if __name__ == "__main__":
    import json
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    args = parser.parse_args()
    today = datetime.now(timezone.utc).date()
    uri = args.database.resolve().as_uri() + "?mode=ro"
    with sqlite3.connect(uri, uri=True) as db:
        print(json.dumps({"start_utc": (today - timedelta(days=14)).isoformat(),
                          "end_utc_exclusive": today.isoformat(), "cohorts": list(report(db, today))}, indent=2))
