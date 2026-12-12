import { spawn, execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";

// Local OCR. The engine runs ON THIS COMPUTER (Tesseract and, for PDFs, Poppler's pdftoppm): the document never leaves it, nothing is sent to
// any provider, and nothing is stored: the bytes are processed in memory (a PDF needs a private temporary folder for the converter, which is
// deleted straight afterwards). No shell is ever involved: the programs are started with fixed argument lists.
//
// What OCR is trusted for is decided by the callers: a passport zone is accepted only if every printed check digit agrees (see mrz.ts);
// free text (a birth certificate, an ID card) is shown to a person as "read by the machine, unverified" and never written into a file.

export class OcrUnavailable extends Error {
  constructor(readonly what: "engine" | "pdf_converter") { super(what); }
}

export interface OcrEngine {
  readonly name: string;
  available(): Promise<boolean>;
  recognise(image: Buffer, o: { langs: string; psm: 3 | 4 | 6 | 7 | 11; whitelist?: string }): Promise<string>;
}

const MAX_TEXT = 200_000;

/** Runs a program with a fixed argument list, a time limit and a cap on what it may print. */
function run(bin: string, args: string[], input?: Buffer, timeoutMs = 45_000): Promise<{ out: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: [input ? "pipe" : "ignore", "pipe", "ignore"] });
    let out = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout!.on("data", (d: Buffer) => { if (out.length < MAX_TEXT) out += d.toString("utf8"); });
    child.on("error", (e: NodeJS.ErrnoException) => { clearTimeout(timer); reject(e.code === "ENOENT" ? new OcrUnavailable("engine") : e); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ out, code }); });
    if (input) { child.stdin!.on("error", () => undefined); child.stdin!.end(input); }
  });
}

export class TesseractEngine implements OcrEngine {
  name = "tesseract";
  constructor(private readonly bin: string = "tesseract") {}

  async available(): Promise<boolean> {
    try {
      const r = await run(this.bin, ["--version"], undefined, 10_000);
      if (r.code === 0 || r.out) { const v = /tesseract\s+([\d.]+)/i.exec(r.out); if (v) this.name = `tesseract ${v[1]}`; return true; }
      return false;
    } catch { return false; }
  }

  async recognise(image: Buffer, o: { langs: string; psm: 3 | 4 | 6 | 7 | 11; whitelist?: string }): Promise<string> {
    if (!/^[a-z+_]{3,40}$/.test(o.langs)) throw new Error("bad language list");
    const args = ["stdin", "stdout", "-l", o.langs, "--psm", String(o.psm)];
    if (o.whitelist) args.push("-c", `tessedit_char_whitelist=${o.whitelist}`);
    return (await run(this.bin, args, image)).out;
  }
}

/** First pages of a PDF as PNG images, using pdftoppm. The input goes to a private temporary folder that is removed afterwards. */
export async function pdfPages(pdf: Buffer, pages = 2, bin = "pdftoppm"): Promise<Buffer[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "gb-ocr-"));
  try {
    await writeFile(path.join(dir, "in.pdf"), pdf, { mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      execFile(bin, ["-r", "250", "-png", "-f", "1", "-l", String(pages), path.join(dir, "in.pdf"), path.join(dir, "page")], { timeout: 60_000 }, (err) => {
        if (err && (err as NodeJS.ErrnoException).code === "ENOENT") reject(new OcrUnavailable("pdf_converter")); else if (err) reject(err); else resolve();
      });
    });
    const files = (await readdir(dir)).filter((f) => f.startsWith("page") && f.endsWith(".png")).sort();
    return Promise.all(files.map((f) => readFile(path.join(dir, f))));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A clean greyscale copy that OCR reads better: upright (EXIF), normalised contrast, wide enough for small print. */
export async function prepare(image: Buffer, o: { cropBottom?: number } = {}): Promise<Buffer> {
  let img = sharp(image, { failOn: "none" }).rotate().greyscale().normalise();
  const meta = await img.metadata();
  const w = meta.width ?? 0, h = meta.height ?? 0;
  if (o.cropBottom && w && h) {
    const top = Math.floor(h * (1 - o.cropBottom));
    img = sharp(await img.extract({ left: 0, top, width: w, height: h - top }).png().toBuffer()).greyscale();
  }
  const cur = (await img.metadata()).width ?? w;
  if (cur && cur < 1800) img = img.resize({ width: 2000, kernel: "lanczos3" });
  return img.sharpen().png().toBuffer();
}

const MRZ_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<";

/** OCR text that may hold a passport zone: the bottom of each page is tried at several heights, with the zone's own alphabet. */
export async function readZoneText(engine: OcrEngine, pages: Buffer[]): Promise<string[]> {
  const out: string[] = [];
  for (const page of pages) {
    for (const crop of [0.22, 0.32, 0.45]) {
      out.push(await engine.recognise(await prepare(page, { cropBottom: crop }), { langs: "eng", psm: 6, whitelist: MRZ_CHARS }));
    }
  }
  return out;
}

/**
 * Plain text of a document in Arabic and English, line by line, for a person to read. Never treated as verified.
 * Two page-segmentation modes are run and their lines merged: in tests on a synthetic Arabic and English certificate each mode alone
 * missed lines the other found. Arabic reading is the weaker half: expect missed or garbled lines, and handwriting is not readable.
 */
export async function readText(engine: OcrEngine, pages: Buffer[], langs = "ara+eng"): Promise<string[][]> {
  const clean = (l: string) => l.replace(/[\u200e\u200f\u202a-\u202e]/g, "").replace(/\s+/g, " ").trim();
  const result: string[][] = [];
  for (const page of pages) {
    const image = await prepare(page);
    const seen = new Set<string>();
    const lines: string[] = [];
    for (const psm of [6, 11] as const) {
      for (const raw of (await engine.recognise(image, { langs, psm })).split("\n")) {
        const l = clean(raw);
        if (l.length > 0 && !seen.has(l)) { seen.add(l); lines.push(l); }
      }
    }
    result.push(lines.slice(0, 400));
  }
  return result;
}
