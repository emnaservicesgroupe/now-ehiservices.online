/**
 * State update that merges `p` into the latest state, not a stale copy.
 * `p` is evaluated when the event fires (so input values are read before React
 * restores a controlled input), and the merge runs on the current state, so an
 * async load that sets another field in the same tick is never overwritten.
 */
export function patch<T>(p: Partial<NoInfer<T>>): (f: T) => T {
  return (f) => ({ ...f, ...p });
}
