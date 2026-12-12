import type { TrackingPage } from "./tracking";
import { ApiError } from "./api";

/** The candidate portal: what staff see (access state, files waiting) and what the candidate sees (their page, what they can still send). */
export type PortalAccessInfo = {
  issuedAt: string; expiresAt: string; expired: boolean; locked: boolean; failedAttempts: number; lastLoginAt: string | null; issuedByName: string | null;
};
export type PortalUploadState = "pending" | "accepted" | "rejected";
export type PortalStaffUpload = {
  id: string; kind: string; name: string; contentType: string; byteSize: number; uploadedAt: string; status: PortalUploadState;
  rejectReason: string | null; scanned: boolean; pages: number | null;
};
export type PortalStaffView = { access: PortalAccessInfo | null; uploads: PortalStaffUpload[] };

export type PortalUploadable = { kind: string; label: string; status: "missing" | "rejected" | "expired" };
export type PortalMine = { kind: string; name: string; status: PortalUploadState; at: string; reason: string | null };
export type PortalPage = TrackingPage & { uploadable: PortalUploadable[]; uploads: PortalMine[] };

/** The same ten kinds the server accepts from a candidate (apps/api/src/portal.ts). */
export const PORTAL_KINDS = ["passport_scan", "visa", "residence_permit", "national_id", "driving_licence", "cv", "birth_certificate",
  "diploma", "experience_certificate", "professional_certificate"] as const;

export const portalUrl = () => `${typeof window === "undefined" ? "" : window.location.origin}/portal`;

const TOKEN_KEY = "gb_portal";
/** The 30-minute portal session token lives in this tab only (sessionStorage); closing the tab ends it. */
export const portalToken = {
  get: (): string | null => { try { return window.sessionStorage.getItem(TOKEN_KEY); } catch { return null; } },
  set: (v: string) => { try { window.sessionStorage.setItem(TOKEN_KEY, v); } catch { /* private mode: the session simply lasts this page view */ } },
  clear: () => { try { window.sessionStorage.removeItem(TOKEN_KEY); } catch { /* nothing to clear */ } },
};

/** The portal talks to the public API only: no staff session and no cookies. Every write carries the CSRF header. */
export async function portalFetch<T>(path: string, init: { method?: string; token?: string | null; body?: BodyInit | null; json?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = { "x-gb-csrf": "1" };
  if (init.token) headers["x-portal-token"] = init.token;
  let body: BodyInit | null | undefined = init.body;
  if (init.json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(init.json); }
  else if (init.body) headers["content-type"] = "application/octet-stream";
  let res: Response;
  try { res = await fetch(path, { method: init.method ?? "GET", headers, body, cache: "no-store" }); }
  catch { throw new ApiError(0, "network", "network"); }
  if (!res.ok) {
    let b: { error?: { code?: string; message?: string } } | null = null;
    try { b = await res.json(); } catch { /* proxy error page */ }
    throw new ApiError(res.status, b?.error?.code ?? "generic", b?.error?.message ?? res.statusText, b?.error ?? {});
  }
  return (await res.json()) as T;
}
