-- 0007_photo_thumbnails: a small JPEG made once at upload time, so lists and cards never download full-size photos.
-- Nullable only so rows that predate this migration stay valid; every new photo has one.
ALTER TABLE candidate_photos
  ADD COLUMN thumb bytea CHECK (thumb IS NULL OR octet_length(thumb) BETWEEN 1 AND 204800);
