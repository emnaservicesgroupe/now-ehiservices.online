/** Flag emoji for an ISO 3166-1 alpha-2 code (two regional-indicator letters). Shown next to the country name, never alone:
 *  some systems (Windows) draw the two letters instead of a flag, and screen readers skip it (aria-hidden at the call site). */
export function flagEmoji(code: string | null | undefined): string {
  if (!code || !/^[A-Z]{2}$/.test(code)) return "";
  return String.fromCodePoint(...[...code].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65));
}
