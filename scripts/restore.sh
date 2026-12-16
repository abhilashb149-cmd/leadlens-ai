#!/usr/bin/env sh
# Restore from a backup folder: ./scripts/restore.sh backups/20261216_020000
# DESTRUCTIVE: replaces the current database. Stop the api first: docker compose stop api
set -eu
SRC=$1
docker compose exec -T db pg_restore -U leadlens -d leadlens --clean --if-exists < "$SRC/leadlens.dump"
docker compose cp "$SRC/uploads/." api:/data/uploads
echo "Restored from $SRC. Start the api: docker compose start api"
