#!/usr/bin/env sh
# Nightly backup: database dump + immutable original uploads. Keep 14 days. Run from cron on the host.
set -eu
DEST=${BACKUP_DIR:-./backups}/$(date +%Y%m%d_%H%M%S)
mkdir -p "$DEST"
docker compose exec -T db pg_dump -U leadlens -Fc leadlens > "$DEST/leadlens.dump"
docker compose cp api:/data/uploads "$DEST/uploads"
find "${BACKUP_DIR:-./backups}" -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf {} +
echo "Backup written to $DEST"
