"use client";
import { useEffect, useState } from "react";
import { OFFICE } from "@/lib/brand";
import { api } from "@/lib/api";

// The company's contact lines as the owner entered them (Company page). A field the owner has not filled in keeps the office default from
// lib/brand.ts, so nothing is blank and nothing changes until the owner changes it. Works on public pages too (no sign-in needed).
export type Office = { address: string; city: string; email: string; whatsapp: string; phone: string | null; website: string | null; legalName: string | null };
type PublicCompany = { legalName: string | null; address: string | null; city: string | null; email: string | null; phone: string | null; whatsapp: string | null; website: string | null };

const DEFAULT: Office = { ...OFFICE, phone: null, website: null, legalName: null };
let last: Office = DEFAULT;

export const mergeOffice = (c: PublicCompany | null): Office => ({
  address: c?.address ?? OFFICE.address, city: c?.city ?? OFFICE.city, email: c?.email ?? OFFICE.email, whatsapp: c?.whatsapp ?? OFFICE.whatsapp,
  phone: c?.phone ?? null, website: c?.website ?? null, legalName: c?.legalName ?? null,
});

export function useOffice(): Office {
  const [office, setOffice] = useState<Office>(last);
  useEffect(() => {
    let live = true;
    api<{ company: PublicCompany | null }>("/api/v1/public/company")
      .then((r) => { last = mergeOffice(r.company); if (live) setOffice(last); })
      .catch(() => { /* keep what we have: the defaults */ });
    return () => { live = false; };
  }, []);
  return office;
}
