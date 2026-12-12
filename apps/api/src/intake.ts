import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withActor } from "@globe-bridge/database";
import { icaoToIso2, parseMrzTd3, type MrzCheck, type MrzProblem } from "@globe-bridge/workflows";
import { HttpError, notFound, parse } from "./errors";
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
const body = z.strictObject({ mrz: z.string().min(80).max(400) });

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

/** Comparison of names ignores case, accents and punctuation: "Éléra" and "ELERA" are the same name for this purpose only. */
const foldName = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/[^A-Za-z]+/g, " ").trim().toUpperCase();

export function registerIntakeRoutes(
  app: FastifyInstance,
  deps: { appPool: Pool; piiKey: Buffer },
  guard: (req: any) => AuthContext,
) {
  const keys = derivePiiKeys(deps.piiKey);

  app.post("/api/v1/candidates/:id/intake/passport-mrz", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const { mrz } = parse(body, req.body);
    const parsed = parseMrzTd3(mrz, todayIn("Europe/Tirane"));
    if (!parsed.fields) return { readable: false, problems: parsed.problems, checks: parsed.checks, suggestions: [] as Suggestion[] };
    const f = parsed.fields;

    return withActor(deps.appPool, ctx.userId, async (db) => {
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
        [ctx.userId, id, JSON.stringify({ source: "passport_mrz", checksPassed: passed, checksTotal: 5, fields: out.filter((s) => s.status !== "needs_check").map((s) => s.field) }), req.id],
      );
      return { readable: true, ok: parsed.ok, problems: parsed.problems as MrzProblem[], checks: parsed.checks, suggestions: out };
    });
  });
}
