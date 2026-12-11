/**
 * "Back to results" (blueprint §19, T27): the candidate list remembers, for this browser tab only, the exact list a file
 * was opened from (search, filters, view), how many rows were loaded and the scroll position. Only ids are kept — never
 * names or other data — and the list is always fetched again on return, so a file whose access was withdrawn never
 * reappears from a stale copy.
 */
export type ListReturn = { url: string; ids: string[]; loaded: number; scrollY: number };
const KEY = "gb.candidates.return";

export function rememberList(v: ListReturn) {
  try { sessionStorage.setItem(KEY, JSON.stringify(v)); } catch { /* storage blocked: plain back link */ }
}

export function readList(): ListReturn | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
    if (v && typeof v.url === "string" && v.url.startsWith("/candidates") && Array.isArray(v.ids)
        && typeof v.loaded === "number" && typeof v.scrollY === "number") return v as ListReturn;
  } catch { /* ignore */ }
  return null;
}
