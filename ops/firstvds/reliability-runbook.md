# G-3 / V-194 — first-party reliability counts

Deployment requires owner approval. Install `server/reliability/app.py` at `/opt/chetko-reliability/app.py` and install the matching systemd unit. Run `python3 -B -m unittest discover -s server/reliability -v` from the checkout. The unit runs Python's standard library on loopback port 8766. It creates `/var/lib/chetko-reliability/counts.sqlite3`.

Install `reliability-http.conf` in nginx's HTTP context (for example `/etc/nginx/conf.d/chetko-reliability-http.conf`). Include `reliability-location.conf` in the HTTPS apex virtual host using `/etc/nginx/vhosts-resources/chetko-montazh.ru/`. With the unit started and `nginx -t` green, reload nginx. Check that unauthenticated GET and a POST with an incorrect Origin both return errors with empty bodies. Verify a valid POST through a disposable copy using a separate database. A valid POST to production increments the real counts.

Build the apex site with `KADR_RELIABILITY=1 npm run build` only after the route is ready. This enables a switch only on the RU and EN Privacy pages. Update the service and nginx routes before the client. The v2 endpoint accepts desktop, iphone, ipad and android. Each browser must opt in again, including desktops with a v1 preference. Cached v1 clients receive HTTP 410 and cannot add counts. Existing aggregate rows expire normally. Browser automation is excluded by `navigator.webdriver`. Manual work and physical-device tests should use the candidate site, where counting is disabled even if the build flag is set. Keep any manually tested production browser opted out. Disable collection by removing the nginx location while rebuilding without `KADR_RELIABILITY`; the removed route should then accept no count updates even from cached builds.

The endpoint's proxy discards browser identity headers, disables request and error logs for the location, and applies a global request limit. The service stores 45 UTC start-day cohorts. Its database contains only totals by day, operation, device class and outcome. No public read endpoint. Check any infrastructure request tracing on the VPS before enabling the build. Do not copy the counts database into unrelated access logs or permanent backups.

## Read the denominator

As an authorized operator, query the database on the VPS. This example reports the 14 complete UTC days before today.

```sh
sudo sqlite3 -readonly /var/lib/chetko-reliability/counts.sqlite3 <<'SQL'
.headers on
.mode column
WITH summary AS (
  SELECT device, operation,
    sum(CASE WHEN outcome='started' THEN total ELSE 0 END) AS started,
    sum(CASE WHEN outcome='succeeded' THEN total ELSE 0 END) AS succeeded,
    sum(CASE WHEN outcome='failed' THEN total ELSE 0 END) AS failed,
    sum(CASE WHEN outcome='interrupted' THEN total ELSE 0 END) AS interrupted,
    sum(CASE WHEN outcome='cancelled' THEN total ELSE 0 END) AS cancelled
  FROM counts
  WHERE day >= date('now', '-14 days') AND day < date('now')
  GROUP BY device, operation
)
SELECT *, started-succeeded-failed-interrupted-cancelled AS unobserved,
  round(100.0*succeeded/nullif(started,0),2) AS observed_success_pct
FROM summary;
SQL
```

The denominator is the received start count. Report cancel and interruption separately and keep them in the denominator. The next launch can attribute an interrupted attempt to its original day. Starts or outcomes can be dropped by network loss, consent changes, storage loss or the per-page cap. A start without a terminal receipt stays unobserved, which includes people who never return. A negative remainder indicates inconsistent coverage between starts and outcomes, so do not interpret that cohort as a success rate. There is deliberately no wire identifier, retry or client deduplication at the server, and an unauthenticated sender able to forge Origin can affect totals. Counts represent the opted-in, reachable cohort, pooled across releases. Export success means file generation completed and says nothing about saving to Photos or output quality. These counts alone do not satisfy Z3.
