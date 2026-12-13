#!/bin/sh
set -e

# Write only the env vars needed by the sync script (not auth secrets).
# crond on Alpine doesn't inherit the environment, so we persist a minimal
# subset — auth/TLS vars are intentionally excluded to limit exposure.
printenv | grep -E '^(ELASTIC_|MYLAR_|COMICVINE_|COVERS_DIR)' > /etc/sync.env
chmod 600 /etc/sync.env

# A sync killed mid-run (e.g. by a container restart) can leave its
# single-flight lock and helper files behind. No sync is running yet, so clear
# them. This is the default lock path from src/data/sync/sync-lock.ts.
rm -f /tmp/comics-sync.lock /tmp/comics-sync.lock.*

# Write crontab
# Hourly fast sync, except at 03:00 when the full sync already does that work
# Nightly full sync with ComicVine enrichment at 03:00
# Both share a single-flight lock: a fast sync skips while another sync runs,
# and the full sync waits up to 30 minutes for one (see docs/HOSTING.md).
# Output goes to PID 1's stdout/stderr so it shows up in `docker logs`.
cat > /etc/crontabs/root << 'EOF'
0 0-2,4-23 * * * { . /etc/sync.env && cd /app && node dist/sync/sync-mylar-to-elastic.mjs; } >> /proc/1/fd/1 2>> /proc/1/fd/2
0 3 * * * { . /etc/sync.env && cd /app && SYNC_ENRICH_COMICVINE=true node dist/sync/sync-mylar-to-elastic.mjs; } >> /proc/1/fd/1 2>> /proc/1/fd/2
EOF

# Start crond in the background (-f would block, we want it backgrounded)
crond -l 2 -L /var/log/crond.log

echo "Cron scheduler started. Sync runs hourly (fast) and nightly at 03:00 (full)."

# Start the Astro server in the foreground (PID 1)
exec node ./dist/server/entry.mjs
