import { readImageInfo } from "./image-info";
import { findPdfActiveContent } from "./pdf-active-content";

// A basic built-in safety check for documents an employer sends (contract, visa, work permit). It is NOT a virus scanner:
// it decides the file type from the bytes (never from the name), and blocks PDFs that carry active content. The PDF part
// is the shared check in pdf-active-content.ts (security audit S-03), the same one candidate documents use.

export type DocumentType = "application/pdf" | "image/jpeg" | "image/png";
export type DocumentCheck = { contentType: DocumentType; ext: "pdf" | "jpg" | "png"; scan: "passed" | "blocked"; note: string | null };

export function checkDocument(b: Buffer): DocumentCheck | null {
  if (b.length >= 5 && b.subarray(0, 5).toString("latin1") === "%PDF-") {
    const hit = findPdfActiveContent(b);
    return { contentType: "application/pdf", ext: "pdf", scan: hit ? "blocked" : "passed", note: hit };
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
