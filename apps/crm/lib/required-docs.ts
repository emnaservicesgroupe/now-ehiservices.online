import { OFFICE } from "@/lib/brand";

export const REQ_DOC_KINDS = ["photo", "passport_scan", "visa", "residence_permit", "national_id", "driving_licence", "cv", "birth_certificate",
  "diploma", "experience_certificate", "professional_certificate", "employment_contract", "insurance", "other"] as const;
export type ReqDocKind = (typeof REQ_DOC_KINDS)[number];

export type RequiredDoc = { id: string; label: string; docKind: ReqDocKind | null; optional: boolean; position: number; active: boolean; version: number };
export type DocStatus = "received" | "missing" | "rejected" | "expired";
export type OrderDocItem = {
  itemId: string; label: string; docKind: ReqDocKind | null; optional: boolean; status: DocStatus; checkedAt: string | null; checkedByName: string | null;
};
export type DocReminder = { id: string; channel: "whatsapp" | "email"; items: string[]; sentAt: string; sentByName: string | null };
export type OrderDocuments = { items: OrderDocItem[]; missing: string[]; reminders: DocReminder[] };
export type MissingRow = {
  orderId: string; orderNumber: string; candidateId: string; fileNo: string | null; candidateName: string; serviceId: string; serviceName: string;
  missing: string[]; lastReminderAt: string | null; whatsapp: string | null; email: string | null;
};

/** The reminder text: the list of what is still missing, signed with the office contact. */
export function reminderText(tpl: { hello: string; helloName: string; body: string; closing: string }, name: string | null, service: string, items: string[], contact: string = `${OFFICE.whatsapp} · ${OFFICE.email}`): string {
  const hello = name ? tpl.helloName.replace("{name}", name) : tpl.hello;
  return [hello, "", tpl.body.replace("{service}", service), ...items.map((i) => `- ${i}`), "", tpl.closing,
    contact].join("\n");
}

/** wa.me link (digits only, international form) that opens WhatsApp with the text ready; null when the number is unusable. */
export function whatsappLink(phone: string | null, text: string): string | null {
  const digits = (phone ?? "").replace(/^\+/, "").replace(/^00/, "").replace(/\D/g, "");
  return digits.length >= 8 ? `https://wa.me/${digits}?text=${encodeURIComponent(text)}` : null;
}

export function mailLink(email: string | null, subject: string, text: string): string | null {
  return email && email.includes("@") ? `mailto:${email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}` : null;
}
