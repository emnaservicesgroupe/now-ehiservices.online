import { inflateSync } from "node:zlib";
import { readImageInfo } from "./image-info";

// A basic built-in safety check for documents an employer sends (contract, visa, work permit). It is NOT a virus scanner:
// it decides the file type from the bytes (never from the name), and blocks PDFs that carry active content
// (scripts, launch actions, embedded files, forms that submit data) or that are encrypted and so cannot be inspected.
// Compressed PDF streams are inflated (with a hard output cap) so hidden names cannot slip through.

export type DocumentType = "application/pdf" | "image/jpeg" | "image/png";
export type DocumentCheck = { contentType: DocumentType; ext: "pdf" | "jpg" | "png"; scan: "passed" | "blocked"; note: string | null };

const ACTIVE = ["JavaScript", "JS", "Launch", "EmbeddedFile", "EmbeddedFiles", "RichMedia", "XFA", "SubmitForm", "ImportData", "GoToE", "Encrypt"];
const MAX_INFLATED = 32 * 1024 * 1024;   // total inflated bytes inspected per file (zip-bomb guard)
const MAX_STREAMS = 2000;

/** PDF names may hide letters as #xx (e.g. /Java#53cript): decode them before matching. */
const decodeNames = (s: string) => s.replace(/#([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));

function activeNameIn(text: string): string | null {
  const decoded = decodeNames(text);
  for (const n of ACTIVE) {
    // A PDF name ends at whitespace or a delimiter.
    if (new RegExp(`/${n}(?=[\\s/<>\\[\\]()%{}]|$)`).test(decoded)) return n;
  }
  return null;
}

function checkPdf(b: Buffer): string | null {
  const raw = b.toString("latin1");
  const direct = activeNameIn(raw);
  if (direct) return direct;
  let budget = MAX_INFLATED;
  let count = 0;
  const re = /stream\r?\n/g;
  for (let m = re.exec(raw); m && count < MAX_STREAMS; m = re.exec(raw)) {
    const start = m.index + m[0].length;
    const end = raw.indexOf("endstream", start);
    if (end < 0) break;
    count++;
    if (budget <= 0) return "too much compressed content to inspect";
    try {
      const out = inflateSync(b.subarray(start, end), { maxOutputLength: Math.min(budget, 8 * 1024 * 1024) });
      budget -= out.length;
      const hit = activeNameIn(out.toString("latin1"));
      if (hit) return hit;
    } catch (e: any) {
      if (e?.code === "ERR_BUFFER_TOO_LARGE") return "too much compressed content to inspect";
      // not a Flate stream (images, plain text): the raw scan above already covered it
    }
    re.lastIndex = end;
  }
  return null;
}

export function checkDocument(b: Buffer): DocumentCheck | null {
  if (b.length >= 5 && b.subarray(0, 5).toString("latin1") === "%PDF-") {
    const hit = checkPdf(b);
    return { contentType: "application/pdf", ext: "pdf", scan: hit ? "blocked" : "passed",
             note: hit ? (hit.includes(" ") ? hit : `active content: /${hit}`) : null };
  }
  const img = readImageInfo(b);
  if (img) return { contentType: img.contentType, ext: img.contentType === "image/png" ? "png" : "jpg", scan: "passed", note: null };
  return null;
}

/** A display name that cannot break a header or a path: no folders, no control characters, the extension the bytes prove. */
export function safeFileName(given: string | undefined, kind: string, ext: string): string {
  const base = (given ?? "").split(/[\\/]/).pop() ?? "";
  const stem = base.replace(/[\u0000-\u001f\u007f"]/g, "").replace(/\.[^.]*$/, "").trim().slice(0, 140);
  return `${stem || kind}.${ext}`;
}
