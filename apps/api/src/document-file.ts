import { readImageInfo } from "./image-info";
import { makeThumbnail } from "./photo-thumb";

/** What a document upload really is, decided from its BYTES (never from the file name or the claimed type). */
export type DocumentFile = { contentType: "application/pdf" | "image/jpeg" | "image/png" };
export class DocumentRejected extends Error {
  constructor(readonly code: "empty" | "unsupported" | "broken" | "active_content") { super(code); }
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
