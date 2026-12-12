import { readImageInfo } from "./image-info";
import { makeThumbnail } from "./photo-thumb";

/** What a document upload really is, decided from its BYTES (never from the file name or the claimed type). */
export type DocumentFile = { contentType: "application/pdf" | "image/jpeg" | "image/png" };
export class DocumentRejected extends Error {
  constructor(readonly code: "empty" | "unsupported" | "broken" | "active_content" | "encrypted") { super(code); }
}

/** PDF features that can run code or open other files. Passports, CVs and certificates never need them. */
const ACTIVE_PDF = [/\/JavaScript\b/, /\/JS\b/, /\/Launch\b/, /\/EmbeddedFile\b/, /\/RichMedia\b/, /\/XFA\b/, /\/OpenAction\b/, /\/AA\b/];
/** Obfuscated names (/J#61vaScript) are written with #xx escapes; refuse any name that uses them for the keys above. */
const OBFUSCATED_NAME = /\/[A-Za-z]*#[0-9A-Fa-f]{2}/;

export async function inspectDocument(bytes: Buffer): Promise<DocumentFile> {
  if (bytes.length === 0) throw new DocumentRejected("empty");
  if (bytes.subarray(0, 5).toString("latin1") === "%PDF-") {
    // A real PDF ends with %%EOF (a little trailing whitespace is allowed); a cut-off upload does not.
    if (!bytes.subarray(Math.max(0, bytes.length - 1024)).toString("latin1").includes("%%EOF")) throw new DocumentRejected("broken");
    const text = bytes.toString("latin1");
    if (ACTIVE_PDF.some((re) => re.test(text)) || OBFUSCATED_NAME.test(text)) throw new DocumentRejected("active_content");
    // An encrypted PDF hides its own contents from the checks above, so it cannot be vouched for. Ask for a plain copy instead.
    if (/\/Encrypt\b/.test(text)) throw new DocumentRejected("encrypted");
    return { contentType: "application/pdf" };
  }
  const img = readImageInfo(bytes);
  if (!img) throw new DocumentRejected("unsupported");
  if (!(await makeThumbnail(bytes))) throw new DocumentRejected("broken"); // the header parses but the picture does not decode
  return { contentType: img.contentType };
}

/** A file name safe to store and to send back: no path, no control characters, no quotes, at most 200 characters. */
export function cleanFileName(raw: string | undefined, fallback: string): string {
  const base = (raw ?? "").split(/[\\/]/).pop() ?? "";
  const cleaned = base.normalize("NFC").replace(/[\u0000-\u001f\u007f"<>:*?|;]/g, "").replace(/^\.+/, "").trim().slice(0, 200);
  return cleaned || fallback;
}

/**
 * What can honestly be said about a PDF that is meant to be a scan, from its bytes alone. It never claims more than that:
 *  - `scanner_source_unverified` is ALWAYS present. A PDF's own metadata (Producer, Creator) is written by whatever made the file and
 *    proves nothing about a scanner, so it is shown to the reviewer as information, never as evidence.
 *  - `pages` is counted from page objects; PDFs that pack their objects into compressed streams cannot be counted this way, then `pages`
 *    is null and the flag `pages_unknown` says so rather than guessing.
 *  - `no_image_detected`: a scan is a picture of paper. A PDF with no image in it was probably typed or exported, not scanned.
 *    The same limit applies: an image hidden in a compressed stream is not seen, so this is a flag for a person to look at, never a refusal.
 */
export type PdfQuality = { pages: number | null; hasImage: boolean; producer: string | null; flags: string[] };

export function assessPdf(bytes: Buffer): PdfQuality {
  const text = bytes.toString("latin1");
  const pageObjects = text.match(/\/Type\s*\/Page(?![A-Za-z])/g);
  const pages = pageObjects ? pageObjects.length : null;
  const hasImage = /\/Subtype\s*\/Image\b/.test(text);
  const producerMatch = /\/Producer\s*\(([^)]{1,120})\)/.exec(text);
  const producer = producerMatch ? producerMatch[1]!.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, 120) || null : null;
  const flags = ["scanner_source_unverified"];
  if (pages === null) flags.push("pages_unknown");
  if (!hasImage) flags.push("no_image_detected");
  return { pages, hasImage, producer, flags };
}

/** A passport scan is a few pages at most (data page, visa pages, covers). More than this is a different document or a whole file. */
export const PASSPORT_MAX_PAGES = 6;
