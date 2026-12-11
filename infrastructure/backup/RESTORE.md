# Off-site backup and restore

Decision D-06: backups go to **Cloudflare R2** (Backblaze B2 as fallback). Security audit item A10.

## What is backed up

A full PostgreSQL dump once a day. Candidate documents and photos are stored in the database, so the dump includes them.
Each dump is encrypted on the server with `age` to the owner's **public** key before upload. The private key stays
offline with the owner, so neither the server nor the storage provider can read a backup.

## One-time setup (owner)

1. On your own computer: `age-keygen -o globe-bridge-backup.key`. It prints `Public key: age1...`.
   Keep `globe-bridge-backup.key` offline (password manager plus a printed copy). Without it no backup can be restored.
2. In Cloudflare: create an R2 bucket (for example `globe-bridge-backups`) and an R2 API token with
   **Object Read & Write on that bucket only**. Note the account endpoint `https://<account-id>.r2.cloudflarestorage.com`.
3. On the server, in `SECRETS_DIR`, create two files with mode 0600: `backup_s3_key_id` and `backup_s3_secret`.
4. In `deploy.vars` set `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET` and `BACKUP_AGE_RECIPIENT` (the `age1...` key).
5. Start it: `docker compose --env-file /opt/globe-bridge/deploy.vars -f infrastructure/docker/compose.yml --profile backup up -d --build backup`
6. Check the first run: `docker compose ... logs backup` shows `gb-backup: ok globebridge-....dump.age`.

Backblaze B2 instead: same steps with a B2 application key, endpoint `https://s3.<region>.backblazeb2.com`, and
`BACKUP_S3_PROVIDER=Other` in `deploy.vars`.

## Restore drill (do it once before go-live, then every quarter)

On a separate machine or a staging database, never over the live one:

```sh
rclone copy offsite:globe-bridge-backups/postgres/globebridge-<stamp>.dump.age .
age --decrypt -i globe-bridge-backup.key globebridge-<stamp>.dump.age > restore.dump
createdb globebridge_restore
pg_restore --no-owner --dbname=globebridge_restore restore.dump
psql globebridge_restore -c "SELECT count(*) FROM candidates"
shred -u restore.dump
```

A backup has only been proven to work once the restore drill has succeeded.
