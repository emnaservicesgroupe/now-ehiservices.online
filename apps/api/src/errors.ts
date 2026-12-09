import type { ZodType } from "zod";

/** Every deliberate API failure. `code` is stable for clients; `message` is safe to show (never contains internals). */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export const unauthorized = (code = "auth.unauthorized", message = "Authentication required.") => new HttpError(401, code, message);
export const forbidden = (code = "auth.forbidden", message = "You do not have permission to do this.") => new HttpError(403, code, message);
export const notFound = (what = "Resource") => new HttpError(404, "not_found", `${what} not found.`);

/** Validate untrusted input. Only field paths and validator messages are returned — never the submitted values. */
export function parse<T>(schema: ZodType<T>, data: unknown): T {
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  throw new HttpError(422, "validation.failed", "The request is invalid.", {
    issues: r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  });
}
