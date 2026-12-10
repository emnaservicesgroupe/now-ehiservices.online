/** Identify an uploaded picture from its BYTES (never from the filename or the claimed content type) and read its size.
 *  Only JPEG and PNG are accepted. Returns null for anything else or for a file that is cut short/malformed. */
export type ImageInfo = { contentType: "image/jpeg" | "image/png"; width: number; height: number };

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function readImageInfo(b: Buffer): ImageInfo | null {
  if (b.length >= 24 && b.subarray(0, 8).equals(PNG_SIG)) {
    // First chunk must be IHDR (length 13): width and height are big-endian uint32 at offsets 16 and 20.
    if (b.toString("ascii", 12, 16) !== "IHDR" || b.readUInt32BE(8) !== 13) return null;
    const width = b.readUInt32BE(16), height = b.readUInt32BE(20);
    return width > 0 && height > 0 ? { contentType: "image/png", width, height } : null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    let i = 2;
    while (i + 3 < b.length) {
      if (b[i] !== 0xff) return null;           // lost sync: not a well-formed marker stream
      let marker = b[i + 1]!;
      while (marker === 0xff && i + 2 < b.length) { i++; marker = b[i + 1]!; } // fill bytes
      i += 2;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // markers without a length
      if (i + 1 >= b.length) return null;
      const len = b.readUInt16BE(i);
      if (len < 2) return null;
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        if (i + 7 > b.length) return null;
        const height = b.readUInt16BE(i + 3), width = b.readUInt16BE(i + 5);
        return width > 0 && height > 0 ? { contentType: "image/jpeg", width, height } : null;
      }
      i += len;
    }
  }
  return null;
}
