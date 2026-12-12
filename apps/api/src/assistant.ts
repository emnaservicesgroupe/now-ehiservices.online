import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { normalizeDigits, parseFlexibleDate } from "@globe-bridge/normalize";
import { icaoToIso2, parseMrzFromOcrText, type MrzResult } from "@globe-bridge/workflows";
import { HttpError } from "./errors";
import { cleanFileName, DocumentRejected, inspectDocument } from "./document-file";
import { OcrUnavailable, pdfPages, readText, readZoneText, TesseractEngine, type OcrEngine } from "./ocr";
import { parentLabels } from "./intake";
import { todayIn } from "./age";
import type { AuthContext } from "./auth";

/**
 * The candidate assistant: a person drops a passport, a birth certificate, a CV or a photo (and types an e-mail, a phone number and the
 * profession); the assistant reads what it can and hands back a DRAFT. It creates nothing and stores nothing: the person looks at the
 * draft, corrects it, and the screen then creates the candidate through the ordinary, permission-checked routes.
 *
 * Who reads the file is a seam (`DocumentReader`). The only reader in this build is LOCAL: Tesseract and Poppler on this computer, so a
 * passport or a certificate never leaves it. A model from OpenAI, Anthropic or Google would be another `DocumentReader`; it is NOT
 * connected, and it must not be switched on without the owner's key, the owner's decision and the candidate's consent to send the
 * document to a third party (docs/delivery/OWNER_APPROVAL_REQUIRED.md).
 *
 * Trust, as everywhere in this project: a value that a printed check digit confirms is "checked"; everything else a machine read from a
 * picture is "unverified" and the screen says so. Nothing here is ever written without a person looking at it first.
 */

export type FileKind = "passport" | "birth_certificate" | "cv" | "photo" | "document";
export type Trust = "checked" | "unverified";
export type HintField = "givenNames" | "familyName" | "sex" | "dateOfBirth" | "nationality" | "passportNumber" | "passportExpiry" | "passportCountry" | "profession";
export interface Hint { field: HintField; value: string; trust: Trust; source: "passport_zone" | "printed_label" | "text_pattern" }
export interface Reading {
  kind: FileKind;
  engine: string;
  /** True only when every printed check digit of a passport zone agreed. */
  verified: boolean;
  hints: Hint[];
  parents: Array<{ who: "father" | "mother"; value: string }>;
  emails: string[];
  phones: string[];
  /** Plain codes the screen turns into sentences ("mrz.checks_failed", "ocr.no_text"). */
  problems: string[];
}
export type ReadableFile = { bytes: Buffer; contentType: "application/pdf" | "image/jpeg" | "image/png" };
export interface DocumentReader { readonly name: string; read(file: ReadableFile): Promise<Reading> }

const BIRTH_CERT = /birth\s+certificate|certificate\s+of\s+birth|acte\s+de\s+naissance|extrait\s+d.acte|شهادة\s*(?:ال)?ميلاد|عقد\s*ازدياد|akti?\s+i\s+lindjes|certifikat[eë]\s+e\s+lindjes/i;
const CV_WORDS = /curriculum\s+vitae|r[eé]sum[eé]|work\s+experience|professional\s+experience|employment\s+history|السيرة\s*الذاتية|الخبرات?\s*المهنية/i;
const PROFESSION_LABEL = /^(?:profession|occupation|job\s*title|position|المهنة|الوظيفة|profesioni)\s*[:：\-–]\s*(.{2,80})$/i;
const BIRTH_WORD = /birth|born|naissance|ميلاد|lindj/i;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi;
const PHONE = /(?:\+|00)\s?\d[\d\s().-]{6,18}\d/g;
const DATE_IN_TEXT = /\b\d{1,2}\s*[/.\-]\s*\d{1,2}\s*[/.\-]\s*\d{4}\b/g;

/** "SAMIR BEN-ALI" → "Samir Ben-Ali": the passport zone is all capitals, a file name is not. */
export const titleName = (s: string) => s.toLowerCase().replace(/(^|[\s\-'’])(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase());

/** The e-mail addresses and the international-format phone numbers found in some text. Local-format numbers are not guessed at. */
export function contactsIn(lines: string[]): { emails: string[]; phones: string[] } {
  const emails = new Set<string>(), phones = new Set<string>();
  for (const raw of lines) {
    const line = normalizeDigits(raw);
    for (const m of line.matchAll(EMAIL)) emails.add(m[0].toLowerCase());
    for (const m of line.matchAll(PHONE)) {
      const digits = m[0].replace(/[^\d]/g, "").replace(/^00/, "");
      if (digits.length >= 8 && digits.length <= 15) phones.add(`+${digits}`);
    }
  }
  return { emails: [...emails].slice(0, 3), phones: [...phones].slice(0, 3) };
}

/** What the zone of a passport says, as hints. A value is "checked" only when the digit printed for it agrees. */
function passportHints(r: MrzResult): { hints: Hint[]; problems: string[] } {
  const f = r.fields!;
  const hints: Hint[] = [];
  const problems: string[] = [];
  const add = (field: HintField, value: string | null | undefined, ok: boolean) => { if (value) hints.push({ field, value, trust: ok ? "checked" : "unverified", source: "passport_zone" }); };
  const composite = r.checks.composite === "ok";
  add("familyName", titleName(f.surname), false); // names have no check digit of their own
  add("givenNames", titleName(f.givenNames), false);
  add("sex", f.sex === "unknown" ? null : f.sex, composite);
  if (r.checks.dateOfBirth === "ok") add("dateOfBirth", f.dateOfBirth, true); else problems.push("mrz.birth_date_unconfirmed");
  if (r.checks.expiryDate === "ok") add("passportExpiry", f.expiryDate, true); else problems.push("mrz.expiry_unconfirmed");
  if (r.checks.passportNumber === "ok") add("passportNumber", f.passportNumber, true); else problems.push("mrz.number_unconfirmed");
  add("nationality", icaoToIso2(f.nationality), composite);
  add("passportCountry", icaoToIso2(f.issuingState), composite);
  if (!r.ok) problems.push("mrz.checks_failed");
  return { hints, problems };
}

/** The reader that runs on this computer. */
export class LocalDocumentReader implements DocumentReader {
  constructor(private readonly ocr: OcrEngine) {}
  get name() { return this.ocr.name; }

  async read(file: ReadableFile): Promise<Reading> {
    if (!(await this.ocr.available())) throw new OcrUnavailable("engine");
    const pages = file.contentType === "application/pdf" ? await pdfPages(file.bytes, 3) : [file.bytes];
    const today = todayIso();

    // 1. A passport: its two printed lines, accepted field by field only where the check digits agree.
    let zone: MrzResult | null = null;
    for (const text of await readZoneText(this.ocr, pages)) {
      const r = parseMrzFromOcrText(text, today);
      if (r?.ok) { zone = r; break; }
      zone ??= r;
    }
    if (zone?.fields) {
      const { hints, problems } = passportHints(zone);
      return { kind: "passport", engine: this.name, verified: zone.ok, hints, parents: [], emails: [], phones: [], problems };
    }

    // 2. Anything else: the text as the machine read it. It is a hint for a person, never a fact.
    const lines = (await readText(this.ocr, pages)).flat().map((l) => l.trim()).filter(Boolean);
    // A line counts as writing only when it holds a real word (three letters in a row). Digits and scraps such as "2211111111" or "Ae" are
    // what a plain picture gives the engine, so they must not turn a person's photo into a "document".
    const substantial = lines.filter((l) => /\p{L}{3,}/u.test(l)).length;
    const text = lines.join("\n");
    const { emails, phones } = contactsIn(lines);
    const hints: Hint[] = [];
    const problems: string[] = [];

    for (const l of lines) {
      const p = PROFESSION_LABEL.exec(l);
      if (p) { hints.push({ field: "profession", value: p[1]!.trim(), trust: "unverified", source: "printed_label" }); break; }
    }

    let kind: FileKind;
    if (BIRTH_CERT.test(text)) {
      kind = "birth_certificate";
      // A date on a line that talks about birth. Two different dates on such lines = no hint (that would be a guess).
      const dates = new Set<string>();
      for (const l of lines.filter((x) => BIRTH_WORD.test(x))) for (const m of normalizeDigits(l).matchAll(DATE_IN_TEXT)) { const d = parseFlexibleDate(m[0]); if (d) dates.add(d); }
      if (dates.size === 1) hints.push({ field: "dateOfBirth", value: [...dates][0]!, trust: "unverified", source: "printed_label" });
      else if (dates.size > 1) problems.push("text.birth_date_ambiguous");
    } else if (CV_WORDS.test(text) || lines.some((l) => /^\s*CV\s*$/i.test(l))) {
      kind = "cv";
    } else if (file.contentType !== "application/pdf" && substantial < 3) {
      kind = "photo"; // a picture with no readable text: most likely the person's photo
    } else {
      kind = "document";
    }
    if (kind !== "photo" && substantial === 0) problems.push("ocr.no_text");
    return { kind, engine: this.name, verified: false, hints, parents: kind === "birth_certificate" ? parentLabels(lines).map(({ who, value }) => ({ who, value })) : [], emails, phones, problems };
  }
}

const todayIso = () => todayIn("Europe/Tirane");
const MAX = 10 * 1024 * 1024;

export function registerAssistantRoutes(
  app: FastifyInstance,
  deps: { appPool: Pool; authPool: Pool; ocr?: OcrEngine; reader?: DocumentReader },
  guard: (req: any) => AuthContext,
) {
  const reader = deps.reader ?? new LocalDocumentReader(deps.ocr ?? new TesseractEngine());
  if (!app.hasContentTypeParser("application/octet-stream")) app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, b, done) => done(null, b));

  /** The assistant is for people who may add candidates; the owner always may. The creation itself is checked again by the database. */
  const mayCreate = async (ctx: AuthContext) => {
    if (ctx.isOwner) return true;
    const r = await deps.authPool.query(
      "SELECT 1 FROM scope_grants WHERE user_id=$1 AND permission='candidate:create' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) LIMIT 1", [ctx.userId]);
    return (r.rowCount ?? 0) > 0;
  };

  app.get("/api/v1/assistant/status", async (req, reply) => {
    const ctx = guard(req);
    if (!(await mayCreate(ctx))) throw new HttpError(403, "auth.forbidden", "You do not have permission to add candidates.");
    return reply.header("cache-control", "no-store").send({
      reader: "local", engine: reader.name, ocrAvailable: deps.reader ? true : await (deps.ocr ?? new TesseractEngine()).available(),
      // Honest about what is not here: no external model is connected and none can be switched on from this screen.
      external: { connected: false, providers: ["anthropic", "openai", "gemini"], needs: ["owner_decision", "owner_key", "candidate_consent"] },
      acceptedFiles: ["pdf", "jpeg", "png"], maxBytes: MAX, videos: "not_supported_yet",
    });
  });

  app.post("/api/v1/assistant/read", { bodyLimit: MAX }, async (req, reply) => {
    const ctx = guard(req);
    if (!(await mayCreate(ctx))) throw new HttpError(403, "auth.forbidden", "You do not have permission to add candidates.");
    const bytes = req.body;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new HttpError(415, "document.unsupported_type", "Upload a PDF, JPEG or PNG file.");
    let file: { contentType: ReadableFile["contentType"] };
    try { file = await inspectDocument(bytes); } catch (e) {
      if (!(e instanceof DocumentRejected)) throw e;
      const m = {
        empty: ["document.unsupported_type", 415], unsupported: ["document.unsupported_type", 415], broken: ["document.invalid", 422],
        active_content: ["document.active_content", 422], encrypted: ["document.pdf_encrypted", 422],
      }[e.code] as [string, number];
      throw new HttpError(m[1], m[0], "This file cannot be read.");
    }
    // A header can only carry plain characters, so the screen sends the file name percent-encoded (Arabic names are common here).
    const rawName = typeof req.headers["x-file-name"] === "string" ? (req.headers["x-file-name"] as string) : undefined;
    let decoded = rawName;
    try { if (rawName) decoded = decodeURIComponent(rawName); } catch { /* not encoded after all: use it as it is */ }
    const name = cleanFileName(decoded, "file");
    let reading: Reading;
    try { reading = await reader.read({ bytes, contentType: file.contentType }); } catch (e) {
      if (e instanceof OcrUnavailable) throw new HttpError(503, e.what === "engine" ? "ocr.unavailable" : "ocr.pdf_unavailable", "The local OCR engine is not installed on this computer.");
      throw e;
    }
    // The audit line says what kind of file was read and which fields came out. It never holds a value.
    await withActor(deps.appPool, ctx.userId, (db) => db.query(
      "INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,'assistant.file_read','user',$1,$2,$3)",
      [ctx.userId, JSON.stringify({ kind: reading.kind, bytes: bytes.length, fields: reading.hints.map((h) => h.field), parents: reading.parents.length, emails: reading.emails.length, phones: reading.phones.length }), req.id]));
    return reply.header("cache-control", "no-store").send({ file: { name, bytes: bytes.length, contentType: file.contentType }, ...reading });
  });
}
