// The company's public contact details, as the owner gave them. One place, so the contact page, the footer and any future
// page show the same numbers. These are public business contacts, not personal data.

export const CONTACT = {
  whatsappDisplay: "+355 68 445 1527",
  whatsappDigits: "355684451527", // international format without "+" or spaces, as wa.me expects
  email: "info@globebridgesolutions.cloud",
} as const;

/** Opens a WhatsApp chat with the company (a click-to-chat link; it does not sync or read any conversation). */
export const whatsappUrl = (text?: string): string =>
  `https://wa.me/${CONTACT.whatsappDigits}${text ? `?text=${encodeURIComponent(text)}` : ""}`;

export const mailtoUrl = (): string => `mailto:${CONTACT.email}`;
