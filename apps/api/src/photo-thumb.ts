import sharp from "sharp";

// Decoding comes from untrusted uploads: cap the pixel count (decompression bombs) and keep libvips' cache from growing.
sharp.cache(false);
sharp.concurrency(2);

export const THUMB_BOX = { width: 240, height: 320 } as const; // 3:4 portrait, ample for a 64px card avatar even on high-density screens

/** Makes the list thumbnail. Applies the photo's own EXIF orientation (phones store portraits sideways), crops to 3:4 and
 *  re-encodes as a plain JPEG (so EXIF/GPS metadata never leaves the original). Returns null if the file cannot really be decoded. */
export async function makeThumbnail(bytes: Buffer): Promise<Buffer | null> {
  try {
    return await sharp(bytes, { limitInputPixels: 50_000_000, failOn: "error" })
      .rotate()
      .resize({ width: THUMB_BOX.width, height: THUMB_BOX.height, fit: "cover", position: "attention" })
      .flatten({ background: "#ffffff" }) // a transparent PNG must not turn black in a JPEG
      .jpeg({ quality: 78 })
      .toBuffer();
  } catch {
    return null;
  }
}
