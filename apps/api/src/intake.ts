import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { icaoToIso2, parseMrzFromOcrText, parseMrzTd3, type MrzCheck, type MrzProblem, type MrzResult } from "@globe-bridge/workflows";
import { HttpError, notFound, parse } from "./errors";
import { DocumentRejected, inspectDocument } from "./document-file";
import { OcrUnavailable, pdfPages, readText, readZoneText, TesseractEngine, type OcrEngine } from "./ocr";
import { derivePiiKeys, identifierHash, normalizePassportNumber } from "./security";
import { todayIn } from "./age";
import type { AuthContext } from "./auth";

// Reading a passport's machine-readable zone for a candidate (phase B, local reader).
//
// What this does: parses the two printed lines, checks every check digit, and COMPARES the result with what is already on the file.
// What it never does: write anything. Filling a field is a separate, ordinary edit that a person makes with the candidate's own permission
// and version check. A value that someone already entered is never offered for replacement: a difference is shown as a conflict, and
// that is all. Names are shown for comparison only (the zone has capital Latin letters, the file may have accents or Arabic).
//
// Nothing is logged except WHICH fields were read: no passport number, name or date leaves this function except in the answer to the
// person who pasted it.

const idParam = z.strictObject({ id: z.uuid() });
const bodySchema = z.strictObject({ mrz: z.string().min(80).max(400) });

export type SuggestionStatus = "fills_empty" | "same" | "conflict" | "needs_check";
export interface Suggestion {
  field: "givenNames" | "familyName" | "sex" | "dateOfBirth" | "nationality" | "passportExpiry" | "passportNumber" | "passportCountry";
  read: string | null;
  current: string | null;
  status: SuggestionStatus;
  /** Which printed check digit covers this value; "none" for names, which have none. */
  check: MrzCheck | "none";
  /** May the screen offer to fill this field? Only an empty field with a passing check digit. */
  fillable: boolean;
}

/**
 * Lines that carry a parent's name, found by their printed label (Arabic, English, Albanian). A hint for the person reading the document:
 * handwriting, stamps and photocopies make this unreliable, so it is shown as "unverified" and never written into the file.
 */
export function parentLabels(lines: string[]): Array<{ who: "father" | "mother"; value: string; line: number }> {
  const FATHER = /(?:اسم\s*الأب|الأب|والد)(?![ء-ي])|father'?s?(?:\s*name)?|babai|emri\s*i\s*babait/i;
  const MOTHER = /(?:اسم\s*الأم|الأم|والدة)(?![ء-ي])|mother'?s?(?:\s*name)?|nëna|nena|emri\s*i\s*nënës/i;
  const out: Array<{ who: "father" | "mother"; value: string; line: number }> = [];
  lines.forEach((l, i) => {
    for (const [who, re] of [["father", FATHER], ["mother", MOTHER]] as const) {
      const m = re.exec(l);
      if (!m) continue;
      const value = l.slice(m.index + m[0].length).replace(/^[\s:：\-–—.]+/, "").trim();
      if (value.length >= 2 && value.length <= 80 && !FATHER.test(value) && !MOTHER.test(value)) out.push({ who, value, line: i + 1 });
    }
  });
  return out;
}

/** Comparison of names ignores case, accents and punctuation: "Éléra" and "ELERA" are the same name for this purpose only. */
const foldName = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/[^A-Za-z]+/g, " ").trim().toUpperCase();

export function registerIntakeRoutes(
  app: FastifyInstance,
  deps: { appPool: Pool; piiKey: Buffer; ocr?: OcrEngine },
  guard: (req: any) => AuthContext,
) {
  const keys = derivePiiKeys(deps.piiKey);
  const ocr = deps.ocr ?? new TesseractEngine();

  /** Compare a reading with the file and suggest what may be filled. Writes nothing but one audit line (field names, never values). */
  const compare = (userId: string, id: string, parsed: MrzResult, source: "passport_mrz" | "passport_image", requestId: string) => {
    const f = parsed.fields!;
    return withActor(deps.appPool, userId, async (db) => {
      // Row-level security decides whether this person may see the candidate at all; a hidden or archived file is simply not found.
      const c = (await db.query(
        `SELECT given_names, family_name, sex, date_of_birth::text AS date_of_birth, nationality, passport_expiry::text AS passport_expiry,
                gb.candidate_scope('candidate:update', id) AS can_update, gb.candidate_scope('candidate:view_identity', id) AS can_identity
           FROM candidates WHERE id=$1 AND archived_at IS NULL`, [id])).rows[0];
      if (!c) throw notFound("Candidate");
      // Reading is for people who may change this file: the comparison would otherwise tell a viewer things the file hides from them.
      if (!c.can_update) throw new HttpError(403, "auth.forbidden", "You do not have permission to change this candidate.");
      const stored = (await db.query(
        "SELECT number_hash, issuing_country FROM passports WHERE candidate_id=$1 AND is_current AND archived_at IS NULL LIMIT 1", [id])).rows[0];

      const out: Suggestion[] = [];
      const add = (field: Suggestion["field"], read: string | null, current: string | null, check: Suggestion["check"], same: (a: string, b: string) => boolean = (a, b) => a === b) => {
        let status: SuggestionStatus;
        if (read === null || read === "") status = "needs_check";
        else if (check === "failed") status = "needs_check";
        else if (current === null || current === "" || current === "unknown") status = "fills_empty";
        else status = same(read, current) ? "same" : "conflict";
        out.push({ field, read, current, status, check, fillable: status === "fills_empty" });
      };

      // Names have no check digit, and the file always has a name: they are compared, never offered for filling.
      const nameStatus = (read: string, current: string): SuggestionStatus => (foldName(read) === foldName(current) ? "same" : "conflict");
      out.push({ field: "familyName", read: f.surname, current: c.family_name, status: nameStatus(f.surname, c.family_name), check: "none", fillable: false });
      out.push({ field: "givenNames", read: f.givenNames, current: c.given_names, status: nameStatus(f.givenNames, c.given_names), check: "none", fillable: false });

      // The sex field has no check digit of its own; the composite digit covers it only indirectly, so it is offered only when that passes too.
      add("sex", f.sex === "unknown" ? null : f.sex, c.sex, parsed.checks.composite === "ok" ? "ok" : "failed");
      add("dateOfBirth", f.dateOfBirth, c.date_of_birth, parsed.checks.dateOfBirth);
      const iso = icaoToIso2(f.nationality);
      add("nationality", iso, c.nationality, iso ? "ok" : "failed");
      add("passportExpiry", f.expiryDate, c.passport_expiry, parsed.checks.expiryDate);

      // The passport number: compared by the keyed hash, so the stored number is never decrypted here. Filling it is the Passports section's job.
      // Only for people who may see identity documents: otherwise "same / different" would let a guess be tested against the stored number.
      const n = c.can_identity ? normalizePassportNumber(f.passportNumber) : null;
      const issuer = icaoToIso2(f.issuingState);
      if (!c.can_identity) {
        // no passport rows for this person
      } else if (n && parsed.checks.passportNumber === "ok") {
        const h = identifierHash(keys.mac, "passport", n);
        const status: SuggestionStatus = !stored ? "fills_empty" : stored.number_hash === h ? "same" : "conflict";
        out.push({ field: "passportNumber", read: f.passportNumber, current: stored ? "stored" : null, status, check: "ok", fillable: false });
      } else {
        out.push({ field: "passportNumber", read: null, current: stored ? "stored" : null, status: "needs_check", check: parsed.checks.passportNumber, fillable: false });
      }
      if (c.can_identity) {
        out.push({ field: "passportCountry", read: issuer, current: stored?.issuing_country ?? null, status: issuer ? (!stored ? "fills_empty" : stored.issuing_country === issuer ? "same" : "conflict") : "needs_check", check: "none", fillable: false });
      }

      // The audit trail names the fields that were read and how many checks passed. It never holds a value.
      const passed = Object.values(parsed.checks).filter((x) => x === "ok").length;
      await db.query(
        "INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,'candidate.intake_passport_read','candidate',$2,$3,$4)",
        [userId, id, JSON.stringify({ source, checksPassed: passed, checksTotal: 5, fields: out.filter((s) => s.status !== "needs_check").map((s) => s.field) }), requestId],
      );
      return { readable: true, ok: parsed.ok, source, problems: parsed.problems as MrzProblem[], checks: parsed.checks, suggestions: out };
    });
  };

  app.post("/api/v1/candidates/:id/intake/passport-mrz", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const { mrz } = parse(bodySchema, req.body);
    const parsed = parseMrzTd3(mrz, todayIn("Europe/Tirane"));
    if (!parsed.fields) return { readable: false, problems: parsed.problems, checks: parsed.checks, suggestions: [] as Suggestion[] };
    return compare(ctx.userId, id, parsed, "passport_mrz", req.id);
  });

  // ── reading a photo or scan on this computer (Tesseract; nothing leaves it and nothing is stored) ─────────────────────────────────
  const MAX = 10 * 1024 * 1024;
  if (!app.hasContentTypeParser("application/octet-stream")) app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, b, done) => done(null, b));

  /** Same door as the other candidate routes: the person must be able to change this file, or the OCR work is not even started. */
  const mayRead = (userId: string, id: string) => withActor(deps.appPool, userId, async (db) => {
    const c = (await db.query("SELECT gb.candidate_scope('candidate:update', id) AS can_update FROM candidates WHERE id=$1 AND archived_at IS NULL", [id])).rows[0];
    if (!c) throw notFound("Candidate");
    if (!c.can_update) throw new HttpError(403, "auth.forbidden", "You do not have permission to change this candidate.");
  });

  /** The pages of an uploaded PDF or picture as images; refuses what the document checks refuse (scripts, encryption, damage). */
  const pagesOf = async (bytes: unknown): Promise<Buffer[]> => {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new HttpError(415, "document.unsupported_type", "Upload a PDF, JPEG or PNG file.");
    let file;
    try { file = await inspectDocument(bytes); } catch (e) {
      if (!(e instanceof DocumentRejected)) throw e;
      const m = {
        empty: ["document.unsupported_type", 415], unsupported: ["document.unsupported_type", 415], broken: ["document.invalid", 422],
        active_content: ["document.active_content", 422], encrypted: ["document.pdf_encrypted", 422],
      }[e.code] as [string, number];
      throw new HttpError(m[1], m[0], "This file cannot be read.");
    }
    try {
      if (!(await ocr.available())) throw new OcrUnavailable("engine");
      return file.contentType === "application/pdf" ? await pdfPages(bytes, 2) : [bytes];
    } catch (e) {
      if (e instanceof OcrUnavailable) throw new HttpError(503, e.what === "engine" ? "ocr.unavailable" : "ocr.pdf_unavailable", "The local OCR engine is not installed on this computer.");
      throw e;
    }
  };

  app.post("/api/v1/candidates/:id/intake/passport-image", { bodyLimit: MAX }, async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    await mayRead(ctx.userId, id);
    const pages = await pagesOf(req.body);
    let found: MrzResult | null = null;
    for (const text of await readZoneText(ocr, pages)) {
      const r = parseMrzFromOcrText(text, todayIn("Europe/Tirane"));
      if (r?.ok) { found = r; break; }
      found ??= r;
    }
    if (!found?.fields) return { readable: false, source: "passport_image", engine: ocr.name, problems: ["mrz.not_found"], checks: found?.checks ?? null, suggestions: [] as Suggestion[] };
    return { ...(await compare(ctx.userId, id, found, "passport_image", req.id)), engine: ocr.name };
  });

  /** The text of a document (birth certificate, ID card, contract) as the machine read it, for a person to read. Never verified, never filled in. */
  app.post("/api/v1/candidates/:id/intake/document-text", { bodyLimit: MAX }, async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    await mayRead(ctx.userId, id);
    const pages = await pagesOf(req.body);
    const text = await readText(ocr, pages);
    await withActor(deps.appPool, ctx.userId, (db) => db.query(
      "INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,'candidate.intake_text_read','candidate',$2,$3,$4)",
      [ctx.userId, id, JSON.stringify({ source: "document_text", pages: text.length, lines: text.reduce((n, p) => n + p.length, 0) }), req.id]));
    return { engine: ocr.name, verified: false, pages: text, parents: parentLabels(text.flat()) };
  });
}
