export type CandidateShare = {
  id: string; employer: { id: string; name: string }; hideContacts: boolean; note: string | null; expiresAt: string; createdAt: string;
  createdByName: string | null; revokedAt: string | null; candidates: { id: string; name: string; fileNo: string | null }[];
  views: number; lastViewedAt: string | null; state: "active" | "expired" | "revoked"; token?: string;
};

export type SharedCandidate = {
  id: string; fileNo: string | null; givenNames: string; familyName: string; sex: "male" | "female" | null; age: number | null;
  nationality: string | null; profession: string | null; destinationCountry: string | null; passportValidUntil: string | null;
  hasPhoto: boolean; contacts: { kind: "phone" | "whatsapp" | "email"; value: string }[] | null;
};
export type SharedPage = {
  company: string; employer: string; note: string | null; expiresAt: string; hideContacts: boolean; candidates: SharedCandidate[];
};

/** The link the employer opens. The token is shown only once, right after the share is made. */
export const shareUrl = (token: string) => `${typeof window === "undefined" ? "" : window.location.origin}/s/${token}`;
