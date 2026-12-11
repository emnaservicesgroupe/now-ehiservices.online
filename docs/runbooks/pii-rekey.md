# Runbook: give passport numbers their own key (security audit A7 / S-06)

**Why:** until now the API encrypted passport numbers with a key derived from `MFA_ENC_KEY`, the same secret that
protects two-factor sign-in. One leaked file would expose both. This moves the passport numbers to their own key.

**Data on the live server is real** (owner, 2026-12-11), so the steps below are written so that nothing can be lost:
a dry run first, a verified backup before any write, one all-or-nothing transaction, and a way back.

Do it in a quiet hour. Expected downtime for the API: a few minutes.

## Before you start

- [ ] An off-site backup from **today** exists and the restore drill has succeeded (`infrastructure/backup/RESTORE.md`).
- [ ] You can reach the server's `SECRETS_DIR` (below: `/opt/globe-bridge/secrets`).

## Steps

1. **Create the new key** (on the server; nothing is printed):
   ```sh
   umask 077; node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" > /opt/globe-bridge/secrets/pii_enc_key
   ```
   Copy this file into the owner's password manager now. Without it the passport numbers cannot be read.
2. **Dry run** (API still running; it only reads):
   ```sh
   docker compose ... run --rm --user root -v /opt/globe-bridge/secrets:/keys:ro migrate sh -c \
     'DATABASE_URL_FILE=/run/secrets/db_owner_url OLD_KEY_FILE=/keys/mfa_enc_key NEW_KEY_FILE=/keys/pii_enc_key node rekey-pii.mjs'
   ```
   It must say `DRY RUN: the old key opens all N passport numbers`. If it reports any error, stop here: nothing changed.
3. **Take a fresh backup:** `docker compose ... --profile backup run --rm backup gb-backup once`, and confirm `gb-backup: ok`.
4. **Stop the API:** `docker compose ... stop api`.
5. **Apply:** the same command as step 2 with `node rekey-pii.mjs --apply`. It must say `N passport numbers moved to the
   new key and verified`. On any error the transaction is rolled back and the old key still works: start the API again
   (step 6 without the extra file) and investigate.
6. **Start the API with the new key:**
   ```sh
   docker compose --env-file /opt/globe-bridge/deploy.vars -f infrastructure/docker/compose.yml \
     -f infrastructure/docker/compose.pii-key.yml up -d api
   ```
   From now on **always** include `-f infrastructure/docker/compose.pii-key.yml`.
7. **Check:** in the CRM, open a candidate with a passport and press "show full number". It must show the number.

## Going back

Stop the API, run `rekey-pii.mjs --apply` with `OLD_KEY_FILE=/keys/pii_enc_key NEW_KEY_FILE=/keys/mfa_enc_key`, then start
the API **without** `compose.pii-key.yml`. Or restore the backup from step 3.

## What the tool guarantees

- Writes nothing unless `--apply` is given.
- Refuses to run if the old key does not open every row, or if a stored hash does not match: nothing is changed.
- Locks the passports table, changes all rows in one transaction, reads them back with the new key before committing.
- Duplicate detection keeps working: every hash is recomputed with the new key.
- Pauses the passport triggers inside the transaction, so verification status, edit times, duplicate reviews and
  expiry dates are not touched. Writes one `pii.rekeyed` audit event.
