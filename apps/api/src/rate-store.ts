import type { Pool } from "pg";
import { sha256Hex } from "./security";

type Cb = (err: Error | null, res?: { current: number; ttl: number }) => void;
type RouteOptions = { routeInfo?: { method?: string | string[]; url?: string } };

/** Stale rows are swept once every this many shared-store hits (one indexed DELETE). */
const SWEEP_EVERY = 500;
/** The plugin passes the merged route parameters, which carry `routeInfo` (method + url) at runtime. */
const routeKey = (opts: object) => { const o = opts as RouteOptions; return `${String(o.routeInfo?.method ?? "")} ${o.routeInfo?.url ?? ""}`; };

/**
 * Store for @fastify/rate-limit in which the per-route limits are counted in PostgreSQL, so every API replica
 * enforces the SAME limit (with in-memory counting, 2 replicas meant twice the configured limit).
 *
 * - The plugin-wide (global) limit stays in memory on purpose: it runs on every request and is only a coarse
 *   per-replica guard. Routes with their own limit (login, refresh, public form) get a store through `child()`,
 *   and those are counted in the database.
 * - The window uses the database clock, so replicas with skewed clocks still agree.
 * - Keys are hashed: the table never holds a client IP.
 */
export function pgRateLimitStore(pool: Pool) {
  let calls = 0;

  class SharedStore {
    constructor(private readonly prefix: string) {}
    incr(key: string, cb: Cb, timeWindow: number) {
      pool.query(
        `INSERT INTO rate_limit_hits AS r (key, window_start, hits) VALUES ($1, clock_timestamp(), 1)
         ON CONFLICT (key) DO UPDATE SET
           hits         = CASE WHEN r.window_start + make_interval(secs => $2::float8 / 1000) <= clock_timestamp() THEN 1 ELSE r.hits + 1 END,
           window_start = CASE WHEN r.window_start + make_interval(secs => $2::float8 / 1000) <= clock_timestamp() THEN clock_timestamp() ELSE r.window_start END
         RETURNING hits,
           GREATEST(0, EXTRACT(EPOCH FROM (window_start + make_interval(secs => $2::float8 / 1000) - clock_timestamp())) * 1000)::float8 AS ttl`,
        [sha256Hex(`${this.prefix}|${key}`), timeWindow],
      ).then((res) => {
        const row = res.rows[0];
        cb(null, { current: Number(row.hits), ttl: Math.ceil(Number(row.ttl)) });
        if (++calls % SWEEP_EVERY === 0) {
          void pool.query("DELETE FROM rate_limit_hits WHERE window_start < clock_timestamp() - interval '1 day'").catch(() => undefined);
        }
      }, (err: Error) => cb(err));
    }
    child(o: object) { return new SharedStore(routeKey(o)); }
  }

  /** Root store: the global limit, in memory. */
  return class MemoryStore {
    private readonly hits = new Map<string, { n: number; start: number }>();
    incr(key: string, cb: Cb, timeWindow: number) {
      const now = Date.now();
      let e = this.hits.get(key);
      if (!e || e.start + timeWindow <= now) { e = { n: 0, start: now }; this.hits.set(key, e); }
      e.n++;
      if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.start + timeWindow <= now) this.hits.delete(k);
      cb(null, { current: e.n, ttl: e.start + timeWindow - now });
    }
    child(o: object) { return new SharedStore(routeKey(o)); }
  };
}
