import { inflateSync } from "node:zlib";

// The ONE check for active content in uploaded PDFs (candidate documents today; employer documents once that work is
// rebased onto it). Security audit S-03: the earlier candidate check only read the raw bytes, so a /JavaScript action
// hidden inside a compressed (Flate) stream or object stream went through. This version also inflates every Flate
// stream, with hard caps so a "zip bomb" cannot exhaust memory, and decodes #xx escapes in PDF names (/Java#53cript).
// It is not a virus scanner: it refuses PDF features that can run code, open other files or send data, which
// passports, CVs, certificates, contracts and visas never need.

/** PDF names that can run code, open or embed other files, submit data, or (Encrypt) hide content from this check. */
const ACTIVE = [
  "JavaScript", "JS", "Launch", "OpenAction", "AA", "EmbeddedFile", "EmbeddedFiles", "RichMedia", "XFA",
  "SubmitForm", "ImportData", "GoToE", "Encrypt",
];
const MAX_INFLATED = 32 * 1024 * 1024; // total inflated bytes inspected per file
const MAX_STREAM_OUT = 8 * 1024 * 1024; // inflated bytes per stream
const MAX_STREAMS = 4000;

/** PDF names may hide letters as #xx (e.g. /Java#53cript): decode them before matching. */
const decodeNames = (s: string) => s.replace(/#([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
/** A PDF name ends at whitespace, a delimiter or the end of the text. */
const NAME_RE = new RegExp(`/(${ACTIVE.join("|")})(?=[\\s/<>\\[\\]()%{}]|$)`);

function activeNameIn(text: string): string | null {
  return NAME_RE.exec(decodeNames(text))?.[1] ?? null;
}

/**
 * Returns why the PDF is refused (the active name found, or that it could not be inspected), or null when it is clean.
 */
export function findPdfActiveContent(bytes: Buffer): string | null {
  const raw = bytes.toString("latin1");
  const direct = activeNameIn(raw);
  if (direct) return `active content: /${direct}`;
  let budget = MAX_INFLATED;
  let count = 0;
  const re = /stream\r?\n/g;
  for (let m = re.exec(raw); m; m = re.exec(raw)) {
    const start = m.index + m[0].length;
    const end = raw.indexOf("endstream", start);
    if (end < 0) break;
    if (++count > MAX_STREAMS || budget <= 0) return "too much compressed content to inspect";
    try {
      const out = inflateSync(bytes.subarray(start, end), { maxOutputLength: Math.min(budget, MAX_STREAM_OUT) });
      budget -= out.length;
      const hit = activeNameIn(out.toString("latin1"));
      if (hit) return `active content: /${hit}`;
    } catch (e: any) {
      if (e?.code === "ERR_BUFFER_TOO_LARGE") return "too much compressed content to inspect";
      // not a Flate stream (JPEG pictures, plain text): the raw scan above already covered its bytes
    }
    re.lastIndex = end;
  }
  return null;
}
