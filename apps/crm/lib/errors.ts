import { ApiError } from "./api";
import type { Dict } from "./i18n";

/** Translate an API failure into a safe, human message. Unknown codes fall back to a generic line — never raw server text. */
export function errorMessage(t: Dict, e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === "network") return t.errors["network"]!;
    const base = t.errors[e.code] ?? t.errors["generic"]!;
    // The share rule names the candidates with no consent, so staff know whose to record.
    const files = e.code === "rule.consent_missing" ? e.extra["fileNos"] : null;
    return Array.isArray(files) && files.length ? `${base} ${files.join(", ")}` : base;
  }
  return t.errors["generic"]!;
}

/** Field-level validation messages from a 422 response, keyed by field path. */
export function fieldErrors(e: unknown): Record<string, string> {
  if (!(e instanceof ApiError) || e.code !== "validation.failed") return {};
  const issues = (e.extra["issues"] as Array<{ path: string; message: string }> | undefined) ?? [];
  return Object.fromEntries(issues.map((i) => [i.path, i.message]));
}
