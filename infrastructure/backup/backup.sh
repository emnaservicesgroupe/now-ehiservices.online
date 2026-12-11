#!/bin/bash
# Globe Bridge off-site backup: a full PostgreSQL dump (candidates, documents, audit trail; documents are stored in the
# database), encrypted on this host with `age` to the owner's PUBLIC key, then uploaded to S3-compatible storage
# (Cloudflare R2 by decision D-06; Backblaze B2 works the same way). The private key that can decrypt it never touches
# the server: the owner keeps it offline. Nothing readable leaves the host.
#
#   gb-backup once    one backup now (also used by the restore drill)
#   gb-backup loop    one backup every BACKUP_INTERVAL_HOURS (default 24), then deletes uploads older than BACKUP_KEEP_DAYS
#
# Settings (environment):            Credentials (mounted files, never environment values):
#   BACKUP_S3_ENDPOINT  https://<account>.r2.cloudflarestorage.com      DATABASE_URL_FILE      owner connection (read all)
#   BACKUP_S3_BUCKET    bucket name                                     BACKUP_S3_KEY_ID_FILE  access key id
#   BACKUP_AGE_RECIPIENT  age1...  (owner's public key)                 BACKUP_S3_SECRET_FILE  secret access key
#   BACKUP_KEEP_DAYS    default 30
set -euo pipefail

need() { [ -n "${!1:-}" ] || { echo "gb-backup: $1 is required" >&2; exit 2; }; }
need BACKUP_S3_ENDPOINT; need BACKUP_S3_BUCKET; need BACKUP_AGE_RECIPIENT
need DATABASE_URL_FILE; need BACKUP_S3_KEY_ID_FILE; need BACKUP_S3_SECRET_FILE
case "$BACKUP_AGE_RECIPIENT" in age1*) ;; *) echo "gb-backup: BACKUP_AGE_RECIPIENT must be an age public key (age1...)" >&2; exit 2;; esac

# rclone reads its remote from the environment; the values come from the mounted files and are not printed.
export RCLONE_CONFIG_OFFSITE_TYPE=s3
export RCLONE_CONFIG_OFFSITE_PROVIDER="${BACKUP_S3_PROVIDER:-Cloudflare}"
export RCLONE_CONFIG_OFFSITE_ENDPOINT="$BACKUP_S3_ENDPOINT"
RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID="$(cat "$BACKUP_S3_KEY_ID_FILE")"; export RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID
RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY="$(cat "$BACKUP_S3_SECRET_FILE")"; export RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY
export RCLONE_CONFIG_OFFSITE_NO_CHECK_BUCKET=true
DEST="offsite:${BACKUP_S3_BUCKET}/postgres"

backup_once() {
  local name stamp
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  name="globebridge-${stamp}.dump.age"
  # pipefail: a failed dump fails the whole pipeline, so a truncated file is never reported as a good backup
  pg_dump --format=custom --no-owner --dbname="$(cat "$DATABASE_URL_FILE")" \
    | age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" \
    | rclone rcat "$DEST/$name"
  local size
  size="$(rclone size --json "$DEST/$name" | sed -E 's/.*"bytes":([0-9]+).*/\1/')"
  [ "${size:-0}" -gt 1024 ] || { echo "gb-backup: uploaded file is too small ($size bytes): treat as FAILED" >&2; return 1; }
  echo "gb-backup: ok $name ($size bytes)"
}

prune() {
  rclone delete --min-age "${BACKUP_KEEP_DAYS:-30}d" "$DEST" && echo "gb-backup: removed backups older than ${BACKUP_KEEP_DAYS:-30} days"
}

case "${1:-once}" in
  once) backup_once ;;
  loop)
    while true; do
      if backup_once; then prune || true; else echo "gb-backup: FAILED at $(date -u +%FT%TZ)" >&2; fi
      sleep $(( ${BACKUP_INTERVAL_HOURS:-24} * 3600 ))
    done ;;
  *) echo "usage: gb-backup once|loop" >&2; exit 2 ;;
esac
