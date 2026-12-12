/** Browser API client. The short-lived access token lives ONLY in memory (never localStorage); the refresh token is an HttpOnly cookie JS cannot read. */

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

let accessToken: string | null = null;
let refreshInFlight: Promise<SessionInfo | null> | null = null;

export type SessionInfo = { accessToken: string; user: { id: string; email: string; displayName: string; isOwner: boolean } };

export const setAccessToken = (t: string | null) => { accessToken = t; };
export const hasAccessToken = () => accessToken !== null;

async function toError(res: Response): Promise<ApiError> {
  let body: any = null;
  try { body = await res.json(); } catch { /* non-JSON error page from a proxy */ }
  const e = body?.error;
  return new ApiError(res.status, e?.code ?? "generic", e?.message ?? res.statusText, e ?? {});
}

// The CSRF header is mandatory on credential/cookie routes. Content-Type is added ONLY when there is a JSON body:
// a bodyless POST that claims application/json is rejected by the server (400), which once broke session restore.
const browserHeaders = { "x-gb-csrf": "1" };
const jsonHeaders = { ...browserHeaders, "content-type": "application/json" };

async function send(path: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(path, { credentials: "same-origin", ...init });
  } catch {
    throw new ApiError(0, "network", "network");
  }
}

/** Restores a session from the HttpOnly refresh cookie. Concurrent callers share one request (refresh tokens are single-use). */
export function refreshSession(): Promise<SessionInfo | null> {
  refreshInFlight ??= (async () => {
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await send("/api/v1/auth/refresh", { method: "POST", headers: browserHeaders });
        if (res.ok) {
          const s = (await res.json()) as SessionInfo;
          accessToken = s.accessToken;
          return s;
        }
        const err = await toError(res);
        if (err.code === "auth.refresh_race" && attempt === 0) { await new Promise((r) => setTimeout(r, 400)); continue; }
        accessToken = null;
        return null;
      }
      return null;
    } catch {
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

type Opts = { method?: string; body?: unknown; idempotencyKey?: string };

/** One place that attaches the in-memory token and silently renews it once on expiry. */
async function authed(path: string, build: () => RequestInit): Promise<Response> {
  const doFetch = () => {
    const init = build();
    return send(path, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) } });
  };
  let res = await doFetch();
  if (res.status === 401) {
    const err = await toError(res.clone());
    if (err.code === "auth.invalid_token" && (await refreshSession())) res = await doFetch(); // silent renewal, once
  }
  return res;
}

export async function api<T>(path: string, opts: Opts = {}): Promise<T> {
  const res = await authed(path, () => ({
    method: opts.method ?? "GET",
    headers: {
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  }));
  if (!res.ok) throw await toError(res);
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

/** Authenticated download of a file (the token is in memory, so a plain <img src> or <a href> cannot be used). */
export async function apiBlob(path: string): Promise<{ blob: Blob; filename: string | null }> {
  const res = await authed(path, () => ({ method: "GET" }));
  if (!res.ok) throw await toError(res);
  const m = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "");
  return { blob: await res.blob(), filename: m?.[1] ?? null };
}

/** A POST whose answer is a file (an export). Also returns how many picked records the server left out. */
export async function apiPostBlob(path: string, body: unknown): Promise<{ blob: Blob; filename: string | null; skipped: number }> {
  const res = await authed(path, () => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  if (!res.ok) throw await toError(res);
  const m = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "");
  return { blob: await res.blob(), filename: m?.[1] ?? null, skipped: Number(res.headers.get("x-gb-skipped") ?? 0) };
}

/** Upload a file as-is (raw bytes, not multipart/base64). */
export async function apiUpload<T>(path: string, file: File, contentType: string = file.type, headers: Record<string, string> = {}): Promise<T> {
  const res = await authed(path, () => ({ method: "POST", headers: { ...headers, "content-type": contentType }, body: file }));
  if (!res.ok) throw await toError(res);
  return (await res.json()) as T;
}

/** Upload a document as raw bytes. The server decides what the file really is from its content, so the browser's idea of its type is not sent. */
export async function apiUploadBinary<T>(path: string, file: File): Promise<T & { replayed: boolean }> {
  const res = await authed(path, () => ({ method: "POST", headers: { "content-type": "application/octet-stream" }, body: file }));
  if (!res.ok) throw await toError(res);
  return { ...((await res.json()) as T), replayed: res.headers.get("idempotency-replayed") === "true" };
}

export async function loginRequest(email: string, password: string, totp?: string) {
  const res = await send("/api/v1/auth/login", { method: "POST", headers: jsonHeaders, body: JSON.stringify({ email, password, ...(totp ? { totp } : {}) }) });
  if (!res.ok) throw await toError(res);
  const body = (await res.json()) as SessionInfo & { mfa: { enrolled: boolean; required: boolean; passed: boolean } };
  accessToken = body.accessToken;
  return body;
}

export async function logoutRequest() {
  try { await send("/api/v1/auth/logout", { method: "POST", headers: browserHeaders }); } finally { accessToken = null; }
}
