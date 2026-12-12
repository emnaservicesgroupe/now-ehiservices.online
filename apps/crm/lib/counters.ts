/**
 * The operating numbers on the dashboard. Each number is the total of the very same list its link opens (same endpoint, same
 * filter, same row security), so the number and the list cannot disagree: there is no separate "dashboard query". A test checks
 * that every link carries exactly the filter of its counter and that the numbers match the database.
 */
export type CounterDef = { key: string; perm: string; endpoint: (entityId: string) => string | null; href: string; count: (r: any) => number };

export const COUNTERS: CounterDef[] = [
  { key: "newCandidates", perm: "candidate:view", endpoint: () => "/api/v1/candidates?limit=1&createdWithinDays=7", href: "/candidates?createdWithinDays=7", count: (r) => r.total },
  { key: "waitingReview", perm: "application:view", endpoint: () => "/api/v1/candidates?limit=1&applicationStatus=waiting_review", href: "/candidates?applicationStatus=waiting_review", count: (r) => r.total },
  { key: "approved", perm: "application:view", endpoint: () => "/api/v1/candidates?limit=1&applicationStatus=accepted", href: "/candidates?applicationStatus=accepted", count: (r) => r.total },
  { key: "rejected", perm: "application:view", endpoint: () => "/api/v1/candidates?limit=1&applicationStatus=rejected", href: "/candidates?applicationStatus=rejected", count: (r) => r.total },
  { key: "waitingVisa", perm: "application:view", endpoint: () => "/api/v1/candidates?limit=1&applicationStatus=visa_applied", href: "/candidates?applicationStatus=visa_applied", count: (r) => r.total },
  { key: "visaIssued", perm: "application:view", endpoint: () => "/api/v1/candidates?limit=1&applicationStatus=visa_received", href: "/candidates?applicationStatus=visa_received", count: (r) => r.total },
  { key: "completed", perm: "application:view", endpoint: () => "/api/v1/candidates?limit=1&applicationStatus=travelled", href: "/candidates?applicationStatus=travelled", count: (r) => r.total },
  { key: "missingDocuments", perm: "candidate:view", endpoint: (e) => (e ? `/api/v1/missing-documents?legalEntityId=${e}` : null), href: "/missing-documents", count: (r) => r.items.length },
  { key: "openJobs", perm: "job:view", endpoint: () => "/api/v1/jobs?limit=1&status=published", href: "/jobs?status=published", count: (r) => r.total },
  { key: "sentToEmployers", perm: "application:view", endpoint: () => "/api/v1/candidates?limit=1&applicationStatus=any", href: "/candidates?applicationStatus=any", count: (r) => r.total },
  { key: "interviewsPending", perm: "employer_request:view", endpoint: () => "/api/v1/interviews?scope=upcoming&limit=1", href: "/interviews", count: (r) => r.total },
];

