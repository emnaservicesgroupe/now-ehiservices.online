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

export async function api<T>(path: string, opts: Opts = {}): Promise<T> {
  const doFetch = () => send(path, {
    method: opts.method ?? "GET",
    headers: {
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      ...(opts.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });

  let res = await doFetch();
  if (res.status === 401) {
    const err = await toError(res.clone());
    if (err.code === "auth.invalid_token" && (await refreshSession())) res = await doFetch(); // silent renewal, once
  }
  if (!res.ok) throw await toError(res);
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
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
