/**
 * End-to-end check of the CRM in a REAL browser against the REAL API + PostgreSQL (synthetic data from dev-stack).
 *   tsx tests/e2e/crm.e2e.ts <login-file.json> <screenshots-dir>
 * Exits non-zero on the first failed assertion. Not part of `pnpm test` (needs the stack running); CI runs it in a job.
 */
import { createRequire } from "node:module";
import { readFile, mkdir } from "node:fs/promises";
import assert from "node:assert/strict";
import { base32Decode, hotp } from "../../apps/api/src/security";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright") as typeof import("playwright");
const { AxeBuilder } = require("@axe-core/playwright") as typeof import("@axe-core/playwright");

const [loginFile, shotDir] = process.argv.slice(2);
if (!loginFile || !shotDir) throw new Error("usage: crm.e2e <login-file.json> <screenshots-dir>");
await mkdir(shotDir, { recursive: true });
const seed = JSON.parse(await readFile(loginFile, "utf8")) as { userLogin: string; users: Record<"owner" | "alice" | "bob", { email: string }> };

const BASE = "http://localhost:3000";
const browser = await chromium.launch();
const results: string[] = [];
const ok = (name: string) => { results.push(name); console.log("  ✓", name); };

async function signIn(page: import("playwright").Page, email: string, totp?: string) {
  await page.goto(`${BASE}/login`);
  await page.getByLabel(/^Email$/).fill(email);
  await page.getByLabel(/^Password$/).fill(seed.userLogin);
  if (totp) {
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByLabel("Verification code").fill(totp);
  }
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function a11y(page: import("playwright").Page, label: string) {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const bad = r.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  assert.equal(bad.length, 0, `axe (${label}): ${bad.map((v) => `${v.id} [${v.nodes.map((n) => n.target.join(" ")).join(" | ")}]`).join("; ")}`);
  ok(`accessibility: no serious/critical violations — ${label}`);
}

try {
  // ------------------------------------------------------------------ 1. unauthenticated
  const anon = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const p0 = await anon.newPage();
  await p0.goto(`${BASE}/candidates`);
  await p0.waitForURL(/\/login$/);
  ok("unauthenticated visit to a protected page redirects to /login");
  await p0.screenshot({ path: `${shotDir}/01-login-desktop-en.png` });
  await a11y(p0, "login (EN, desktop)");

  await p0.getByLabel(/^Email$/).fill(seed.users.alice.email);
  await p0.getByLabel(/^Password$/).fill("definitely-wrong");
  await p0.getByRole("button", { name: "Sign in" }).click();
  await p0.getByRole("alert").filter({ hasText: "Email or password is incorrect." }).waitFor();
  ok("wrong sign-in shows a generic, translated error");

  // Arabic + RTL
  await p0.getByRole("button", { name: "العربية" }).first().click();
  await p0.waitForLoadState("load");
  assert.equal(await p0.locator("html").getAttribute("dir"), "rtl");
  assert.equal(await p0.locator("html").getAttribute("lang"), "ar");
  await p0.screenshot({ path: `${shotDir}/02-login-desktop-ar-rtl.png` });
  await a11y(p0, "login (AR, RTL)");
  ok("Arabic switches the document to RTL");
  await anon.close();

  // ------------------------------------------------------------------ 2. owner: forced MFA enrollment
  const ownerCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const owner = await ownerCtx.newPage();
  await signIn(owner, seed.users.owner.email);
  await owner.waitForURL(/\/security\/mfa$/);
  ok("owner (MFA required) is forced to set up two-factor before anything else");
  await owner.goto(`${BASE}/candidates`);
  await owner.waitForURL(/\/security\/mfa$/);
  ok("owner cannot reach business pages until MFA is confirmed");

  await owner.getByRole("button", { name: "Start setup" }).click();
  await owner.getByText("Can't scan? Enter this key manually").click();
  const key = (await owner.locator("details p").innerText()).trim();
  assert.match(key, /^[A-Z2-7]{32}$/);
  await owner.locator("img[alt='QR']").waitFor();
  await owner.screenshot({ path: `${shotDir}/03-mfa-setup.png` });
  await a11y(owner, "MFA setup");
  let clock = Date.now();
  await owner.getByLabel("6-digit code").fill("000000");
  await owner.getByRole("button", { name: "Confirm and continue" }).click();
  await owner.getByRole("alert").filter({ hasText: "incorrect" }).waitFor();
  ok("a wrong TOTP code is rejected");
  await owner.getByLabel("6-digit code").fill(hotp(base32Decode(key), BigInt(Math.floor(clock / 1000 / 30))));
  await owner.getByRole("button", { name: "Confirm and continue" }).click();
  await owner.getByText("Two-factor authentication is on.").waitFor();
  await owner.waitForURL(`${BASE}/`);
  ok("a correct TOTP code completes enrollment and unlocks the app");

  // ------------------------------------------------------------------ 3. alice: create / list / edit
  const aliceCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const alice = await aliceCtx.newPage();
  await signIn(alice, seed.users.alice.email);
  await alice.waitForURL(`${BASE}/`);
  await alice.getByRole("heading", { name: "Dashboard" }).waitFor();
  await alice.getByText("No candidates yet").first().waitFor();
  await alice.screenshot({ path: `${shotDir}/04-dashboard-empty.png` });
  await a11y(alice, "dashboard (empty)");
  ok("staff sign in; dashboard shows an honest empty state");

  await alice.getByRole("link", { name: "Candidates" }).first().click();
  await alice.getByText("No candidates yet").waitFor();
  await alice.getByRole("link", { name: "Add candidate" }).click();
  await alice.getByRole("heading", { name: "New candidate" }).waitFor();
  await alice.getByRole("button", { name: "Create candidate" }).click();
  await alice.getByRole("alert").first().waitFor();
  ok("submitting an empty form shows validation errors, nothing is created");
  await alice.getByLabel(/Given names/).fill("Ahmed");
  await alice.getByLabel(/Family name/).fill("Ben Ali");
  await alice.getByLabel("Sex").selectOption("male");
  await alice.screenshot({ path: `${shotDir}/05-new-candidate.png` });
  await a11y(alice, "new candidate form");
  await alice.getByRole("button", { name: "Create candidate" }).dblclick(); // double-click must not create two
  await alice.waitForURL(/\/candidates\/[0-9a-f-]{36}\?created=1$/);
  const detailUrl = alice.url().split("?")[0]!;
  const fileNo = (await alice.locator("p span.font-mono").first().innerText()).trim();
  assert.match(fileNo, /^GB-\d{4}-\d{6}$/);
  await alice.getByText(`Candidate ${fileNo} created.`).waitFor();
  ok(`candidate created (double-click safe), file number ${fileNo}`);

  for (const [g, f, s] of [["Fatma", "Trabelsi", "female"], ["Karim", "Haddad", "male"]] as const) {
    await alice.goto(`${BASE}/candidates/new`);
    await alice.getByLabel(/Given names/).fill(g);
    await alice.getByLabel(/Family name/).fill(f);
    await alice.getByLabel("Sex").selectOption(s);
    await alice.getByRole("button", { name: "Create candidate" }).click();
    await alice.waitForURL(/created=1$/);
  }
  await alice.goto(`${BASE}/candidates`);
  await alice.getByText("Showing 3 of 3").waitFor();
  assert.equal(await alice.locator("tbody tr").count(), 3);
  await alice.screenshot({ path: `${shotDir}/06-candidates-desktop.png` });
  await a11y(alice, "candidates list (desktop)");
  ok("list shows exactly the 3 candidates created (no duplicate from the double-click)");

  await alice.getByLabel("Sex").selectOption("female");
  await alice.getByText("Showing 1 of 1").waitFor();
  ok("sex filter updates the list and the exact count");
  await alice.getByLabel("Sex").selectOption("");
  await alice.getByPlaceholder("Search name or file number").fill("haddad");
  await alice.getByRole("button", { name: "Search" }).click();
  await alice.getByText("Showing 1 of 1").waitFor();
  ok("search narrows by name");

  // ------------------------------------------------------------------ 4. optimistic-lock conflict between two editors
  await alice.goto(detailUrl);
  await alice.getByLabel(/Given names/).waitFor();
  const alice2 = await aliceCtx.newPage();
  await alice2.goto(detailUrl);
  await alice2.getByLabel(/Given names/).fill("Ahmed Second-Editor");
  await alice2.getByRole("button", { name: "Save changes" }).click();
  await alice2.getByText("Changes saved.").waitFor();
  await alice.getByLabel(/Given names/).fill("Ahmed Lost-Update");
  await alice.getByRole("button", { name: "Save changes" }).click();
  await alice.getByRole("alert").filter({ hasText: "Someone else changed this record" }).waitFor();
  await alice.screenshot({ path: `${shotDir}/07-edit-conflict.png` });
  ok("a stale edit is refused with a clear conflict message (no silent overwrite)");
  await alice.getByRole("button", { name: "Reload latest" }).click();
  await alice.waitForFunction(() => (document.getElementById("givenNames") as HTMLInputElement | null)?.value === "Ahmed Second-Editor");
  ok("reload shows the other editor's version");
  await alice2.close();

  // ------------------------------------------------------------------ 5. bob cannot see alice's data
  const bobCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const bob = await bobCtx.newPage();
  await signIn(bob, seed.users.bob.email);
  await bob.waitForURL(`${BASE}/`);
  await bob.goto(`${BASE}/candidates`);
  await bob.getByText("No candidates yet").waitFor();
  await bob.goto(detailUrl);
  await bob.getByText("does not exist or you do not have access").waitFor();
  assert.equal(await bob.getByText("Ahmed").count(), 0);
  ok("STAFF ISOLATION in the UI: Bob sees an empty list and gets 'not found' on Alice's record URL");

  // ------------------------------------------------------------------ 6. session behaviour
  await alice.reload();
  await alice.getByLabel(/Given names/).waitFor();
  ok("page reload keeps the session (refresh cookie restores the in-memory token)");
  const cookies = await aliceCtx.cookies();
  const rt = cookies.find((c) => c.name === "gb_refresh")!;
  assert.ok(rt.httpOnly && rt.sameSite === "Strict" && rt.path === "/api/v1/auth");
  const storage = await alice.evaluate(() => JSON.stringify({ l: { ...localStorage }, s: { ...sessionStorage } }));
  assert.ok(!/eyJ/.test(storage), "no JWT may be persisted in web storage");
  assert.ok(!(await alice.evaluate(() => document.cookie)).includes("gb_refresh"), "refresh cookie must be invisible to JS");
  ok("refresh cookie is HttpOnly + SameSite=Strict; no token in localStorage/sessionStorage; cookie invisible to JavaScript");

  await alice.getByRole("button", { name: "Sign out" }).click();
  await alice.waitForURL(/\/login$/);
  await alice.goBack();
  await alice.waitForURL(/\/login$/);
  ok("sign-out ends the session; the back button cannot resurrect it");

  // ------------------------------------------------------------------ 7. mobile + RTL layouts
  const mob = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const m = await mob.newPage();
  await signIn(m, seed.users.alice.email);
  await m.waitForURL(`${BASE}/`);
  await m.screenshot({ path: `${shotDir}/08-dashboard-mobile.png` });
  await m.getByRole("button", { name: "Menu" }).click();
  await m.getByRole("link", { name: "Candidates" }).first().click();
  await m.getByText("Showing 3 of 3").waitFor();
  assert.equal(await m.locator("table").isVisible(), false);
  assert.equal(await m.locator("ul.md\\:hidden li").count(), 3);
  const overflow = await m.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, `no horizontal scroll on mobile (overflow ${overflow}px)`);
  await m.screenshot({ path: `${shotDir}/09-candidates-mobile-cards.png` });
  await a11y(m, "candidates (mobile cards)");
  ok("mobile: table becomes cards, drawer navigation works, no horizontal overflow");

  await m.getByRole("button", { name: "العربية" }).click();
  await m.waitForLoadState("load");
  await m.getByText("عرض 3 من 3").waitFor();
  assert.equal(await m.locator("html").getAttribute("dir"), "rtl");
  const overflowAr = await m.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflowAr <= 1, `no horizontal scroll in RTL (overflow ${overflowAr}px)`);
  await m.screenshot({ path: `${shotDir}/10-candidates-mobile-ar-rtl.png` });
  await a11y(m, "candidates (mobile, AR RTL)");
  ok("Arabic RTL on mobile renders correctly with no overflow");

  // ------------------------------------------------------------------ 8. PUBLIC WEBSITE → CRM inbox (the vertical slice)
  const WEB = "http://localhost:3001";
  const vis = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const w = await vis.newPage();
  await w.goto(`${WEB}/en`);
  await w.getByRole("heading", { level: 1, name: "A clear path from application to arrival" }).waitFor();
  assert.equal(await w.locator("html").getAttribute("lang"), "en");
  await w.screenshot({ path: `${shotDir}/11-site-home-en.png`, fullPage: true });
  await a11y(w, "website home (EN)");
  // honesty rules: no invented numbers/testimonials; the limits notice is present
  const bodyText = await w.locator("body").innerText();
  assert.ok(/cannot guarantee a job, a visa or a permit/i.test(bodyText), "limits notice must be visible on the home page");
  assert.ok(!/\b\d{2,}\s*(\+|%)/.test(bodyText) && !/testimonial|trusted by|\d+\s+years/i.test(bodyText), "no invented statistics or testimonials");
  ok("website home renders, states what the company does NOT promise, and contains no invented statistics/testimonials");

  for (const p of ["services", "employers", "agencies", "about", "privacy", "contact"]) {
    await w.goto(`${WEB}/en/${p}`);
    await w.locator("h1").first().waitFor();
    await a11y(w, `website /${p} (EN)`);
  }
  await w.goto(`${WEB}/ar`);
  assert.equal(await w.locator("html").getAttribute("dir"), "rtl");
  await w.getByRole("heading", { level: 1, name: "طريق واضح من التقديم إلى الوصول" }).waitFor();
  await w.screenshot({ path: `${shotDir}/12-site-home-ar-rtl.png`, fullPage: true });
  await a11y(w, "website home (AR, RTL)");
  await w.goto(`${WEB}/ar/services`);
  await a11y(w, "website services (AR, RTL)");
  ok("Arabic website is RTL, translated and accessible");

  // language switch keeps the page
  await w.goto(`${WEB}/en/services`);
  await w.getByRole("link", { name: "العربية" }).first().click();
  await w.waitForURL(`${WEB}/ar/services`);
  ok("language switch keeps you on the same page");

  // contact form: consent is mandatory, then a real submission
  const uniq = `visitor.${Date.now()}@example.test`;
  await w.goto(`${WEB}/en/contact?interest=canada_job_search`);
  assert.equal(await w.getByLabel(/I am interested in/).inputValue(), "canada_job_search");
  await w.getByLabel(/Full name/).fill("Sami Visitor");
  await w.getByLabel(/^Email/).fill(uniq);
  await w.getByLabel(/Phone/).fill("+216 20 123 456");
  await w.getByLabel(/Country/).fill("Tunisia");
  await w.getByLabel(/^Message/).fill("I would like to know about job search in Canada.");
  await w.getByRole("button", { name: "Send message" }).click();
  assert.equal(await w.getByText("Thank you. We have received").count(), 0, "must not submit without consent");
  ok("the form cannot be submitted without ticking the privacy consent");
  await w.getByRole("checkbox").check();
  await w.screenshot({ path: `${shotDir}/13-site-contact.png` });
  await w.getByRole("button", { name: "Send message" }).click();
  await w.getByText("Thank you. We have received your message").waitFor();
  ok("a visitor submits the contact form and sees a confirmation");

  // ... and it lands in the CRM inbox for the staff member who is allowed to triage leads
  const a2 = await aliceCtx.newPage();
  await a2.goto(`${BASE}/login`);
  await a2.getByLabel(/^Email$/).fill(seed.users.alice.email);
  await a2.getByLabel(/^Password$/).fill(seed.userLogin);
  await a2.getByRole("button", { name: "Sign in" }).click();
  await a2.waitForURL(`${BASE}/`);
  await a2.getByRole("link", { name: "Website inquiries" }).first().click();
  const card = a2.getByRole("listitem").filter({ hasText: uniq });
  await card.waitFor();
  await card.getByText("Sami Visitor").waitFor();
  await card.getByText(/privacy-2026/).waitFor();
  await card.getByText("Email not verified").waitFor();
  await card.locator(".gb-tone-warning", { hasText: "New" }).waitFor();
  await a2.screenshot({ path: `${shotDir}/14-crm-inquiries.png` });
  await a11y(a2, "CRM inquiries");
  ok("the website lead appears in the CRM with source consent version, 'email not verified' and status New");

  await card.getByLabel(/Status: Sami Visitor/).selectOption("contacted");
  await card.locator(".gb-tone-info", { hasText: "Contacted" }).waitFor();
  await a2.reload();
  await a2.getByRole("listitem").filter({ hasText: uniq }).locator(".gb-tone-info", { hasText: "Contacted" }).waitFor();
  ok("triage status change persists after reload");

  // an unauthorised colleague: no menu entry, and the data is simply not there
  const b2 = await bobCtx.newPage();
  await b2.goto(`${BASE}/`); // Bob is still signed in from section 5 (same browser context)
  await b2.getByRole("heading", { name: "Dashboard" }).waitFor();
  assert.equal(await b2.getByRole("link", { name: "Website inquiries" }).count(), 0);
  await b2.goto(`${BASE}/inquiries`);
  await b2.getByText("No inquiries yet").waitFor();
  assert.equal(await b2.getByText(uniq).count(), 0);
  ok("a staff member without the inquiry permission has no menu entry and sees no leads even by URL (row-level security)");

  // mobile website
  const mw = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const mp = await mw.newPage();
  await mp.goto(`${WEB}/ar`);
  await mp.getByRole("button", { name: "القائمة" }).click();
  await mp.getByRole("link", { name: "خدماتنا" }).first().click();
  await mp.waitForURL(`${WEB}/ar/services`);
  for (const p of ["/ar", "/ar/services", "/ar/contact", "/en", "/en/contact"]) {
    await mp.goto(`${WEB}${p}`);
    const ov = await mp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(ov <= 1, `no horizontal scroll on mobile ${p} (overflow ${ov}px)`);
  }
  await mp.goto(`${WEB}/ar`);
  await mp.screenshot({ path: `${shotDir}/15-site-mobile-ar.png` });
  await mp.goto(`${WEB}/ar/contact`);
  await a11y(mp, "website contact (mobile, AR RTL)");
  ok("website mobile + Arabic: menu works and no page overflows horizontally");

  // ------------------------------------------------------------------ 9. EMPLOYERS: create, duplicate guard, contacts, isolation, archive
  const empCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const ep = await empCtx.newPage();
  await signIn(ep, seed.users.alice.email);
  await ep.waitForURL(`${BASE}/`);
  await ep.getByRole("link", { name: "Employers" }).click();
  await ep.getByText("No employers yet").waitFor();
  await a11y(ep, "employers (empty, EN)");
  await ep.getByRole("link", { name: "Add employer" }).click();
  await ep.getByLabel(/^Company name/).fill("Adriatic Builders sh.p.k.");
  await ep.getByLabel(/^Country/).selectOption("AL");
  await ep.getByLabel(/^City/).fill("Tirana");
  await ep.getByLabel(/^Website/).fill("not a url");
  await ep.getByRole("button", { name: "Create employer" }).dblclick(); // double-click must not create two
  await ep.getByText("Please check the highlighted fields.").waitFor();
  ok("employer form shows field errors from the server (invalid website)");
  await ep.getByLabel(/^Website/).fill("https://adriatic.example");
  await ep.getByRole("button", { name: "Create employer" }).dblclick();
  await ep.getByText("Employer created.").waitFor();
  const employerUrl = ep.url().replace(/\?.*$/, "");
  await a11y(ep, "employer detail (EN)");
  ok("employer created from the CRM; lands on its page");

  await ep.goto(`${BASE}/employers/new`);
  await ep.getByLabel(/^Company name/).fill("  adriatic builders SH.P.K. ");
  await ep.getByLabel(/^Country/).selectOption("AL");
  await ep.getByRole("button", { name: "Create employer" }).click();
  await ep.getByText("An employer with this name already exists in this country.").waitFor();
  await ep.goto(`${BASE}/employers`);
  await ep.getByText("Showing 1 of 1").waitFor();
  ok("duplicate company (any case/spacing) is refused with a clear message; the double-click created one record");

  await ep.goto(employerUrl);
  await ep.getByText("No contacts yet").waitFor();
  await ep.getByRole("button", { name: "Add contact" }).click();
  await ep.getByLabel(/^Full name/).fill("Elira Hoxha");
  await ep.getByLabel(/^Role/).fill("HR manager");
  await ep.getByRole("button", { name: "Add contact" }).last().click();
  await ep.getByText("Please check the highlighted fields.").waitFor(); // neither email nor phone
  await ep.getByLabel(/^Email/).fill("elira@adriatic.example");
  await ep.getByRole("button", { name: "Add contact" }).last().click();
  await ep.getByText("Contact added.").waitFor();
  await ep.getByRole("button", { name: "Add contact" }).click();
  await ep.getByLabel(/^Full name/).fill("Arben Shehu");
  await ep.getByLabel(/^Phone/).fill("+355 69 123 4567");
  await ep.getByRole("button", { name: "Add contact" }).last().click();
  await ep.getByText("Contact added.").waitFor();
  await ep.getByRole("listitem").filter({ hasText: "Arben Shehu" }).getByRole("button", { name: "Make primary" }).click();
  await ep.getByText("Contact updated.").waitFor();
  await ep.reload();
  await ep.getByRole("listitem").filter({ hasText: "Arben Shehu" }).locator(".gb-tone-info", { hasText: "Primary contact" }).waitFor();
  assert.equal(await ep.locator(".gb-tone-info", { hasText: "Primary contact" }).count(), 1);
  await ep.screenshot({ path: `${shotDir}/16-employer-detail.png`, fullPage: true });
  ok("contacts: reachable contact required, added, exactly one primary, persists after reload");

  const ep2 = await empCtx.newPage(); // optimistic locking between two editors of the same employer
  await ep2.goto(employerUrl);
  await ep.getByLabel(/^Industry/).fill("Construction");
  await ep.getByRole("button", { name: "Save changes" }).click();
  await ep.getByText("Changes saved.").waitFor();
  await ep2.getByLabel(/^Industry/).fill("Hospitality");
  await ep2.getByRole("button", { name: "Save changes" }).click();
  await ep2.getByRole("alert").filter({ hasText: "Someone else changed this record" }).waitFor();
  await ep2.close();
  ok("employer edit conflict is refused, not silently overwritten");

  const b3 = await bobCtx.newPage(); // Bob holds employer rights only for what he creates
  await b3.goto(`${BASE}/employers`);
  await b3.getByText("No employers yet").waitFor();
  await b3.goto(employerUrl);
  await b3.getByText("does not exist or you do not have access").waitFor();
  assert.equal(await b3.getByText("Elira").count(), 0);
  ok("STAFF ISOLATION: Bob sees neither Alice's employer nor its contacts, even by URL");

  await m.goto(`${BASE}/employers`); // mobile, Arabic (set in section 7)
  await m.getByText("عرض 1 من 1").waitFor();
  const ovEmp = await m.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(ovEmp <= 1, `no horizontal scroll on employers (mobile AR), overflow ${ovEmp}px`);
  await m.getByRole("link", { name: /Adriatic/ }).click();
  await m.getByText("الأشخاص المسؤولون").waitFor();
  const ovDet = await m.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(ovDet <= 1, `no horizontal scroll on employer detail (mobile AR), overflow ${ovDet}px`);
  await m.screenshot({ path: `${shotDir}/17-employer-mobile-ar.png`, fullPage: true });
  await a11y(m, "employer detail (mobile, AR RTL)");
  ok("employers in Arabic on mobile: cards, detail and contacts with no overflow");

  await ep.getByRole("button", { name: "Archive employer" }).click();
  await ep.getByRole("group").getByRole("button", { name: "Archive employer" }).click();
  await ep.waitForURL(`${BASE}/employers`);
  await ep.getByText("No employers yet").waitFor();
  ok("archiving removes the employer from the list (kept in the database, never deleted)");

  // ------------------------------------------------------------------ 10. JOBS + APPLICATIONS: job order, put a candidate forward, submit, employer answer
  await ep.goto(`${BASE}/employers/new`);
  await ep.getByLabel(/^Company name/).fill("Balkan Logistics GmbH");
  await ep.getByLabel(/^Country/).selectOption("DE");
  await ep.getByRole("button", { name: "Create employer" }).click();
  await ep.getByText("Employer created.").waitFor();
  const emp2Url = ep.url().replace(/\?.*$/, "");
  await ep.getByText("No jobs for this employer yet").waitFor();
  await ep.getByRole("link", { name: "Add job" }).click();
  await ep.getByLabel(/^Job title(?! in)/).fill("Forklift driver");
  await ep.getByLabel(/^Positions/).fill("3");
  await ep.getByLabel(/^Salary from/).fill("2400");
  await ep.getByLabel(/^Salary to/).fill("1800");
  await ep.getByLabel(/^Publication/).selectOption("published");
  await ep.getByRole("button", { name: "Create job" }).click();
  await ep.getByText("Please check the highlighted fields.").waitFor(); // minimum above maximum
  await ep.getByLabel(/^Salary to/).fill("2800");
  await ep.getByRole("button", { name: "Create job" }).dblclick();
  await ep.getByText("Job created.").waitFor();
  const jobUrl = ep.url().replace(/\?.*$/, "");
  assert.equal(await ep.getByLabel(/^Work country/).inputValue(), "DE", "job country defaults to the employer's");
  await a11y(ep, "job detail (EN)");
  ok("job order created from the employer page (salary range validated, country from the employer)");

  await ep.getByRole("button", { name: "Add candidate" }).click();
  await ep.getByLabel(/^Find a candidate/).fill("Ben Ali");
  await ep.getByRole("button", { name: "Search" }).last().click();
  const pick = ep.getByRole("button", { name: /^Add: Ahmed/ });
  await pick.dblclick(); // a double click must not put the candidate forward twice
  await ep.getByText("Application added as a draft.").waitFor();
  await ep.getByTestId("application").first().getByText("Draft", { exact: true }).waitFor();
  assert.equal(await ep.getByTestId("application").count(), 1);
  ok("a candidate is added to the job as a draft (double-click safe)");

  await ep.getByRole("button", { name: "Submit to employer" }).click();
  await ep.getByRole("group").getByRole("button", { name: "Submit to employer" }).click();
  await ep.getByText("Awaiting employer").waitFor();
  await ep.getByTestId("application").getByText("Submitted", { exact: true }).waitFor();
  await ep.getByRole("button", { name: "Employer rejected" }).click();
  await ep.getByLabel(/^Reason for the rejection/).fill("Needs a German forklift licence");
  await ep.getByRole("button", { name: "Record rejection" }).click();
  await ep.getByText("Rejected by employer").waitFor();
  await ep.reload();
  await ep.getByText("Needs a German forklift licence").waitFor();
  await ep.screenshot({ path: `${shotDir}/18-job-applications.png`, fullPage: true });
  ok("submitting is a separate confirmed step; the employer's rejection is recorded with its reason and persists");

  await ep.getByTestId("application").getByRole("link").first().click(); // to the candidate
  await ep.waitForURL(/\/candidates\//);
  const candUrl = ep.url().replace(/\?.*$/, "");
  await ep.getByRole("link", { name: "Forklift driver" }).waitFor();
  await ep.getByText("Balkan Logistics GmbH").waitFor();
  await ep.goto(`${BASE}/jobs`);
  await ep.getByText("Showing 1 of 1").waitFor();
  await ep.getByText("1 submitted").first().waitFor();
  await a11y(ep, "jobs list (EN)");
  await ep.goto(emp2Url);
  await ep.getByRole("link", { name: "Forklift driver" }).waitFor();
  ok("the application shows on the candidate, the job list and the employer page");

  await b3.goto(`${BASE}/jobs`);
  await b3.getByText("No jobs yet").waitFor();
  await b3.goto(jobUrl);
  await b3.getByText("does not exist or you do not have access").waitFor();
  assert.equal(await b3.getByText("Ben Ali").count(), 0);
  ok("STAFF ISOLATION: Bob sees neither Alice's job nor who was put forward for it, even by URL");

  await m.goto(jobUrl); // mobile, Arabic
  await m.getByText("رفضته الشركة").first().waitFor();
  const ovJob = await m.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(ovJob <= 1, `no horizontal scroll on job detail (mobile AR), overflow ${ovJob}px`);
  await m.screenshot({ path: `${shotDir}/19-job-mobile-ar.png`, fullPage: true });
  await a11y(m, "job detail (mobile, AR RTL)");
  ok("job and applications in Arabic on mobile with no overflow");

  // ------------------------------------------------------------------ 11. CANDIDATE DETAILS: contacts, passport (encrypted, reveal, check), family
  await ep.goto(candUrl);
  const contacts = ep.getByTestId("contacts");
  await contacts.getByText("No contacts yet").waitFor();
  await contacts.getByRole("button", { name: "Add contact" }).click();
  await ep.getByLabel(/^Number or address/).fill("069 123 4567");
  await contacts.getByRole("button", { name: "Add", exact: true }).click();
  await contacts.getByText("Please check the highlighted fields.").waitFor();
  await ep.getByLabel(/^Number or address/).fill("00355 69 123 4567");
  await ep.getByLabel("Make primary").check();
  await contacts.getByRole("button", { name: "Add", exact: true }).dblclick();
  await contacts.getByText("00355 69 123 4567").waitFor();
  assert.equal(await ep.getByTestId("contact").count(), 1, "a double click adds the contact once");
  await contacts.getByText("Primary", { exact: true }).waitFor();
  ok("contacts: local-format phone refused, international number added once and marked primary");

  const pass = ep.getByTestId("passports");
  await pass.getByRole("button", { name: "Add passport" }).click();
  await ep.getByLabel(/^Passport number/).fill("bk 1234567");
  await ep.getByLabel(/^Date of expiry/).fill("2020-05-01");
  await ep.getByLabel(/^Date of issue/).fill("2015-05-02");
  await pass.getByRole("button", { name: "Add", exact: true }).click();
  await ep.getByTestId("passport-number").getByText("•••• 4567").waitFor();
  await pass.getByText("Expired").waitFor();
  assert.equal(await ep.getByText("BK1234567").count(), 0, "the full number is not on the page until asked for");
  await pass.getByRole("button", { name: "Show number" }).click();
  await ep.getByTestId("passport-number").getByText("BK1234567").waitFor();
  await pass.getByText("Viewing the full number is recorded in the audit log.").waitFor();
  await pass.getByRole("button", { name: "Hide" }).click();
  await ep.getByTestId("passport-number").getByText("•••• 4567").waitFor();
  await pass.getByRole("button", { name: "Mark as checked" }).click();
  await pass.getByRole("button", { name: "Undo check" }).waitFor();
  ok("passport stored masked, full number only on request (audited), expiry flagged, passport checked");

  await pass.getByRole("button", { name: "Add passport" }).click();
  await ep.getByLabel(/^Passport number/).fill("BN7654321");
  await ep.getByLabel(/^Date of expiry/).fill("2034-05-01");
  await pass.getByRole("button", { name: "Add", exact: true }).click();
  await pass.getByText("Previous passport").waitFor();
  assert.equal(await pass.getByText("Current passport").count(), 1, "one current passport");
  ok("a renewal becomes the current passport; the old one stays on file");

  const fam = ep.getByTestId("family");
  await fam.getByRole("button", { name: "Add family member" }).click();
  await fam.getByLabel(/^Relation/).selectOption("child");
  await fam.getByLabel(/^Given names/).fill("Yasmine");
  await fam.getByLabel(/^Date of birth/).fill("2016-03-04");
  await fam.getByLabel(/^Dependent/).check();
  await fam.getByRole("button", { name: "Add", exact: true }).click();
  await fam.getByText("Yasmine").waitFor();
  await fam.getByText("Dependent", { exact: true }).waitFor();
  await fam.getByRole("button", { name: "Add family member" }).click();
  await fam.getByLabel(/^Relation/).selectOption("father");
  await fam.getByLabel(/^Given names/).fill("Mohamed");
  await fam.getByRole("button", { name: "Add", exact: true }).click();
  await fam.getByText("Mohamed").waitFor();
  await fam.getByRole("button", { name: "Add family member" }).click();
  await fam.getByLabel(/^Relation/).selectOption("father");
  await fam.getByLabel(/^Given names/).fill("Second father");
  await fam.getByRole("button", { name: "Add", exact: true }).click();
  await fam.getByText("A record with these details already exists.").waitFor();
  await fam.getByRole("button", { name: "Cancel", exact: true }).click();
  const members = await ep.getByTestId("family-member").allInnerTexts();
  assert.ok(members.length === 2 && members[0]!.includes("Mohamed") && members[1]!.includes("Yasmine"), `parents first, then children: ${members.join(" | ")}`);
  await ep.screenshot({ path: `${shotDir}/20-candidate-details.png`, fullPage: true });
  await a11y(ep, "candidate details (EN)");
  ok("family: dependent child and father recorded, a second father refused");

  await b3.goto(candUrl);
  await b3.getByText("does not exist or you do not have access").waitFor();
  const r = await b3.evaluate(async (u) => (await fetch(`/api/v1/candidates/${u.split("/").pop()}/details`)).status, candUrl);
  assert.ok(r === 401 || r === 404, `Bob's API call is refused (${r})`);
  ok("STAFF ISOLATION: Bob cannot open Alice's candidate details");

  await m.goto(candUrl); // mobile, Arabic
  await m.getByText("جوازات السفر").waitFor();
  await m.getByText("•••• 4567").waitFor();
  await m.getByText("مُعال", { exact: true }).waitFor();
  const ovCand = await m.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(ovCand <= 1, `no horizontal scroll on candidate details (mobile AR), overflow ${ovCand}px`);
  await m.screenshot({ path: `${shotDir}/21-candidate-details-mobile-ar.png`, fullPage: true });
  await a11y(m, "candidate details (mobile, AR RTL)");
  ok("candidate details in Arabic on mobile with no overflow");

  // ------------------------------------------------------------------ 12. PUBLIC JOBS on the website (published + open only, no employer, salary opt-in)
  await w.goto(`${WEB}/en/jobs`);
  const pubCard = w.getByTestId("public-job").filter({ hasText: "Forklift driver" });
  await pubCard.waitFor();
  const jobsText = await w.locator("main").innerText();
  assert.ok(!/Balkan Logistics/.test(jobsText), "the employer's name must never appear on the public site");
  assert.ok(!/2[,.]?400|2[,.]?800/.test(await pubCard.innerText()), "salary hidden unless the job opts in");
  await pubCard.getByText("Salary shared with shortlisted candidates").waitFor();
  await w.screenshot({ path: `${shotDir}/22-site-jobs-en.png`, fullPage: true });
  await a11y(w, "website /jobs (EN)");
  await w.getByLabel("Job title or city").fill("nothing-matches-this");
  await w.getByRole("button", { name: "Search" }).click();
  await w.getByText("No open jobs match your search right now.").waitFor();
  ok("website lists the published job without the employer's name or salary; search narrows the list");

  await w.goto(`${WEB}/en/jobs`);
  await pubCard.getByRole("link", { name: /View job/ }).click();
  await w.getByRole("heading", { level: 1, name: "Forklift driver" }).waitFor();
  assert.ok(!/Balkan Logistics/.test(await w.locator("main").innerText()));
  await a11y(w, "website job detail (EN)");
  await w.getByRole("link", { name: "Apply for this job" }).click();
  await w.waitForURL(/\/en\/contact\?/);
  assert.match(await w.locator("#message").inputValue(), /I would like to apply for: Forklift driver/);
  ok("job page links to the contact form with the job prefilled");

  // salary opt-in from the CRM shows the salary publicly
  await ep.goto(jobUrl);
  await ep.getByLabel(/^Show the salary on the website/).selectOption("yes");
  await ep.getByRole("button", { name: "Save changes" }).click();
  await ep.getByText("Changes saved.").first().waitFor();
  await w.goto(`${WEB}/en/jobs`);
  assert.match(await pubCard.innerText(), /2[,.]?400/, "salary shown after staff opt in");
  ok("staff can opt in to show the salary on the website");

  const jobsMobCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const jobsMob = await jobsMobCtx.newPage();
  await jobsMob.goto(`${WEB}/ar/jobs`);
  assert.equal(await jobsMob.locator("html").getAttribute("dir"), "rtl");
  await jobsMob.getByTestId("public-job").first().waitFor();
  const ovJobs = await jobsMob.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(ovJobs <= 1, `no horizontal scroll on /ar/jobs (mobile), overflow ${ovJobs}px`);
  await jobsMob.screenshot({ path: `${shotDir}/23-site-jobs-mobile-ar.png`, fullPage: true });
  await a11y(jobsMob, "website /jobs (mobile, AR RTL)");
  ok("Arabic jobs page on mobile is RTL with no overflow");

  // pausing the job removes it from the website, and its page answers 404
  const publicJobUrl = `${WEB}/en/jobs/${jobUrl.split("/").pop()}`;
  await ep.goto(jobUrl);
  await ep.getByLabel(/^Publication/).selectOption("paused");
  await ep.getByRole("button", { name: "Save changes" }).click();
  await ep.getByText("Changes saved.").first().waitFor();
  await w.goto(`${WEB}/en/jobs`);
  await w.getByText("No open jobs match your search right now.").waitFor();
  const gone = await w.goto(publicJobUrl);
  assert.equal(gone?.status(), 404, "a paused job's public page is gone");
  ok("a paused job disappears from the website and its page answers 404");
  await jobsMobCtx.close();

  console.log(`\nE2E PASSED: ${results.length} checks`);
} catch (e) {
  console.error("\nE2E FAILED:", e);
  // Evidence for the failure: a screenshot and the URL of every open page.
  for (const [i, pg] of browser.contexts().flatMap((c) => c.pages()).entries()) {
    console.error(`  page ${i}: ${pg.url()}`);
    await pg.screenshot({ path: `${shotDir}/zz-failure-${i}.png`, fullPage: true }).catch(() => undefined);
  }
  process.exitCode = 1;
} finally {
  await browser.close();
}
