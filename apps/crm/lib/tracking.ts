/** The candidate's private tracking link: what staff see about it, and what the candidate sees through it. */
export type TrackingLinkInfo = {
  createdAt: string; expiresAt: string; expired: boolean; createdByName: string | null; views: number; lastViewedAt: string | null;
};
export type TrackingMoney = {
  price: number | string | null; currency: string | null; paid: number | string; waiting: number | string; remaining: number | string; paidInFull: boolean;
};
export type TrackingDocument = { label: string; optional: boolean; status: "received" | "missing" | "rejected" | "expired" };
export type TrackingService = {
  number: string; name: string; country: string | null; paidBy: "candidate" | "agency"; money: TrackingMoney | null; documents: TrackingDocument[];
};
export type TrackingApplication = { employer: string; position: string | null; status: string; since: string | null };
export type TrackingPage = {
  company: string; fileNo: string | null; givenNames: string; destinationCountry: string | null; expiresAt: string;
  applications: TrackingApplication[]; services: TrackingService[];
};

export const trackingUrl = (code: string) => `${typeof window === "undefined" ? "" : window.location.origin}/t/${code}`;
