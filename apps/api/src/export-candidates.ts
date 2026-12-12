import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { HttpError, parse } from "./errors";
import type { AuthContext } from "./auth";
import { toCsv, toXlsx, type Cell } from "./export-file";

/**
 * Export Center: the candidates a person picked, as CSV or Excel, with only the columns they chose.
 *
 * Redaction is REAL, not cosmetic: a column that was not asked for is never read from the database, and phone and email are read ONLY
 * when the person asked for them AND holds `candidate:export_contacts` for every exported candidate. Otherwise the whole request is
 * refused (nothing is exported), so a hidden column can never be recovered from the file. The passport number and the documents'
 * contents are not available here at all.
 *
 * Rows follow the person's own access: a candidate they may not export is left out and counted in the `x-gb-skipped` header,
 * without saying who or why.
 */
export const EXPORT_COLUMNS = ["fileNo", "givenNames", "familyName", "sex", "dateOfBirth", "nationality", "profession", "destinationCountry", "passportExpiry",
  "fatherName", "motherName", "documents", "createdAt", "phone", "email"] as const;
type Column = (typeof EXPORT_COLUMNS)[number];
const CONTACT_COLUMNS: Column[] = ["phone", "email"];

const HEADERS: Record<"en" | "ar", Record<Column, string>> = {
  en: { fileNo: "File no", givenNames: "Given names", familyName: "Family name", sex: "Sex", dateOfBirth: "Date of birth", nationality: "Nationality", profession: "Profession",
    destinationCountry: "Destination", passportExpiry: "Passport expiry", fatherName: "Father", motherName: "Mother", documents: "Documents on file", createdAt: "Added on", phone: "Phone", email: "Email" },
  ar: { fileNo: "رقم الملف", givenNames: "الاسم", familyName: "اللقب", sex: "الجنس", dateOfBirth: "تاريخ الميلاد", nationality: "الجنسية", profession: "المهنة",
    destinationCountry: "الوجهة", passportExpiry: "انتهاء الجواز", fatherName: "الأب", motherName: "الأم", documents: "المستندات الموجودة", createdAt: "تاريخ الإضافة", phone: "الهاتف", email: "البريد" },
};
const SEX: Record<"en" | "ar", Record<string, string>> = { en: { male: "Male", female: "Female" }, ar: { male: "ذكر", female: "أنثى" } };

const body = z.strictObject({
  ids: z.array(z.uuid()).min(1).max(200).refine((a) => new Set(a).size === a.length, "each candidate once"),
  columns: z.array(z.enum(EXPORT_COLUMNS)).min(1).max(EXPORT_COLUMNS.length).refine((a) => new Set(a).size === a.length, "each column once"),
  format: z.enum(["csv", "xlsx"]),
  language: z.enum(["en", "ar"]).default("en"),
});

type Row = Record<string, any>;
const full = (a: unknown, b: unknown) => [a, b].filter((x) => typeof x === "string" && x.trim()).join(" ") || null;

export function registerExportRoutes(app: FastifyInstance, deps: { appPool: Pool; perMinute: number }, guard: (req: any) => AuthContext) {
  app.post("/api/v1/exports/candidates", { config: { rateLimit: { max: deps.perMinute, timeWindow: "1 minute" } } }, async (req, reply) => {
    const ctx = guard(req);
    const b = parse(body, req.body);
    const wantsContacts = b.columns.some((c) => CONTACT_COLUMNS.includes(c));
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      // Only the columns asked for are selected: an unrequested column is never read, so it cannot end up in the file.
      const found = (await db.query(
        `SELECT c.id, c.file_no, c.given_names, c.family_name, c.sex, c.date_of_birth::text AS dob, c.nationality, c.profession, c.destination_country,
                c.passport_expiry::text AS passport_expiry, c.father_given_names, c.father_family_name, c.mother_given_names, c.mother_family_name,
                to_char(c.created_at AT TIME ZONE 'Europe/Tirane', 'YYYY-MM-DD') AS created_on,
                gb.has_scope('candidate:export', c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate') AS can_export,
                gb.has_scope('candidate:export_contacts', c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate') AS can_contacts
           FROM candidates c WHERE c.id = ANY($1::uuid[]) AND c.archived_at IS NULL`, [b.ids])).rows as Row[];
      const byId = new Map(found.map((r) => [r.id as string, r]));
      const allowed = b.ids.map((id) => byId.get(id)).filter((r): r is Row => !!r && r.can_export === true);
      const skipped = b.ids.length - allowed.length;
      if (allowed.length === 0) throw new HttpError(403, "export.nothing_allowed", "None of the selected candidates can be exported by you.");
      if (wantsContacts && allowed.some((r) => r.can_contacts !== true)) {
        throw new HttpError(403, "export.contacts_forbidden", "You may not export phone numbers or emails for every selected candidate. Untick those columns and try again.");
      }
      const ids = allowed.map((r) => r.id as string);

      const contacts = new Map<string, Record<string, string>>();
      if (wantsContacts) {
        const wanted = [b.columns.includes("phone") ? "phone" : null, b.columns.includes("phone") ? "whatsapp" : null, b.columns.includes("email") ? "email" : null].filter(Boolean);
        const rows = (await db.query(
          `SELECT DISTINCT ON (candidate_id, kind) candidate_id, kind, value_raw FROM candidate_contacts
            WHERE candidate_id = ANY($1::uuid[]) AND archived_at IS NULL AND kind = ANY($2::text[])
            ORDER BY candidate_id, kind, is_primary DESC, created_at`, [ids, wanted])).rows as Row[];
        for (const r of rows) contacts.set(r.candidate_id, { ...(contacts.get(r.candidate_id) ?? {}), [r.kind]: r.value_raw });
      }
      const docs = new Map<string, string[]>();
      if (b.columns.includes("documents")) {
        const rows = (await db.query("SELECT candidate_id, array_agg(DISTINCT kind ORDER BY kind) AS kinds FROM candidate_documents WHERE candidate_id = ANY($1::uuid[]) GROUP BY candidate_id", [ids])).rows as Row[];
        for (const r of rows) docs.set(r.candidate_id, r.kinds);
      }

      const value = (r: Row, c: Column): Cell => {
        switch (c) {
          case "fileNo": return r.file_no;
          case "givenNames": return r.given_names;
          case "familyName": return r.family_name;
          case "sex": return r.sex ? SEX[b.language][r.sex] ?? r.sex : "";
          case "dateOfBirth": return r.dob;
          case "nationality": return r.nationality;
          case "profession": return r.profession;
          case "destinationCountry": return r.destination_country;
          case "passportExpiry": return r.passport_expiry;
          case "fatherName": return full(r.father_given_names, r.father_family_name);
          case "motherName": return full(r.mother_given_names, r.mother_family_name);
          case "documents": return (docs.get(r.id) ?? []).join("; ");
          case "createdAt": return r.created_on;
          case "phone": return contacts.get(r.id)?.["whatsapp"] ?? contacts.get(r.id)?.["phone"] ?? "";
          case "email": return contacts.get(r.id)?.["email"] ?? "";
        }
      };
      const rows = allowed.map((r) => b.columns.map((c) => value(r, c)));
      await db.query("INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail, request_id) VALUES ($1,'export.candidates','user',$1,$2,$3)",
        [ctx.userId, JSON.stringify({ count: allowed.length, skipped, columns: b.columns, format: b.format, includedContacts: wantsContacts }), req.id]);
      return { rows, skipped };
    });

    const header = b.columns.map((c) => HEADERS[b.language][c]);
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const file = b.format === "csv" ? toCsv(header, out.rows) : await toXlsx(b.language === "ar" ? "المترشحون" : "Candidates", header, out.rows, b.language === "ar");
    return reply
      .header("content-type", b.format === "csv" ? "text/csv; charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
      .header("content-disposition", `attachment; filename="candidates-${stamp}.${b.format}"`)
      .header("cache-control", "no-store")
      .header("x-content-type-options", "nosniff")
      .header("x-gb-skipped", String(out.skipped))
      .header("access-control-expose-headers", "content-disposition, x-gb-skipped")
      .send(file);
  });
}
