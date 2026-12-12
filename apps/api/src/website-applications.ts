import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, forbidden, notFound, parse } from "./errors";
import { randomToken, sha256Hex } from "./security";
import { todayIn } from "./age";
import { assessPdf, cleanFileName, DocumentRejected, inspectDocument, PASSPORT_MAX_PAGES } from "./document-file";
import { ScannerUnavailable, sha256, type Scanner } from "./document-services";
import { CONSENT_VERSION } from "./inquiries";
import {
  APPLICATION_ROUTES, DOC_KINDS, cleanData, draftData, isComplete, missingFor, requirementsFor, typeAllowedFor,
  type ApplicationRoute, type DocKind,
} from "./application-rules";
import type { AuthContext } from "./auth";

// The public application form. A visitor builds a DRAFT that only the holder of its secret code can reach, attaches documents, and
// submits. At submit the server re-checks every required field and document (the screen is only a convenience) and the application
// lands in the staff inbox (inquiries). Nothing becomes a candidate here: the office approves it.
// All of this is anonymous, so: one CSRF header + origin check on every write, rate limits, a honeypot, file type decided from the
// file's own bytes, passport = scanned PDF only, a virus scan when a scanner is configured, and drafts that expire.

const MAX_FILE = 10 * 1024 * 1024;
const BUSINESS_TZ = "Europe/Tirane";
const codeParam = z.strictObject({ code: z.string().regex(/^[A-Za-z0-9_-]{32,64}$/) });
const docParam = codeParam.extend({ docId: z.uuid() });
const createBody = z.strictObject({ route: z.enum(APPLICATION_ROUTES), locale: z.enum(["en", "ar"]).default("en"), jobId: z.uuid().optional() });
const saveBody = z.strictObject({ data: draftData });
const submitBody = z.strictObject({ consent: z.literal(true, { error: "consent is required" }), website: z.string().max(200).optional() });
const uploadQuery = z.strictObject({ kind: z.enum(DOC_KINDS), name: z.string().max(300).optional() });
const reqQuery = z.strictObject({ route: z.enum(APPLICATION_ROUTES) });
const idParam = z.strictObject({ id: z.uuid() });
const staffDocParam = idParam.extend({ docId: z.uuid() });

type Row = Record<string, any>;
const reference = (draftId: string) => `APP-${draftId.slice(0, 8).toUpperCase()}`;
const todayString = () => { const t = todayIn(BUSINESS_TZ); return `${t.y}-${String(t.m).padStart(2, "0")}-${String(t.d).padStart(2, "0")}`; };

const mapDbError = (e: any): never => {
  if (e?.code === "P0002") throw notFound("Application");
  if (e?.code === "P0001" && e.hint === "rule.application_too_big") throw new HttpError(413, "application.too_big", "The files attached to this application are too large in total. Remove one and try again.");
  throw e;
};

/** What the applicant sees: their answers, their files, and exactly what is still missing. */
const view = (d: Row) => ({
  reference: reference(d.id), route: d.route, locale: d.locale, status: d.status, data: d.data, documents: d.documents, expiresAt: d.expiresAt,
  missing: missingFor(d.route as ApplicationRoute, d.data, (d.documents as Row[]).map((x) => x.kind), todayString()),
});

export function registerWebsiteApplicationRoutes(
  app: FastifyInstance,
  deps: { appPool: Pool; publicRateLimit: number; allowedOrigins: readonly string[]; scanner?: Scanner | undefined },
  guard: (req: any) => AuthContext,
) {
  const strict = { config: { rateLimit: { max: deps.publicRateLimit, timeWindow: "1 minute" } } };
  const relaxed = { config: { rateLimit: { max: deps.publicRateLimit * 10, timeWindow: "1 minute" } } };
  // Every write from the website carries the CSRF header and comes from an allowed origin (same rule as the enquiry form).
  const writeGuard = (req: { headers: Record<string, unknown> }) => {
    if (req.headers["x-gb-csrf"] !== "1") throw forbidden("csrf.missing", "Missing CSRF header.");
    const origin = req.headers["origin"];
    if (typeof origin === "string" && !deps.allowedOrigins.includes(origin)) throw forbidden("csrf.origin", "Origin not allowed.");
  };
  const hash = (code: string) => sha256Hex(code);
  const load = async (code: string): Promise<Row> => {
    const r = (await deps.appPool.query("SELECT gb.get_application_draft($1) AS d", [hash(code)])).rows[0]?.d;
    if (!r) throw notFound("Application");
    return r;
  };
  if (!app.hasContentTypeParser("application/octet-stream")) app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  // ── public ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  app.get("/api/v1/public/application-requirements", relaxed, async (req, reply) => {
    const q = parse(reqQuery, req.query);
    return reply.header("cache-control", "public, max-age=300").send(requirementsFor(q.route));
  });

  app.post("/api/v1/public/application-drafts", strict, async (req, reply) => {
    writeGuard(req);
    const b = parse(createBody, req.body);
    const code = randomToken(24); // shown once, kept by the applicant; only its hash is stored
    const r = await deps.appPool.query("SELECT gb.create_application_draft($1,$2,$3,$4) AS until", [hash(code), b.route, b.locale, b.jobId ?? null]).catch(mapDbError);
    return reply.code(201).header("cache-control", "no-store").send({ code, expiresAt: r.rows[0].until });
  });

  app.get("/api/v1/public/application-drafts/:code", relaxed, async (req, reply) => {
    const { code } = parse(codeParam, req.params);
    return reply.header("cache-control", "no-store").header("x-robots-tag", "noindex").send(view(await load(code)));
  });

  app.put("/api/v1/public/application-drafts/:code", relaxed, async (req, reply) => {
    writeGuard(req);
    const { code } = parse(codeParam, req.params);
    const b = parse(saveBody, req.body);
    const ok = (await deps.appPool.query("SELECT gb.save_application_draft($1,$2::jsonb) AS ok", [hash(code), JSON.stringify(cleanData(b.data))])).rows[0].ok;
    if (!ok) throw notFound("Application");
    return reply.header("cache-control", "no-store").send(view(await load(code)));
  });

  app.put("/api/v1/public/application-drafts/:code/documents", { ...strict, bodyLimit: MAX_FILE }, async (req, reply) => {
    writeGuard(req);
    const { code } = parse(codeParam, req.params);
    const q = parse(uploadQuery, req.query);
    const kind = q.kind as DocKind;
    const bytes = req.body;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new HttpError(415, "document.unsupported_type", "Upload a PDF, JPEG or PNG file.");
    await load(code); // a dead code is refused before the file is looked at
    let file;
    try { file = await inspectDocument(bytes); } catch (e) {
      if (!(e instanceof DocumentRejected)) throw e;
      const msg = {
        empty: ["document.unsupported_type", "Upload a PDF, JPEG or PNG file.", 415],
        unsupported: ["document.unsupported_type", "Only PDF, JPEG and PNG files are accepted.", 415],
        broken: ["document.invalid", "This file is damaged or incomplete. Scan or save it again and retry.", 422],
        active_content: ["document.active_content", "This PDF contains scripts or embedded files and cannot be accepted. Save it as a plain PDF and retry.", 422],
        encrypted: ["document.pdf_encrypted", "This PDF is password-protected or encrypted, so it cannot be checked. Save an unprotected copy and retry.", 422],
      }[e.code] as [string, string, number];
      throw new HttpError(msg[2], msg[0], msg[1]);
    }
    if (!typeAllowedFor(kind, file.contentType)) {
      if (kind === "passport_scan") throw new HttpError(422, "document.passport_pdf_only", "A passport must be uploaded as a scanned PDF from a scanner or printer. Photos taken with a phone camera are not accepted.");
      if (kind === "photo") throw new HttpError(422, "document.photo_image_only", "The photo must be a JPG or PNG picture.");
      throw new HttpError(422, "document.unsupported_type", "Only PDF, JPEG and PNG files are accepted.");
    }
    if (kind === "passport_scan" && file.contentType === "application/pdf") {
      const pages = assessPdf(bytes).pages;
      if (pages != null && pages > PASSPORT_MAX_PAGES) throw new HttpError(422, "document.passport_too_many_pages", `A passport scan has at most ${PASSPORT_MAX_PAGES} pages. This file has ${pages}; scan only the passport.`);
    }
    let engine: string | null = null;
    if (deps.scanner) {
      let res;
      try { res = await deps.scanner.scan(bytes); } catch (e) {
        if (e instanceof ScannerUnavailable) throw new HttpError(503, "document.scan_unavailable", "The virus check is not available right now, so the file was not stored. Try again in a few minutes.");
        throw e;
      }
      if (res.status === "infected") throw new HttpError(422, "document.infected", "The virus check found a threat in this file, so it was not stored.");
      engine = res.engine;
    }
    const ext = file.contentType === "application/pdf" ? "pdf" : file.contentType === "image/png" ? "png" : "jpg";
    const id = (await deps.appPool.query("SELECT gb.add_application_document($1,$2,$3,$4,$5,$6,$7) AS id",
      [hash(code), kind, cleanFileName(q.name, `${kind}.${ext}`), file.contentType, sha256(bytes), bytes, engine]).catch(mapDbError)).rows[0].id as string;
    return reply.code(201).header("cache-control", "no-store").send({ id, kind, contentType: file.contentType, byteSize: bytes.length, ...view(await load(code)) });
  });

  app.delete("/api/v1/public/application-drafts/:code/documents/:docId", relaxed, async (req, reply) => {
    writeGuard(req);
    const { code, docId } = parse(docParam, req.params);
    const ok = (await deps.appPool.query("SELECT gb.remove_application_document($1,$2) AS ok", [hash(code), docId])).rows[0].ok;
    if (!ok) throw notFound("Document");
    return reply.header("cache-control", "no-store").send(view(await load(code)));
  });

  app.post("/api/v1/public/application-drafts/:code/submit", strict, async (req, reply) => {
    writeGuard(req);
    const { code } = parse(codeParam, req.params);
    const b = parse(submitBody, req.body);
    if (b.website) return reply.code(202).send({ received: true }); // bot: pretend success, store nothing
    const db: PoolClient = await deps.appPool.connect();
    try {
      await db.query("BEGIN");
      const d = (await db.query("SELECT gb.lock_application_draft($1) AS d", [hash(code)])).rows[0]?.d as Row | null;
      if (!d) throw notFound("Application");
      if (d.status === "submitted") { await db.query("COMMIT"); return reply.code(200).send({ reference: reference(d.id), alreadySubmitted: true }); }
      // The final word is the server's: what is checked here is exactly what is stored, because the draft is locked until COMMIT.
      const missing = missingFor(d.route, d.data, (d.documents as Row[]).map((x) => x.kind), todayString());
      if (!isComplete(missing)) {
        throw new HttpError(422, "application.incomplete", "The application is not complete yet.", { missing });
      }
      const x = d.data as Record<string, string | number>;
      const summary = [
        `Website application ${reference(d.id)} (${d.route}).`,
        x["profession"] ? `Profession: ${x["profession"]}${x["yearsExperience"] !== undefined ? ` (${x["yearsExperience"]} years)` : ""}.` : "",
        `Born ${x["dateOfBirth"]}; nationality ${x["nationality"]}; lives in ${x["residenceCountry"]}.`,
        x["fatherGivenNames"] ? `Father: ${x["fatherGivenNames"]}. Mother: ${x["motherGivenNames"]}.` : "",
        x["destinationCountry"] ? `Destination: ${x["destinationCountry"]}.` : "",
        `Files: ${(d.documents as Row[]).map((f) => f.kind).join(", ")}. E-mail not verified.`,
        x["message"] ? `Note: ${x["message"]}` : "",
      ].filter(Boolean).join(" ").slice(0, 1000);
      await db.query("SELECT gb.submit_application_draft($1,$2,$3,$4,$5,$6,$7,$8)", [
        hash(code), CONSENT_VERSION, `${x["givenNames"]} ${x["familyName"]}`.slice(0, 120), x["email"], x["phone"], x["residenceCountry"], x["nationality"], summary,
      ]);
      await db.query("COMMIT");
      return reply.code(201).send({ reference: reference(d.id) });
    } catch (e) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      db.release();
    }
  });

  // ── staff: the same people who may see the enquiry may see its application and files ─────────────────────────────────────────
  app.get("/api/v1/inquiries/:id/application", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const d = await withActor(deps.appPool, ctx.userId, async (db) => (await db.query("SELECT gb.inquiry_application($1) AS d", [id])).rows[0].d as Row | null);
    if (!d) throw notFound("Application");
    return reply.header("cache-control", "no-store").send({
      reference: reference(d.id), route: d.route, locale: d.locale, data: d.data, documents: d.documents, submittedAt: d.submittedAt, consentVersion: d.consentVersion,
    });
  });

  app.get("/api/v1/inquiries/:id/application/documents/:docId", async (req, reply) => {
    const ctx = guard(req);
    const { id, docId } = parse(staffDocParam, req.params);
    const f = await withActor(deps.appPool, ctx.userId, async (db) => (await db.query("SELECT * FROM gb.inquiry_application_document($1,$2)", [id, docId])).rows[0] as Row | undefined);
    if (!f) throw notFound("Document");
    const safe = String(f.original_name).replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    return reply.header("content-type", f.content_type).header("x-content-type-options", "nosniff").header("cache-control", "no-store")
      .header("content-disposition", `attachment; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(String(f.original_name))}`).send(f.data);
  });
}
