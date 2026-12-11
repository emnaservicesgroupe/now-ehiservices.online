import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withActor } from "@globe-bridge/database";
import { notFound, parse } from "./errors";
import type { AuthContext } from "./auth";

// Required documents per service, what is missing on each service request, and reminders (item 8). The owner keeps the
// list per service; staff see the status on each request, tick hand-checked items (videos) and send reminders from their own
// WhatsApp or e-mail. The CRM prepares the message; no messaging provider is connected yet, so nothing is sent from here.

export const DOC_KINDS = ["photo", "passport_scan", "visa", "residence_permit", "national_id", "driving_licence", "cv", "birth_certificate",
  "diploma", "experience_certificate", "professional_certificate", "employment_contract", "insurance", "other"] as const;

/** Default list for Work Inside Albania (Mohamed's albania-required-documents sheet, 2026-12-11). */
export const ALBANIA_DEFAULTS: { label: string; docKind: (typeof DOC_KINDS)[number] | null; optional: boolean }[] = [
  { label: "Passport", docKind: "passport_scan", optional: false },
  { label: "Work video", docKind: null, optional: false },
  { label: "CV in English", docKind: "cv", optional: false },
  { label: "Passport photo", docKind: "photo", optional: false },
  { label: "Certificates (if any)", docKind: "professional_certificate", optional: true },
  { label: "Introduction video in English", docKind: null, optional: false },
  { label: "Birth certificate (if any)", docKind: "birth_certificate", optional: true },
];

const idParam = z.strictObject({ id: z.uuid() });
const itemParam = z.strictObject({ id: z.uuid(), itemId: z.uuid() });
const itemBody = z.strictObject({
  label: z.string().trim().min(2).max(120), docKind: z.enum(DOC_KINDS).nullable().optional(), optional: z.boolean().optional(),
  position: z.number().int().min(0).max(1000).optional(),
});
const itemPatch = itemBody.extend({ serviceId: z.uuid(), active: z.boolean().optional() });
const checkBody = z.strictObject({ received: z.boolean(), note: z.string().trim().max(300).optional() });
const reminderBody = z.strictObject({ channel: z.enum(["whatsapp", "email"]), items: z.array(z.string().trim().min(1).max(120)).min(1).max(30) });
const overviewQuery = z.strictObject({ legalEntityId: z.uuid(), serviceId: z.uuid().optional() });

type Row = Record<string, any>;
const items = async (db: PoolClient, serviceId: string, all: boolean) =>
  (await db.query(`SELECT * FROM service_required_documents WHERE service_id = $1 ${all ? "" : "AND active"} ORDER BY active DESC, position, label`, [serviceId]))
    .rows.map((r: Row) => ({ id: r.id, label: r.label, docKind: r.doc_kind, optional: r.optional, position: r.position, active: r.active, version: r.version }));

async function orderDocuments(db: PoolClient, orderId: string) {
  if (!(await db.query("SELECT 1 FROM service_orders WHERE id = $1", [orderId])).rowCount) throw notFound("Service request");
  const status = (await db.query("SELECT * FROM gb.order_document_status($1)", [orderId])).rows.map((r: Row) => ({
    itemId: r.item_id, label: r.label, docKind: r.doc_kind, optional: r.optional, status: r.status as "received" | "missing" | "rejected" | "expired",
    checkedAt: r.checked_at, checkedByName: r.checked_by,
  }));
  const reminders = (await db.query(
    `SELECT r.id, r.channel, r.items, r.sent_at, u.display_name FROM document_reminders r LEFT JOIN users u ON u.id = r.sent_by
      WHERE r.service_order_id = $1 ORDER BY r.sent_at DESC LIMIT 20`, [orderId])).rows.map((r: Row) => ({
    id: r.id, channel: r.channel, items: r.items as string[], sentAt: r.sent_at, sentByName: r.display_name,
  }));
  return { items: status, missing: status.filter((s) => !s.optional && s.status !== "received").map((s) => s.label), reminders };
}

export function registerRequiredDocumentRoutes(app: FastifyInstance, deps: { appPool: Pool }, guard: (req: any) => AuthContext) {
  app.get("/api/v1/services/:id/required-documents", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      if (!(await db.query("SELECT 1 FROM services WHERE id = $1", [id])).rowCount) throw notFound("Service");
      return { items: await items(db, id, ctx.isOwner) };
    });
  });
  app.post("/api/v1/services/:id/required-documents", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(itemBody, req.body);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.set_required_document($1, NULL, $2)", [id, JSON.stringify(b)]);
      return { items: await items(db, id, true) };
    });
    return reply.code(201).send(out);
  });
  // Owner: add the Work Inside Albania default list (items already on the list are kept, not duplicated).
  app.post("/api/v1/services/:id/required-documents/defaults", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      const have = new Set((await items(db, id, false)).map((i) => i.label.toLowerCase()));
      for (const [n, d] of ALBANIA_DEFAULTS.entries()) {
        if (!have.has(d.label.toLowerCase())) await db.query("SELECT gb.set_required_document($1, NULL, $2)", [id, JSON.stringify({ ...d, position: n + 1 })]);
      }
      return { items: await items(db, id, true) };
    });
    return reply.code(201).send(out);
  });
  app.patch("/api/v1/required-documents/:id", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(itemPatch, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.set_required_document($1, $2, $3)", [b.serviceId, id, JSON.stringify(b)]);
      return { items: await items(db, b.serviceId, true) };
    });
  });

  app.get("/api/v1/service-orders/:id/documents", async (req) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    return withActor(deps.appPool, ctx.userId, (db) => orderDocuments(db, id));
  });
  app.post("/api/v1/service-orders/:id/documents/:itemId/check", async (req) => {
    const ctx = guard(req);
    const { id, itemId } = parse(itemParam, req.params);
    const b = parse(checkBody, req.body);
    return withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.check_required_document($1,$2,$3,$4)", [id, itemId, b.received, b.note ?? null]);
      return orderDocuments(db, id);
    });
  });
  app.post("/api/v1/service-orders/:id/reminders", async (req, reply) => {
    const ctx = guard(req);
    const { id } = parse(idParam, req.params);
    const b = parse(reminderBody, req.body);
    const out = await withActor(deps.appPool, ctx.userId, async (db) => {
      await db.query("SELECT gb.log_document_reminder($1,$2,$3)", [id, b.channel, JSON.stringify(b.items)]);
      return orderDocuments(db, id);
    });
    return reply.code(201).send(out);
  });

  app.get("/api/v1/missing-documents", async (req) => {
    const ctx = guard(req);
    const q = parse(overviewQuery, req.query);
    return withActor(deps.appPool, ctx.userId, async (db) => ({
      items: (await db.query("SELECT * FROM gb.missing_documents_overview($1,$2)", [q.legalEntityId, q.serviceId ?? null])).rows.map((r: Row) => ({
        orderId: r.order_id, orderNumber: r.order_number, candidateId: r.candidate_id, fileNo: r.file_no, candidateName: r.candidate_name,
        serviceId: r.service_id, serviceName: r.service_name, missing: r.missing as string[], lastReminderAt: r.last_reminder_at,
        whatsapp: r.whatsapp, email: r.email,
      })),
    }));
  });
}
