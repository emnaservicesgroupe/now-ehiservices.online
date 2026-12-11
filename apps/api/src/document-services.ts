import { createHash } from "node:crypto";
import net from "node:net";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

// Two services documents depend on, both optional and swappable (owner decision D-43, docs/10):
//  - a virus scanner (ClamAV through its clamd network protocol),
//  - a private file store (any S3-compatible bucket; Cloudflare R2 in production).
// Without them documents still work: no scan result is recorded and the bytes stay in PostgreSQL.

// ---------------------------------------------------------------------------------------------------- virus scanning

export type ScanResult = { status: "clean"; engine: string } | { status: "infected"; engine: string; signature: string };
export interface Scanner { readonly engine: string; scan(bytes: Buffer): Promise<ScanResult> }
/** The scanner could not give an answer (down, timed out, refused the file). The upload is refused, never waved through. */
export class ScannerUnavailable extends Error {
  constructor(message: string) { super(message); this.name = "ScannerUnavailable"; }
}

const CHUNK = 64 * 1024;

/** ClamAV's INSTREAM protocol: "zINSTREAM\0", then the file as <4-byte big-endian length><bytes> chunks, then a zero length.
 *  The answer is "stream: OK", "stream: <signature> FOUND" or "... ERROR", ending with a NUL. */
export function clamdScanner(opts: { host: string; port: number; timeoutMs?: number }): Scanner {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  return {
    engine: "clamav",
    scan(bytes) {
      return new Promise<ScanResult>((resolve, reject) => {
        const socket = net.connect({ host: opts.host, port: opts.port });
        let answer = "";
        let settled = false;
        const done = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(timer); socket.destroy(); fn(); } };
        const timer = setTimeout(() => done(() => reject(new ScannerUnavailable("the scanner did not answer in time"))), timeoutMs);
        socket.on("error", (e) => done(() => reject(new ScannerUnavailable(`the scanner is not reachable (${(e as NodeJS.ErrnoException).code ?? e.message})`))));
        socket.on("close", () => done(() => reject(new ScannerUnavailable("the scanner closed the connection without an answer"))));
        socket.on("data", (d) => {
          answer += d.toString("utf8");
          if (!answer.includes("\0")) return;
          const line = answer.slice(0, answer.indexOf("\0")).trim();
          const found = /^stream: (.+) FOUND$/.exec(line);
          if (line === "stream: OK") done(() => resolve({ status: "clean", engine: "clamav" }));
          else if (found) done(() => resolve({ status: "infected", engine: "clamav", signature: found[1]!.slice(0, 120) }));
          else done(() => reject(new ScannerUnavailable(`the scanner refused the file (${line.slice(0, 80)})`)));
        });
        socket.on("connect", () => {
          socket.write("zINSTREAM\0");
          for (let i = 0; i < bytes.length; i += CHUNK) {
            const part = bytes.subarray(i, i + CHUNK);
            const len = Buffer.alloc(4); len.writeUInt32BE(part.length);
            socket.write(len); socket.write(part);
          }
          socket.write(Buffer.alloc(4)); // zero-length chunk = end of stream
        });
      });
    },
  };
}

/** The industry-standard harmless test string every antivirus recognises (not a virus). */
// Written in two pieces so antivirus products do not flag this source file itself.
export const EICAR = ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$", "EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"].join("");

/** A stand-in for development and tests only: flags the EICAR test string and nothing else. NEVER a replacement for ClamAV. */
export const standInScanner: Scanner = {
  engine: "dev-stand-in",
  async scan(bytes) {
    return bytes.includes(Buffer.from(EICAR, "latin1")) ? { status: "infected", engine: "dev-stand-in", signature: "Eicar-Test-Signature" } : { status: "clean", engine: "dev-stand-in" };
  },
};

// ------------------------------------------------------------------------------------------------------ file storage

export interface FileStore {
  put(key: string, bytes: Buffer, contentType: string): Promise<void>;
  /** Throws when the object is missing or unreachable. */
  get(key: string): Promise<Buffer>;
  remove(key: string): Promise<void>;
}
export class StoreUnavailable extends Error {
  constructor(message: string) { super(message); this.name = "StoreUnavailable"; }
}

export type S3Config = { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string; region?: string; forcePathStyle?: boolean };

/** Private S3-compatible bucket (Cloudflare R2, Backblaze B2, MinIO…). The API reads and writes the objects itself, so the
 *  bucket never needs to be public and every download passes through the same permission check and audit record. */
export function s3FileStore(cfg: S3Config): FileStore {
  const client = new S3Client({
    endpoint: cfg.endpoint, region: cfg.region ?? "auto", forcePathStyle: cfg.forcePathStyle ?? true,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    // R2 and most S3 look-alikes do not take the newer default checksum trailers.
    requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED", maxAttempts: 3,
  });
  const wrap = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
    try { return await fn(); } catch (e) { throw new StoreUnavailable(`file store ${what} failed (${(e as { name?: string }).name ?? "error"})`); }
  };
  return {
    put: (key, bytes, contentType) => wrap("write", async () => { await client.send(new PutObjectCommand({ Bucket: cfg.bucket, Key: key, Body: bytes, ContentType: contentType, ContentLength: bytes.length })); }),
    get: (key) => wrap("read", async () => {
      const r = await client.send(new GetObjectCommand({ Bucket: cfg.bucket, Key: key }));
      if (!r.Body) throw new Error("empty");
      return Buffer.from(await r.Body.transformToByteArray());
    }),
    remove: (key) => wrap("delete", async () => { await client.send(new DeleteObjectCommand({ Bucket: cfg.bucket, Key: key })); }),
  };
}

export const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
