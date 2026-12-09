/** Agency hierarchy rules (BR-40, docs/04 §6). Parent/child never grants access by itself. */

export type ParentMap = ReadonlyMap<string, string | null>;

/** True if making `newParent` the parent of `node` would create a cycle (or self-parent). */
export function wouldCreateCycle(parentOf: ParentMap, node: string, newParent: string | null): boolean {
  if (newParent === null) return false;
  const seen = new Set<string>();
  for (let cur: string | null | undefined = newParent; cur != null; cur = parentOf.get(cur)) {
    if (cur === node) return true;
    if (seen.has(cur)) return true; // pre-existing cycle in data: refuse to extend it
    seen.add(cur);
  }
  return false;
}

export function isDescendant(parentOf: ParentMap, ancestor: string, node: string): boolean {
  const seen = new Set<string>();
  for (let cur = parentOf.get(node); cur != null && !seen.has(cur); cur = parentOf.get(cur)) {
    if (cur === ancestor) return true;
    seen.add(cur);
  }
  return false;
}

export type AgencyScopeGrant = Readonly<{
  parent: string; // the agency receiving access
  child: string; // the node being opened
  access: "read" | "manage";
  includeDescendants: boolean;
  revoked?: boolean;
}>;

export type AgencyAccess = "none" | "read" | "manage";

/**
 * Own node → manage. A descendant is visible only through an explicit grant.
 * Parents, siblings and unrelated agencies → none.
 */
export function agencyAccess(
  actorAgency: string,
  target: string,
  parentOf: ParentMap,
  grants: readonly AgencyScopeGrant[],
): AgencyAccess {
  if (actorAgency === target) return "manage";
  let best: AgencyAccess = "none";
  for (const g of grants) {
    if (g.revoked || g.parent !== actorAgency) continue;
    const covers = g.child === target || (g.includeDescendants && isDescendant(parentOf, g.child, target));
    if (!covers) continue;
    if (g.access === "manage") return "manage";
    best = "read";
  }
  return best;
}
