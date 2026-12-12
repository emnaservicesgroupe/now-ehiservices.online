/**
 * End-to-end check of the CRM in a REAL browser against the REAL API + PostgreSQL (synthetic data from dev-stack).
 *   tsx tests/e2e/crm.e2e.ts <login-file.json> <screenshots-dir>
 * Exits non-zero on the first failed assertion. Not part of `pnpm test` (needs the stack running); CI runs it in a job.
 */
import { createRequire } from "node:module";
import { readFile, mkdir } from "node:fs/promises";
import JSZip from "jszip";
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
// Diagnostics for a failed run: every page's script errors, console errors and failed requests are remembered, and the
// pages are photographed when the suite fails, so a failure on another machine can be understood from the logs and artifacts alone.
const diag: string[] = [];
const livePages: import("playwright").Page[] = [];
const newContext = browser.newContext.bind(browser);
browser.newContext = (async (...args: Parameters<typeof newContext>) => {
  const ctx = await newContext(...args);
  ctx.on("page", (p) => {
    livePages.push(p);
    p.on("pageerror", (e) => diag.push(`pageerror  ${p.url()}  ${e.message}`));
    p.on("console", (m) => { if (m.type() === "error") diag.push(`console    ${p.url()}  ${m.text().slice(0, 300)}`); });
    p.on("response", (r) => { if (r.status() >= 400) diag.push(`${r.status()}  ${r.request().method()}  ${new URL(r.url()).pathname}`); });
  });
  return ctx;
}) as typeof browser.newContext;
const results: string[] = [];
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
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
  // The page title can arrive a moment after a client-side navigation (streamed metadata), most visibly on a slow machine. Axe is asked to judge
  // the settled page; a page that never gets a title still fails the document-title rule below, so nothing is weakened.
  await page.waitForFunction(() => document.title.trim().length > 0, undefined, { timeout: 10_000 }).catch(() => undefined);
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const bad = r.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  assert.equal(bad.length, 0, `axe (${label}) at ${page.url()} with title "${await page.title().catch(() => "?")}": ${bad.map((v) => `${v.id} [${v.nodes.map((n) => n.target.join(" ")).join(" | ")}]`).join("; ")}`);
  ok(`accessibility: no serious/critical violations — ${label}`);
}

/** D-45: a link cannot hold anyone without that person's recorded consent for the employer. This reads the refusal (it names the file
 *  numbers), then records each consent through the candidate card, exactly as staff would. */
async function recordMissingConsents(page: import("playwright").Page, employer: string, expected: number) {
  const msg = page.getByText(/no recorded consent from the candidate for this employer/);
  await msg.waitFor();
  const files = (await msg.first().textContent())?.match(/GB-\d{4}-\d{6}/g) ?? [];
  assert.equal(files.length, expected, "the refusal names exactly the candidates that have no consent");
  for (const fileNo of files) {
    await page.goto(`${BASE}/candidates`);
    await page.getByTestId("candidate-card").filter({ hasText: fileNo }).first().click();
    const panel = page.getByTestId("consent-panel");
    await panel.waitFor();
    await panel.getByTestId("consent-employer").selectOption({ label: employer });
    await panel.getByTestId("consent-record").click();
    await panel.getByTestId("consent-ok").waitFor();
  }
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
  assert.equal(await alice.getByTestId("candidate-card").count(), 3);
  assert.equal(await alice.locator("table").count(), 0);
  await alice.screenshot({ path: `${shotDir}/06a-candidates-cards-desktop.png` });
  await a11y(alice, "candidates list (card view, desktop)");
  ok("list shows exactly the 3 candidates created (no duplicate from the double-click), as cards by default");
  await alice.getByRole("button", { name: "Table view" }).click();
  await alice.locator("tbody tr").nth(2).waitFor();
  assert.equal(await alice.locator("tbody tr").count(), 3);
  assert.equal(await alice.locator('[data-testid="candidate-card"]:visible').count(), 0); // (the card list stays in the page for phones, hidden on desktop)
  await alice.screenshot({ path: `${shotDir}/06-candidates-desktop.png` });
  await a11y(alice, "candidates list (table view, desktop)");
  await alice.reload();
  await alice.locator("tbody tr").nth(2).waitFor();
  ok("the Table view / Card view switch changes the layout and the choice is remembered after a reload");

  await alice.getByLabel("Sex").selectOption("female");
  await alice.getByText("Showing 1 of 1").waitFor();
  ok("sex filter updates the list and the exact count");
  await alice.getByLabel("Sex").selectOption("");
  await alice.getByPlaceholder("Search name or file number").fill("haddad");
  await alice.getByRole("button", { name: "Search" }).click();
  await alice.getByText("Showing 1 of 1").waitFor();
  ok("search narrows by name");

  // Back to results (blueprint T27) and per-sex counts taken before the sex filter (T26)
  await alice.goto(`${BASE}/candidates`);
  await alice.getByText("Showing 3 of 3").waitFor();
  const sexOpts = await alice.getByLabel("Sex").locator("option").allInnerTexts();
  assert.deepEqual(sexOpts, ["All (3)", "Male (2)", "Female (1)", "Unknown (0)"]);
  await alice.getByLabel("Sex").selectOption("male");
  await alice.getByText("Showing 2 of 2").waitFor();
  assert.deepEqual(await alice.getByLabel("Sex").locator("option").allInnerTexts(), sexOpts, "counts do not change with the sex filter");
  ok("All / Male / Female / Unknown show their counts, computed before the sex filter");
  const listUrl = alice.url();
  await alice.locator("tbody tr").nth(1).getByRole("link").click();
  await alice.getByTestId("results-position").getByText("2 of 2").waitFor();
  await alice.getByLabel(/Given names/).fill("Unsaved edit");
  alice.once("dialog", (d) => void d.dismiss());
  await alice.getByRole("link", { name: "Previous" }).click();
  await alice.getByTestId("results-position").getByText("2 of 2").waitFor();
  ok("leaving a file with unsaved changes asks first, and staying keeps the edit");
  await alice.getByLabel(/Given names/).fill((await alice.getByLabel(/Family name/).inputValue()) === "Haddad" ? "Karim" : "Ahmed");
  await alice.getByRole("link", { name: "Previous" }).click();
  await alice.getByTestId("results-position").getByText("1 of 2").waitFor();
  await alice.getByRole("link", { name: "Back to results" }).click();
  await alice.waitForURL(listUrl);
  await alice.getByText("Showing 2 of 2").waitFor();
  assert.equal(await alice.getByLabel("Sex").inputValue(), "male");
  await a11y(alice, "candidates list after Back to results");
  ok("previous/next move within the filtered results; Back to results returns to the same filtered list and view");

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

  // ------------------------------------------------------------------ 5b. employers + employer applications (the status bug we were asked to fix)
  await alice.goto(`${BASE}/employers`);
  await alice.getByText("No employers yet").waitFor();
  for (const [name, country] of [["Sunrise Construction", "Albania"], ["Harbor Metalworks", "Romania"]] as const) {
    await alice.getByRole("button", { name: "Add employer" }).click();
    await alice.getByLabel(/^Name/).fill(name);
    await alice.getByLabel(/^Country/).fill(country);
    await alice.getByRole("button", { name: "Create employer" }).click();
    await alice.getByText("Employer created.").waitFor();
    await alice.locator('[data-testid="employer"]', { hasText: name }).waitFor();
  }
  await alice.screenshot({ path: `${shotDir}/13-employers.png` });
  await a11y(alice, "employers");
  ok("employers can be created from the UI and appear in the list");

  await alice.goto(detailUrl);
  await alice.getByRole("heading", { name: "Employer applications" }).waitFor();
  await alice.getByText("Not submitted to any employer yet").waitFor();
  ok("a candidate with no submission shows 'not submitted': choosing an employer alone changes nothing");

  const apply = async (employer: string, position: string) => {
    await alice.getByLabel("Employer", { exact: true }).selectOption({ label: employer });
    await alice.getByLabel("Position").fill(position);
    await alice.getByRole("button", { name: "Submit application" }).click();
  };
  await apply("Sunrise Construction · Albania", "Welder");
  await alice.getByText("Application submitted. Status: Applied to employer.").waitFor();
  const card1 = alice.locator('[data-testid="application"]', { hasText: "Sunrise Construction" });
  await card1.locator(".gb-tone-success", { hasText: "Applied to employer" }).waitFor();
  ok("submitting to an employer shows 'Applied to employer' in GREEN immediately");

  await alice.reload();
  await alice.getByRole("heading", { name: "Employer applications" }).waitFor();
  await alice.locator('[data-testid="application"]', { hasText: "Sunrise Construction" }).locator(".gb-tone-success", { hasText: "Applied to employer" }).waitFor();
  ok("after a full page reload the status is still saved (it comes from the database, not the screen)");

  await apply("Sunrise Construction · Albania", "welder");
  await alice.getByRole("alert").filter({ hasText: "already been submitted to this employer" }).waitFor();
  assert.equal(await alice.locator('[data-testid="application"]').count(), 1);
  ok("a duplicate submission (same employer + position) is refused with a clear message");

  await card1.getByLabel("Change status to").selectOption({ label: "Waiting for employer review" });
  await card1.getByRole("button", { name: "Apply" }).click();
  await card1.locator(".gb-tone-warning", { hasText: "Waiting for employer review" }).waitFor();
  ok("'Waiting for employer review' is YELLOW");

  await card1.getByLabel("Change status to").selectOption({ label: "Rejected by employer" });
  assert.equal(await card1.getByRole("button", { name: "Apply" }).isDisabled(), true);
  await card1.getByLabel(/^Reason/).fill("Vacancy already filled");
  await card1.getByRole("button", { name: "Apply" }).click();
  await card1.locator(".gb-tone-danger", { hasText: "Rejected by employer" }).first().waitFor();
  await card1.getByText("Status history").click();
  await card1.getByText("Reason: Vacancy already filled").waitFor();
  ok("rejecting requires a reason, shows RED, and the reason appears in the saved history");

  await apply("Harbor Metalworks · Romania", "Welder");
  const card2 = alice.locator('[data-testid="application"]', { hasText: "Harbor Metalworks" });
  await card2.locator(".gb-tone-success", { hasText: "Applied to employer" }).waitFor();
  await card1.locator(".gb-tone-danger", { hasText: "Rejected by employer" }).first().waitFor();
  assert.equal(await alice.locator('[data-testid="application"]').count(), 2);
  await alice.screenshot({ path: `${shotDir}/14-applications.png`, fullPage: true });
  await a11y(alice, "candidate with applications");
  ok("a second employer application is independent: one employer rejecting does not reject the other (red + green side by side)");

  await alice.goto(`${BASE}/candidates`);
  const row = alice.locator("tbody tr", { hasText: "Ahmed" });
  await row.locator(".gb-tone-success", { hasText: "Applied to employer" }).waitFor();
  await row.getByText("2 applications").waitFor();
  await alice.getByLabel("Employer status", { exact: true }).selectOption({ label: "Rejected by employer" });
  await alice.getByText("Showing 1 of 1").waitFor();
  await alice.screenshot({ path: `${shotDir}/15-candidates-employer-status.png` });
  await alice.getByLabel("Employer status", { exact: true }).selectOption({ label: "Employer status: All statuses" });
  await alice.getByText("Showing 3 of 3").waitFor();
  ok("the candidate table shows the employer status, filters by it, and keeps the exact count");

  await alice.goto(`${BASE}/`);
  const stat = (label: string) => alice.locator("a").filter({ has: alice.getByText(label, { exact: true }) });
  await stat("Candidates submitted").getByText("1", { exact: true }).waitFor();
  await stat("Applications").getByText("2", { exact: true }).waitFor();
  await stat("Not yet submitted").getByText("2", { exact: true }).waitFor();
  await a11y(alice, "dashboard with application cards");
  ok("dashboard counts applications (2) and candidates (1) separately, from real records");

  // ------------------------------------------------------------------ 5c. photo + Albania I-Form
  await alice.goto(detailUrl);
  await alice.getByRole("heading", { name: "Photo", exact: true }).waitFor();
  await alice.getByText("No photo yet").waitFor();
  assert.equal(await alice.getByTestId("iform-panel").count(), 0);
  ok("the I-Form is not offered while the destination is not Albania");

  await alice.getByLabel("Destination country").selectOption({ label: "Albania" });
  await alice.getByLabel("Date of birth").fill("1990-01-01");
  await alice.getByLabel(/Father's given/).fill("Ahmed");
  await alice.getByLabel(/Mother's given/).fill("Fatma");
  await alice.getByLabel("Profession", { exact: true }).fill("Welder");
  await alice.getByLabel("Nationality").selectOption({ label: "Tunisia" });
  await alice.getByLabel("Passport expiry date").fill("2020-01-01"); // already passed
  await alice.getByRole("button", { name: "Save changes" }).click();
  await alice.getByText("Changes saved.").waitFor();
  const panel = alice.getByTestId("iform-panel");
  await panel.waitFor();
  await panel.getByText("Photo", { exact: true }).waitFor(); // still missing
  assert.equal(await panel.getByText("Father's name", { exact: true }).count(), 0);
  ok("setting the destination to Albania shows the I-Form and lists only what is still missing (the photo)");

  // ---- the date field: typed day/month/year, an honest placeholder and a real calendar (the browser's own control looked pre-filled and typed in US order)
  await alice.reload();
  const dobField = alice.getByLabel("Date of birth");
  await dobField.waitFor();
  assert.equal(await dobField.inputValue(), "01/01/1990", "the saved birth date comes back as day/month/year");
  await dobField.fill("");
  assert.equal(await dobField.getAttribute("placeholder"), "DD/MM/YYYY", "an empty date box is really empty: the grey text is only a placeholder");
  await dobField.pressSequentially("12051990");
  assert.equal(await dobField.inputValue(), "12/05/1990", "typing digits adds the slashes");
  await dobField.blur();
  assert.equal(await dobField.getAttribute("aria-invalid"), null);
  await dobField.fill("");
  await dobField.pressSequentially("31022020");
  await dobField.blur();
  await alice.getByText("Enter a real date as DD/MM/YYYY").waitFor();
  assert.equal(await dobField.getAttribute("aria-invalid"), "true");
  await dobField.fill("");
  await dobField.pressSequentially("01012099");
  await dobField.blur();
  await alice.getByText(/The date cannot be after/).waitFor();
  await dobField.fill("١٢/٠٥/١٩٩٠");
  assert.equal(await dobField.inputValue(), "12/05/1990", "Arabic digits are understood");
  const dobCalendar = dobField.locator("xpath=..").getByRole("button", { name: "Open calendar" });
  await dobCalendar.click();
  const cal = alice.getByRole("dialog", { name: "Choose a date" });
  await cal.waitFor();
  await alice.screenshot({ path: `${shotDir}/16a-date-picker.png` });
  await a11y(alice, "date picker open");
  await cal.getByLabel("Year", { exact: true }).selectOption("1985");
  await cal.getByLabel("Month", { exact: true }).selectOption({ label: "March" });
  await cal.getByRole("button", { name: "14 March 1985" }).click();
  await cal.waitFor({ state: "detached" });
  assert.equal(await dobField.inputValue(), "14/03/1985", "picking a day from the calendar fills the box");
  await dobCalendar.click();
  await cal.waitFor();
  await alice.keyboard.press("Escape");
  await cal.waitFor({ state: "detached" });
  await alice.reload();
  await dobField.waitFor();
  assert.equal(await dobField.inputValue(), "01/01/1990", "nothing was saved by trying the field out");
  ok("date field: honest placeholder, digits get slashes, Arabic digits work, a non-existent or future date is explained, the calendar picks a day and closes with Escape");

  // ---- a bar that jumps around the long candidate page, search from anywhere, and a menu that folds to icons
  const sectionBar = alice.getByTestId("section-bar");
  await sectionBar.waitFor();
  await sectionBar.getByRole("link", { name: "Consent and portal" }).click();
  await alice.waitForFunction(() => { const top = document.getElementById("cj-consent")?.getBoundingClientRect().top; return top !== undefined && top < 260; });
  await sectionBar.getByRole("link", { name: "Consent and portal", exact: true }).and(alice.locator('[aria-current="true"]')).waitFor();
  await a11y(alice, "candidate page with the section bar");
  await alice.keyboard.press("Control+k");
  const searchBox = alice.getByRole("dialog", { name: "Quick find" });
  await searchBox.waitFor();
  await searchBox.getByRole("combobox").fill("Employ");
  await searchBox.getByRole("option", { name: "Employers", exact: true }).waitFor();
  await searchBox.getByRole("combobox").fill("Second-Editor");
  await searchBox.getByRole("option", { name: /Second-Editor/ }).waitFor();
  await alice.screenshot({ path: `${shotDir}/16b-global-search.png` });
  await a11y(alice, "global search with a candidate result");
  await alice.keyboard.press("Enter");
  await alice.waitForURL(/\/candidates\/[0-9a-f-]{36}$/);
  await alice.getByTestId("section-bar").waitFor();
  await alice.getByRole("button", { name: "Collapse the menu" }).click();
  await alice.getByRole("button", { name: "Expand the menu" }).waitFor();
  assert.ok((await alice.locator("aside").first().evaluate((el) => el.getBoundingClientRect().width)) < 100, "the folded menu is narrow");
  await alice.getByRole("link", { name: "Candidates", exact: true }).first().waitFor(); // folded, but every name is still there for screen readers
  await alice.screenshot({ path: `${shotDir}/16c-menu-folded.png` });
  await a11y(alice, "menu folded to icons");
  await alice.reload();
  await alice.getByRole("button", { name: "Expand the menu" }).waitFor(); // remembered on this device
  await alice.getByRole("button", { name: "Expand the menu" }).click();
  await alice.getByRole("button", { name: "Collapse the menu" }).waitFor();
  ok("section bar jumps and marks where you are; Ctrl K finds pages and candidates (and opens one); the menu folds to icons, keeps its names, and is remembered");

  const b64 = await alice.evaluate(() => {
    const c = document.createElement("canvas"); c.width = 360; c.height = 470;
    const x = c.getContext("2d")!;
    x.fillStyle = "#cfe0f2"; x.fillRect(0, 0, 360, 470); x.fillStyle = "#e0ac8c"; x.beginPath(); x.arc(180, 170, 80, 0, 7); x.fill(); x.fillStyle = "#1e3c6e"; x.fillRect(80, 270, 200, 200);
    return c.toDataURL("image/jpeg", 0.9).split(",")[1]!;
  });
  const photoBytes = Buffer.from(b64, "base64");
  await alice.locator('input[type="file"][accept="image/jpeg,image/png"]').setInputFiles({ name: "photo.jpg", mimeType: "image/jpeg", buffer: photoBytes });
  await alice.getByText("Photo saved.").waitFor();
  await alice.getByTestId("photo-img").waitFor();
  await alice.waitForFunction(() => { const i = document.querySelector('[data-testid="photo-img"]') as HTMLImageElement | null; return !!i && i.naturalWidth === 360; });
  await panel.getByText("Not on file yet").waitFor({ state: "detached" });
  await alice.screenshot({ path: `${shotDir}/17-photo-and-iform.png`, fullPage: true });
  await a11y(alice, "candidate with photo and I-Form");
  ok("a JPEG photo uploads, shows in the card, and the 'missing' note disappears");

  await alice.locator('input[type="file"][accept="image/jpeg,image/png"]').setInputFiles({ name: "notes.png", mimeType: "image/png", buffer: Buffer.from("this is not a picture at all") });
  await alice.getByRole("alert").filter({ hasText: "not a valid JPEG or PNG" }).waitFor();
  await alice.getByTestId("photo-img").waitFor();
  ok("a fake image is refused with a clear message and the current photo stays");

  const [dl] = await Promise.all([alice.waitForEvent("download"), alice.getByRole("button", { name: "Download I-Form (Word)" }).click()]);
  assert.match(dl.suggestedFilename(), /^I-Form_GB-\d{4}-\d{6}\.docx$/);
  const zip = await JSZip.loadAsync(await readFile((await dl.path())!));
  const docXml = await zip.file("word/document.xml")!.async("string");
  const heading = (await alice.locator("h1").first().innerText()).trim();
  assert.ok(docXml.includes(heading), `form must contain the candidate's full name "${heading}"`);
  assert.ok(docXml.includes(">Ahmed<") && docXml.includes(">Fatma<"), "father and mother names are on the form");
  const year = Number(new Intl.DateTimeFormat("en", { timeZone: "Europe/Tirane", year: "numeric" }).format(new Date()));
  assert.ok(docXml.includes(`>${year - 1990}<`), "age is on the form");
  const media = Object.keys(zip.files).filter((n) => n.startsWith("word/media/") && !zip.files[n]!.dir);
  assert.equal(media.length, 1);
  assert.ok((await zip.file(media[0]!)!.async("nodebuffer")).equals(photoBytes), "the photo on the form is the uploaded photo, byte for byte");
  await alice.getByText("Form downloaded.").waitFor();
  ok("downloads a Word I-Form containing the name, father, mother, age and the uploaded photo");

  // ---- documents: versions, refusals, download, review
  await alice.goto(detailUrl);
  const docs = alice.getByTestId("documents-panel");
  await docs.waitFor();
  await docs.getByText("No documents yet.").waitFor();
  const docPdf = (n: string, extra = "") => Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog /N ${n} ${extra}>>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`, "latin1");
  const sendDoc = async (buffer: Buffer, expires = "") => {
    await docs.getByLabel("File", { exact: true }).setInputFiles({ name: "passport.pdf", mimeType: "application/pdf", buffer });
    await docs.getByLabel(/Expiry date/).fill(expires);
    await docs.getByRole("button", { name: "Upload" }).click();
  };
  await docs.getByLabel("Document type").selectOption({ label: "Passport (scan)" });
  await sendDoc(docPdf("1"), "2020-02-02");
  await docs.getByText("Document saved as version 1.").waitFor();
  await docs.locator(".gb-tone-danger", { hasText: "Expired" }).waitFor(); // the printed expiry has passed
  await sendDoc(docPdf("2"));
  await docs.getByText("Document saved as version 2.").waitFor();
  await docs.getByText("Earlier versions (1)").waitFor();
  await sendDoc(docPdf("2"));
  await docs.getByText("This exact file is already the latest version; nothing was added.").waitFor();
  await sendDoc(docPdf("3", "/JavaScript (app.alert(1)) "));
  await docs.getByText(/contains scripts or embedded files/).waitFor();
  assert.equal(await docs.getByText("Version 3").count(), 0, "a refused file is not stored");
  await docs.getByText("Virus-checked").first().waitFor(); // the clean uploads carry the scan result
  const eicar = ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$", "EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"].join(""); // the harmless industry test string
  await sendDoc(Buffer.concat([docPdf("4"), Buffer.from(eicar, "latin1")]));
  await docs.getByText(/virus check found a threat/).waitFor();
  assert.equal(await docs.getByText("Version 3").count(), 0, "an infected file is not stored");
  const [docDl] = await Promise.all([alice.waitForEvent("download"), docs.getByRole("button", { name: /^Download/ }).first().click()]);
  assert.equal(docDl.suggestedFilename(), "passport.pdf");
  ok("documents: each upload is a new version, the same file adds nothing, a PDF with scripts is refused, an expired document is flagged, and the file downloads");

  await docs.locator("summary", { hasText: "Review" }).first().click();
  await docs.getByLabel("Decision").selectOption("rejected");
  await docs.getByRole("button", { name: "Save decision" }).click();
  await docs.getByText("A rejection needs a reason.").waitFor();
  await docs.getByLabel("Reason or note").fill("Photo page is cut off");
  await docs.getByRole("button", { name: "Save decision" }).click();
  await docs.getByText("Decision saved.").waitFor();
  await docs.locator(".gb-tone-danger", { hasText: "Rejected" }).waitFor();
  await a11y(alice, "candidate documents panel (EN)");
  ok("documents: a rejection needs a reason, the decision shows on the document, accessibility passes");

  // ---- candidate list with a real photo: cards, table photo column, switching, opening a card
  await alice.goto(`${BASE}/candidates`);
  await alice.locator("tbody tr").nth(2).waitFor(); // still in the table view chosen earlier
  const trAhmed = alice.locator("tbody tr", { hasText: "Ahmed" });
  await trAhmed.locator('[data-testid="avatar"][data-has-photo="true"] img').waitFor();
  const box = await trAhmed.locator('[data-testid="avatar"]').boundingBox();
  assert.ok(box && box.width >= 44 && box.width <= 48, `table photo is 44-48px (was ${box?.width})`);
  assert.equal(await alice.locator('tbody [data-testid="avatar"][data-has-photo="false"]').count(), 2); // the other two show initials
  await alice.screenshot({ path: `${shotDir}/19-candidates-table-photo.png` });
  ok("table view: photo thumbnail is the first column (44-48px); candidates without a photo show initials");

  await alice.getByRole("button", { name: "Card view" }).click();
  const cardAhmed = alice.getByTestId("candidate-card").filter({ hasText: "Ahmed" });
  await cardAhmed.locator('[data-testid="avatar"][data-has-photo="true"] img').waitFor();
  assert.ok(await cardAhmed.locator("img").evaluate((i: HTMLImageElement) => i.naturalWidth > 0), "the thumbnail really loaded");
  // What did the browser actually download for the list? (resource timing of the API calls)
  const photoCalls = await alice.evaluate(() => performance.getEntriesByType("resource")
    .map((e) => ({ url: new URL(e.name).pathname, bytes: (e as PerformanceResourceTiming).encodedBodySize }))
    .filter((e) => /\/photo(\/thumb)?$/.test(e.url)));
  const thumbs = photoCalls.filter((e) => e.url.endsWith("/thumb"));
  assert.ok(thumbs.length >= 1, "the card requested a thumbnail");
  assert.ok(thumbs.every((e) => e.bytes > 0 && e.bytes < 60_000), `thumbnails are small (${thumbs.map((e) => e.bytes).join(", ")} bytes)`);
  assert.equal(photoCalls.filter((e) => !e.url.endsWith("/thumb")).length, 0, "the list never downloads a full-size photo");
  assert.equal(await alice.getByTestId("candidate-card").locator('[data-has-photo="false"]').count(), 2);
  await cardAhmed.getByText("AHMED SECOND-EDITOR BEN ALI", { exact: false }).waitFor();
  await cardAhmed.getByText("Albania").waitFor();
  await cardAhmed.locator(".gb-tone-success").first().waitFor(); // the Applied-to-employer chip
  await alice.screenshot({ path: `${shotDir}/20-candidates-cards-photo.png` });
  await a11y(alice, "candidates list (card view, with a photo)");
  await alice.reload();
  await alice.getByTestId("candidate-card").nth(2).waitFor();
  ok("card view: photo, name, file number, country and status chips; the card view is remembered after a reload");

  // ---- profession / nationality / passport on the card, and the list filters
  const welder = alice.getByTestId("candidate-card").filter({ hasText: "Welder" });
  await welder.getByText(/Welder$/).waitFor();
  await welder.getByTestId("card-countries").getByText("Tunisia").waitFor();
  assert.ok((await welder.getByTestId("card-countries").innerText()).includes("\u{1F1F9}\u{1F1F3}"), "the nationality flag is on the card");
  await welder.getByText("Passport expired").waitFor();
  await a11y(alice, "candidates list (cards, filters and passport chip)");
  await alice.getByLabel("Passport", { exact: true }).selectOption("expired");
  await alice.getByText("Showing 1 of 1").waitFor();
  await alice.getByLabel("Nationality", { exact: true }).selectOption({ label: "Tunisia" });
  await alice.getByText("Showing 1 of 1").waitFor();
  await alice.getByLabel("Nationality", { exact: true }).selectOption({ label: "Morocco" });
  await alice.getByText("No candidates match").waitFor();
  await alice.getByRole("button", { name: "Clear filters" }).click();
  await alice.getByText("Showing 3 of 3").waitFor();
  await alice.getByLabel("Profession contains").fill("weld");
  await alice.getByLabel("Profession contains").press("Enter");
  await alice.getByText("Showing 1 of 1").waitFor();
  await alice.getByLabel("Destination", { exact: true }).selectOption({ label: "Romania" });
  await alice.getByText("No candidates match").waitFor();
  await alice.getByRole("button", { name: "Clear filters" }).click();
  await alice.getByText("Showing 3 of 3").waitFor();
  ok("list filters (passport expired, nationality, profession words, destination) combine, show the exact count and clear; the passport chip appears on expired passports");

  await alice.getByTestId("candidate-card").nth(1).click(); // a candidate that is not Albania
  await alice.waitForURL(/\/candidates\/[0-9a-f-]{36}$/);
  await alice.getByRole("heading", { name: "Photo", exact: true }).waitFor();
  assert.equal(await alice.getByTestId("iform-panel").count(), 0);
  ok("clicking a card opens the candidate's full details; a candidate whose destination is not Albania has no I-Form");

  const arCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const ar = await arCtx.newPage();
  await signIn(ar, seed.users.alice.email);
  await ar.waitForURL(`${BASE}/`);
  await ar.getByRole("button", { name: "العربية" }).click();
  await ar.waitForFunction(() => document.documentElement.dir === "rtl"); // let the switch finish before navigating away
  await ar.goto(detailUrl);
  await ar.getByRole("heading", { name: "طلبات أصحاب العمل" }).waitFor();
  await ar.locator(".gb-tone-success", { hasText: "تم التقديم لصاحب العمل" }).first().waitFor();
  await ar.locator(".gb-tone-danger", { hasText: "رفضه صاحب العمل" }).first().waitFor();
  assert.equal(await ar.locator("html").getAttribute("dir"), "rtl");
  const ovAr = await ar.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(ovAr <= 1, `no horizontal scroll in RTL (overflow ${ovAr}px)`);
  await ar.screenshot({ path: `${shotDir}/16-applications-ar-rtl.png`, fullPage: true });
  await a11y(ar, "candidate with applications (AR, RTL)");
  await ar.getByTestId("iform-panel").getByRole("heading", { name: "نموذج I-Form لألبانيا" }).waitFor();
  await ar.getByTestId("photo-img").waitFor();
  await ar.screenshot({ path: `${shotDir}/18-photo-and-iform-ar-rtl.png`, fullPage: true });
  await arCtx.close();
  ok("Arabic RTL: statuses are translated, colours preserved, no overflow");

  await bob.goto(detailUrl);
  await bob.getByText("does not exist or you do not have access").waitFor();
  assert.equal(await bob.getByText("Sunrise Construction").count(), 0);
  ok("STAFF ISOLATION: Bob cannot see Alice's candidate or any of its applications");

  // ------------------------------------------------------------------ 6. session behaviour
  await alice.goto(detailUrl);
  await alice.getByLabel(/Given names/).waitFor();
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
  assert.equal(await m.locator("table").count(), 0);
  assert.equal(await m.getByTestId("candidate-card").count(), 3);
  assert.equal(await m.getByRole("button", { name: "Table view" }).isVisible(), false); // phones always get cards: no switch offered
  const overflow = await m.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, `no horizontal scroll on mobile (overflow ${overflow}px)`);
  // A very long name (or a wider fallback font on another machine) must be cut with "…", never widen the page.
  await m.evaluate(() => { const n = document.querySelector('[data-testid="candidate-card"] .truncate'); if (n) n.textContent = "W".repeat(90); });
  const longOverflow = await m.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(longOverflow <= 1, `a very long candidate name must not cause horizontal scroll on mobile (overflow ${longOverflow}px)`);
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
  // the company's public contact details: a click-to-chat WhatsApp link and an e-mail link, in the page and in the footer
  assert.equal(await w.locator('main a[href="https://wa.me/355684451527"]').getAttribute("target"), "_blank");
  assert.equal(await w.locator('main a[href="https://wa.me/355684451527"]').getAttribute("rel"), "noopener noreferrer");
  assert.ok((await w.locator('main a[href="mailto:info@globebridgesolutions.cloud"]').innerText()).includes("info@globebridgesolutions.cloud"));
  assert.equal(await w.locator('footer a[href="https://wa.me/355684451527"]').count(), 1);
  ok("the contact page and footer show the WhatsApp and e-mail contact details");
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
  await mp.getByText("تفضّل التحدث مباشرة؟").waitFor();
  assert.equal(await mp.locator('main a[href="https://wa.me/355684451527"] span[dir="ltr"]').innerText(), "+355 68 445 1527");
  await a11y(mp, "website contact (mobile, AR RTL)");
  ok("website mobile + Arabic: menu works and no page overflows horizontally");

  // ------------------------------------------------------------------ 9. JOBS (CRM) → public jobs page (website) → application linked to the job
  await alice.goto(`${BASE}/jobs`);
  await alice.getByText("No jobs yet").waitFor();
  await alice.getByRole("button", { name: "Add job" }).click();
  await alice.getByLabel("Employer", { exact: true }).selectOption({ label: "Harbor Metalworks" });
  await alice.getByLabel(/^Job title$/).fill("Forklift driver");
  await alice.getByLabel(/^Work country/).fill("ro");
  await alice.getByLabel(/^City/).fill("Cluj");
  await alice.getByLabel(/^Positions/).fill("3");
  await alice.getByLabel(/^Salary from/).fill("2400");
  await alice.getByLabel(/^Salary to/).fill("1800");
  // a new job is a draft for staff: "Open" is not even offered until a second person has approved it
  assert.deepEqual(await alice.getByLabel(/^Publication/).locator("option").allTextContents(), ["Draft"], "staff can only create a draft");
  await alice.getByLabel(/^Category|^Trade \/ category/).selectOption("welder");
  await alice.getByRole("button", { name: "Create job" }).click();
  await alice.getByRole("alert").first().waitFor(); // minimum above maximum
  await alice.getByLabel(/^Salary to/).fill("2800");
  await alice.getByRole("button", { name: "Create job" }).dblclick();
  await alice.getByText("Job created.").waitFor();
  const jobRow = alice.getByTestId("job").filter({ hasText: "Forklift driver" });
  await jobRow.getByText("Draft", { exact: true }).first().waitFor();
  assert.equal(await alice.getByTestId("job").count(), 1, "a double click creates the job once");
  // the review flow: Alice sends it, Bob (job:approve) approves it, only then can Alice open it
  await jobRow.getByRole("button", { name: /^Send for review/ }).click();
  await jobRow.getByText("In review", { exact: true }).waitFor();
  await bob.goto(`${BASE}/jobs`);
  const bobRow = bob.getByTestId("job").filter({ hasText: "Forklift driver" });
  await bobRow.waitFor();
  assert.equal(await bobRow.getByRole("button", { name: /^Approve/ }).count(), 1, "the second person sees the Approve button");
  await bobRow.getByRole("button", { name: /^Approve/ }).click();
  await bobRow.getByText("Approved", { exact: true }).waitFor();
  await alice.reload();
  const jobRow2 = alice.getByTestId("job").filter({ hasText: "Forklift driver" });
  await jobRow2.getByText("Approved", { exact: true }).waitFor();
  assert.equal(await jobRow2.getByRole("button", { name: /^Approve/ }).count(), 0, "the writer has no Approve button");
  await jobRow2.getByRole("button", { name: /^Edit/ }).click();
  await jobRow2.getByLabel(/^Publication/).selectOption("published");
  await jobRow2.getByRole("button", { name: "Save changes" }).click();
  await jobRow2.getByText("Open", { exact: true }).waitFor();
  await alice.screenshot({ path: `${shotDir}/16-jobs.png`, fullPage: true });
  await a11y(alice, "jobs (EN)");
  ok("a job order is written, reviewed by a second person, approved and only then published (salary range validated, double-click safe)");

  const pubCard = w.getByTestId("public-job").filter({ hasText: "Forklift driver" });
  await w.goto(`${WEB}/en/jobs`);
  await pubCard.waitFor();
  assert.ok(!/Harbor Metalworks/.test(await w.locator("main").innerText()), "the employer's name never appears on the public site");
  await pubCard.getByText("Salary shared with shortlisted candidates").waitFor();
  await a11y(w, "website /jobs (EN)");
  await w.getByLabel("Job title or city").fill("nothing-matches-this");
  await w.getByRole("button", { name: "Search" }).click();
  await w.getByText("No open jobs match your search right now.").waitFor();
  ok("website lists the open job without the employer's name or salary; search narrows the list");

  await w.goto(`${WEB}/en/jobs`);
  await pubCard.getByRole("link", { name: /View job/ }).click();
  await w.getByRole("heading", { level: 1, name: "Forklift driver" }).waitFor();
  await a11y(w, "website job detail (EN)");
  const publicJobUrl = w.url();
  await w.getByRole("link", { name: "Apply for this job" }).click();
  await w.waitForURL(/\/en\/contact\?/);
  assert.match(await w.locator("#message").inputValue(), /I would like to apply for: Forklift driver/);
  ok("job page links to the contact form with the job prefilled");

  await jobRow.getByRole("button", { name: /^Edit/ }).click();
  await jobRow.getByLabel(/^Show the salary on the website/).selectOption("yes");
  await jobRow.getByRole("button", { name: "Save changes" }).click();
  await alice.getByText("Changes saved.").waitFor();
  await w.goto(`${WEB}/en/jobs`);
  assert.match(await pubCard.innerText(), /2[,.]?400/, "salary shown after staff opt in");
  ok("staff can opt in to show the salary on the website");

  const jm = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const jmp = await jm.newPage();
  await jmp.goto(`${WEB}/ar/jobs`);
  assert.equal(await jmp.locator("html").getAttribute("dir"), "rtl");
  await jmp.getByTestId("public-job").first().waitFor();
  const ovJobs = await jmp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(ovJobs <= 1, `no horizontal scroll on /ar/jobs (mobile), overflow ${ovJobs}px`);
  await jmp.screenshot({ path: `${shotDir}/17-site-jobs-mobile-ar.png`, fullPage: true });
  await a11y(jmp, "website /jobs (mobile, AR RTL)");
  await jm.close();
  ok("Arabic jobs page on mobile is RTL with no overflow");

  // an application can answer the job: picking it fills the position
  await alice.goto(detailUrl);
  await alice.getByRole("heading", { name: "Employer applications" }).waitFor();
  await alice.getByLabel("Employer", { exact: true }).selectOption({ label: "Harbor Metalworks · Romania" });
  await alice.getByLabel("Job (optional)").selectOption({ label: "Forklift driver · Cluj" });
  assert.equal(await alice.getByLabel("Position").inputValue(), "Forklift driver");
  await alice.getByRole("button", { name: "Submit application" }).click();
  await alice.locator('[data-testid="application"]', { hasText: "Forklift driver" }).waitFor();
  await alice.goto(`${BASE}/jobs`);
  await jobRow.getByText("1 applications").waitFor();
  ok("an application linked to the job is counted on the job");

  // pausing removes it from the website, and its page answers 404
  await jobRow.getByRole("button", { name: /^Edit/ }).click();
  await jobRow.getByLabel(/^Publication/).selectOption("paused");
  await jobRow.getByRole("button", { name: "Save changes" }).click();
  await alice.getByText("Changes saved.").waitFor();
  await w.goto(`${WEB}/en/jobs`);
  await w.getByText("No open jobs match your search right now.").waitFor();
  assert.equal((await w.goto(publicJobUrl))?.status(), 404, "a paused job's public page is gone");
  ok("a paused job disappears from the website and its page answers 404");

  // ------------------------------------------------------------------ 10. CANDIDATE DETAILS: contacts, passport (encrypted, reveal, check), family
  await alice.goto(detailUrl);
  const contacts = alice.getByTestId("contacts");
  await contacts.getByText("No contacts yet").waitFor();
  await contacts.getByRole("button", { name: "Add contact" }).click();
  await alice.getByLabel(/^Number or address/).fill("069 123 4567");
  await contacts.getByRole("button", { name: "Add", exact: true }).click();
  await contacts.getByText("Please check the highlighted fields.").waitFor();
  await alice.getByLabel(/^Number or address/).fill("00355 69 123 4567");
  await alice.getByLabel("Make primary").check();
  await contacts.getByRole("button", { name: "Add", exact: true }).dblclick();
  await contacts.getByText("00355 69 123 4567").waitFor();
  assert.equal(await alice.getByTestId("contact").count(), 1, "a double click adds the contact once");
  await contacts.getByText("Primary", { exact: true }).waitFor();
  ok("contacts: local-format phone refused, international number added once and marked primary");

  const pass = alice.getByTestId("passports");
  await pass.getByRole("button", { name: "Add passport" }).click();
  await alice.getByLabel(/^Passport number/).fill("bk 1234567");
  await alice.getByLabel(/^Date of expiry/).fill("2020-05-01");
  await alice.getByLabel(/^Date of issue/).fill("2015-05-02");
  await pass.getByRole("button", { name: "Add", exact: true }).click();
  await alice.getByTestId("passport-number").getByText("•••• 4567").waitFor();
  await pass.getByText("Expired").waitFor();
  assert.equal(await alice.getByText("BK1234567").count(), 0, "the full number is not on the page until asked for");
  await pass.getByRole("button", { name: "Show number" }).click();
  await alice.getByTestId("passport-number").getByText("BK1234567").waitFor();
  await pass.getByText("Viewing the full number is recorded in the audit log.").waitFor();
  await pass.getByRole("button", { name: "Hide" }).click();
  await alice.getByTestId("passport-number").getByText("•••• 4567").waitFor();
  await pass.getByRole("button", { name: "Mark as checked" }).click();
  await pass.getByRole("button", { name: "Undo check" }).waitFor();
  ok("passport stored masked, full number only on request (audited), expiry flagged, passport checked");

  await pass.getByRole("button", { name: "Add passport" }).click();
  await alice.getByLabel(/^Passport number/).fill("BN7654321");
  // Issue 11/10/2026: the expiry is suggested as 11/10/2031 and flagged as a suggestion to check.
  await alice.getByLabel(/^Date of issue/).fill("2026-10-11");
  assert.equal(await alice.getByLabel(/^Date of expiry/).inputValue(), "11/10/2031", "issue + 5 calendar years is suggested");
  await pass.getByTestId("expiry-suggested").getByText("Please check it against the passport").waitFor();
  await pass.getByRole("button", { name: "Add", exact: true }).click();
  await pass.getByText("Previous passport").waitFor();
  assert.equal(await pass.getByText("Current passport").count(), 1, "one current passport");
  await pass.getByTestId("expiry-unconfirmed").waitFor();
  await pass.getByRole("button", { name: "Expiry matches passport" }).click();
  await pass.getByTestId("expiry-unconfirmed").waitFor({ state: "detached" });
  for (let i = 0; i < 50 && (await alice.getByLabel("Passport expiry date").inputValue()) !== "11/10/2031"; i++) await alice.waitForTimeout(100);
  assert.equal(await alice.getByLabel("Passport expiry date").inputValue(), "11/10/2031", "the current passport's expiry is shown on the profile");
  ok("a renewal becomes the current passport; issue 11/10/2026 suggests expiry 11/10/2031, flagged until confirmed; the profile shows the saved expiry");

  const fam = alice.getByTestId("family");
  await fam.getByRole("button", { name: "Add family member" }).click();
  await fam.getByLabel(/^Relation/).selectOption("child");
  await fam.getByLabel(/^Given names/).fill("Yasmine");
  await fam.getByLabel(/^Date of birth/).fill("2016-03-04");
  await fam.getByLabel(/^Dependent/).check();
  await fam.getByRole("button", { name: "Add", exact: true }).click();
  await fam.getByText("Yasmine").waitFor();
  await fam.getByText("Dependent", { exact: true }).waitFor();
  await fam.getByRole("button", { name: "Add family member" }).click();
  await fam.getByLabel(/^Relation/).selectOption("spouse");
  await fam.getByLabel(/^Given names/).fill("Leila");
  await fam.getByRole("button", { name: "Add", exact: true }).click();
  await fam.getByText("Leila").waitFor();
  const members = await alice.getByTestId("family-member").allInnerTexts();
  assert.ok(members.length === 2 && members[0]!.includes("Leila") && members[1]!.includes("Yasmine"), `spouse first, then children: ${members.join(" | ")}`);
  await alice.screenshot({ path: `${shotDir}/18-candidate-details.png`, fullPage: true });
  await a11y(alice, "candidate details (EN)");
  ok("family: dependent child and spouse recorded (parents stay on the profile)");

  const bobDetails = await bob.evaluate(async (u) => (await fetch(`/api/v1/candidates/${u.split("/").pop()}/details`)).status, detailUrl);
  assert.ok(bobDetails === 401 || bobDetails === 404, `Bob's API call is refused (${bobDetails})`);
  ok("STAFF ISOLATION: Bob cannot read Alice's candidate contacts, passports or family");

  await m.goto(detailUrl); // mobile, Arabic
  await m.getByText("جوازات السفر").waitFor();
  await m.getByText("•••• 4321").waitFor();
  await m.getByText("مُعال", { exact: true }).waitFor();
  const ovCand = await m.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(ovCand <= 1, `no horizontal scroll on candidate details (mobile AR), overflow ${ovCand}px`);
  await m.screenshot({ path: `${shotDir}/19-candidate-details-mobile-ar.png`, fullPage: true });
  await a11y(m, "candidate details (mobile, AR RTL)");
  ok("candidate details in Arabic on mobile with no overflow");

  // ------------------------------------------------------------------ 11. DUPLICATES: cross-staff match → fixed message for staff, owner reviews
  const dupCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const bd = await dupCtx.newPage();
  await signIn(bd, seed.users.bob.email);
  await bd.waitForURL(`${BASE}/`);
  assert.equal(await bd.getByRole("link", { name: "Duplicate review" }).count(), 0, "staff have no duplicate queue");
  await bd.goto(`${BASE}/candidates/new`);
  await bd.getByLabel(/Given names/).fill("Sami");
  await bd.getByLabel(/Family name/).fill("Gharbi");
  await bd.getByRole("button", { name: "Create candidate" }).click();
  await bd.waitForURL(/created=1$/);
  const bobCandUrl = bd.url().split("?")[0]!;
  const bc = bd.getByTestId("contacts");
  await bc.getByRole("button", { name: "Add contact" }).click();
  await bd.getByLabel(/^Number or address/).fill("+355 69 123 4567"); // the same personal number as Alice's candidate
  await bc.getByRole("button", { name: "Add", exact: true }).click();
  const dupBox = bd.getByTestId("duplicates");
  await dupBox.getByText("An existing candidate record may already exist. Please contact administration.").waitFor();
  const dupText = await bd.locator("main").innerText();
  assert.ok(!/Ahmed|Ben Ali|Alice/.test(dupText), "no name, owner or file of the other candidate is shown");
  await a11y(bd, "candidate with a hidden duplicate (EN)");
  ok("BR-02: a match on another staff member's candidate shows only the fixed 'contact administration' message");

  await owner.goto(`${BASE}/duplicates`);
  const review = owner.getByTestId("duplicate-review").filter({ hasText: "Sami Gharbi" });
  await review.waitFor();
  await review.getByText("Phone", { exact: true }).waitFor();
  await review.getByText("Ahmed Second-Editor Ben Ali").waitFor();
  await owner.screenshot({ path: `${shotDir}/20-duplicate-review.png`, fullPage: true });
  await a11y(owner, "duplicate review queue (EN)");
  await review.getByLabel("Note (optional)").fill("Family members share this phone");
  await review.getByRole("button", { name: "Not the same person" }).click();
  await owner.getByText("Decision saved.").waitFor();
  await owner.getByRole("tab", { name: /^Not the same person \(1\)/ }).click();
  await owner.getByTestId("duplicate-review").filter({ hasText: "Family members share this phone" }).waitFor();
  ok("the owner sees both candidates of the pair and records 'not the same person' with a note");

  await bd.goto(bobCandUrl);
  await bd.getByTestId("contacts").getByText("+355 69 123 4567").waitFor();
  assert.equal(await bd.getByTestId("duplicates").count(), 0, "a dismissed pair no longer warns staff");
  assert.equal(await bd.getByText("An existing candidate record may already exist.", { exact: false }).count(), 0, "nor does the contact row");
  await dupCtx.close();
  ok("after the decision, staff no longer see the warning");

  // ------------------------------------------------------------------ 12. MERGE: keep one file, archive the other, undo
  const newWithPhone = async (given: string, family: string) => {
    await owner.goto(`${BASE}/candidates/new`);
    await owner.getByLabel(/Given names/).fill(given);
    await owner.getByLabel(/Family name/).fill(family);
    await owner.getByRole("button", { name: "Create candidate" }).click();
    await owner.waitForURL(/created=1$/);
    const url = owner.url().split("?")[0]!;
    const oc = owner.getByTestId("contacts");
    await oc.getByRole("button", { name: "Add contact" }).click();
    await owner.getByLabel(/^Number or address/).fill("+355 68 765 4321");
    await oc.getByRole("button", { name: "Add", exact: true }).click();
    await oc.getByText("+355 68 765 4321").waitFor();
    return url;
  };
  await newWithPhone("Nora", "Lika");
  const otherUrl = await newWithPhone("Nora", "Lika-Shehu");
  await owner.goto(`${BASE}/duplicates`);
  const pair = owner.getByTestId("duplicate-review").filter({ hasText: "Lika-Shehu" });
  await pair.getByRole("button", { name: "Same person", exact: true }).click();
  await owner.getByText("Decision saved.").waitFor();
  await owner.getByRole("tab", { name: /^Same person/ }).click();
  const sp = owner.getByTestId("duplicate-review").filter({ hasText: "Lika-Shehu" });
  await sp.getByRole("button", { name: "Keep Nora Lika", exact: true }).click();
  await sp.getByText("Keep Nora Lika and archive Nora Lika-Shehu?").waitFor();
  await owner.screenshot({ path: `${shotDir}/21-merge-confirm.png`, fullPage: true });
  await sp.getByRole("button", { name: "Keep Nora Lika", exact: true }).click();
  await owner.getByText("Files merged.").waitFor();
  await sp.getByTestId("merge-line").waitFor();
  await a11y(owner, "duplicate review with a merge (EN)");
  ok("the owner merges a 'same person' pair, keeping one file");

  await owner.goto(otherUrl);
  await owner.getByTestId("merged-notice").waitFor();
  assert.equal(await owner.getByRole("button", { name: "Save changes" }).count(), 0, "a merged file cannot be edited");
  await owner.getByRole("link", { name: "Open the file that was kept" }).click();
  await owner.getByRole("heading", { name: "Nora Lika", exact: true }).waitFor();
  await owner.screenshot({ path: `${shotDir}/22-merged-file.png`, fullPage: true });
  ok("the merged file is archived, read-only, and links to the file that was kept");

  await owner.goto(`${BASE}/duplicates`);
  await owner.getByRole("tab", { name: /^Same person/ }).click();
  const sp2 = owner.getByTestId("duplicate-review").filter({ hasText: "Lika-Shehu" });
  await sp2.getByRole("button", { name: "Undo merge" }).click();
  await sp2.getByRole("button", { name: "Undo merge" }).click();
  await owner.getByText("Merge undone.").waitFor();
  await owner.goto(otherUrl);
  await owner.getByRole("button", { name: "Save changes" }).waitFor();
  assert.equal(await owner.getByTestId("merged-notice").count(), 0, "undo restores the file");
  ok("undo restores the merged file");

  // ------------------------------------------------------------------ 13. CALENDAR: one event from the card and the calendar
  const tiraneToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Tirane", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  await owner.goto(otherUrl);
  const ce = owner.getByTestId("candidate-events");
  await ce.getByRole("button", { name: "Add appointment" }).click();
  await ce.getByLabel("What").fill("Embassy interview");
  await ce.getByLabel("Type").selectOption("visa");
  await ce.getByLabel("Starts").fill(`${tiraneToday}T23:00`);
  await ce.getByLabel("Where").fill("Embassy, Tirana");
  await ce.getByRole("button", { name: "Add appointment" }).click();
  await ce.getByText("Saved.").waitFor();
  await ce.getByTestId("event-item").filter({ hasText: "Embassy interview" }).waitFor();
  await a11y(owner, "candidate appointments (EN)");
  ok("an appointment is added from the candidate's file");

  await owner.goto(`${BASE}/calendar`);
  const calItem = owner.getByTestId("event-item").filter({ hasText: "Embassy interview" });
  await calItem.waitFor();
  await calItem.getByText("Nora Lika-Shehu").waitFor();
  await owner.screenshot({ path: `${shotDir}/23-calendar.png`, fullPage: true });
  await a11y(owner, "calendar week (EN)");
  await calItem.getByRole("button", { name: "Change or reschedule" }).click();
  const form = owner.getByTestId("event-form");
  await form.getByLabel("What").fill("Embassy interview (moved)");
  await form.getByLabel("Starts").fill(`${tiraneToday}T22:30`);
  await form.getByRole("button", { name: "Save changes" }).click();
  await owner.getByText("Saved.").waitFor();
  await owner.getByTestId("event-item").filter({ hasText: "Embassy interview (moved)" }).waitFor();
  ok("the same appointment is rescheduled from the calendar");

  await owner.goto(otherUrl);
  const items = owner.getByTestId("candidate-events").getByTestId("event-item");
  await items.filter({ hasText: "Embassy interview (moved)" }).waitFor();
  assert.equal(await items.count(), 1, "one event, not a copy");
  await items.first().getByRole("button", { name: "Cancel", exact: true }).click();
  await owner.getByLabel("Reason for cancelling").fill("Embassy closed");
  await owner.getByRole("button", { name: "Cancel appointment" }).click();
  await owner.getByText("Cancelled: Embassy closed").waitFor();
  await owner.goto(`${BASE}/calendar`);
  await owner.getByTestId("calendar-day").first().waitFor();
  assert.equal(await owner.getByTestId("event-item").filter({ hasText: "Embassy interview" }).count(), 0, "a cancelled event leaves the calendar");
  ok("the change shows on the file; cancelling with a reason removes it from the calendar");

  const calM = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const cm = await calM.newPage();
  await signIn(cm, seed.users.alice.email);
  await cm.waitForURL(`${BASE}/`);
  await cm.goto(`${BASE}/calendar`);
  await cm.getByRole("button", { name: "العربية" }).click();
  await cm.getByRole("heading", { name: "التقويم" }).waitFor();
  const ovCal = await cm.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(ovCal <= 1, `no horizontal scroll on the calendar (mobile AR), overflow ${ovCal}px`);
  await cm.screenshot({ path: `${shotDir}/24-calendar-mobile-ar.png`, fullPage: true });
  await a11y(cm, "calendar (mobile, AR RTL)");
  await calM.close();
  ok("calendar in Arabic on mobile with no overflow");

  // ------------------------------------------------------------------ 14. REASSIGN: only the owner moves a file, with a reason and history
  await bob.goto(otherUrl);
  await bob.getByText("This record does not exist or you do not have access to it.").waitFor();
  ok("before reassignment Bob cannot open the owner's file");
  await owner.goto(otherUrl);
  const asg = owner.getByTestId("candidate-assignment");
  await asg.getByText("Demo Owner").first().waitFor();
  await asg.getByRole("button", { name: "Reassign" }).click();
  await asg.getByLabel("Assigned to").selectOption({ label: "Bob Staff" });
  await asg.getByLabel("Owner", { exact: true }).selectOption({ label: "Bob Staff" });
  await asg.getByLabel("Department").selectOption({ label: "Tirana desk" });
  await asg.getByLabel("Reason").fill("Bob handles Tirana files now");
  await asg.getByRole("button", { name: "Save reassignment" }).click();
  await asg.getByText("Reassigned.").waitFor();
  await asg.getByText("Tirana desk").first().waitFor();
  await asg.getByText(/Assignment history \(1\)/).click();
  await asg.getByTestId("assignment-history").getByText("Reason: Bob handles Tirana files now").waitFor();
  await asg.getByTestId("assignment-history").getByText("Assigned to: Demo Owner → Bob Staff").waitFor();
  await a11y(owner, "candidate assignment (EN)");
  await owner.screenshot({ path: `${shotDir}/25-reassign.png`, fullPage: true });
  ok("the owner reassigns a file to Bob and a department, with a reason kept in the history");
  // the main form still saves after the reassignment (its version was refreshed)
  await owner.getByLabel(/Given names/).fill("Nora A.");
  await owner.getByRole("button", { name: "Save changes" }).first().click();
  await owner.getByText("Saved.").first().waitFor();
  ok("the file still saves after a reassignment (no false conflict)");
  await bob.goto(otherUrl);
  const basg = bob.getByTestId("candidate-assignment");
  await basg.getByText("Bob Staff").first().waitFor();
  assert.equal(await basg.getByRole("button", { name: "Reassign" }).count(), 0, "staff see no Reassign button");
  ok("Bob now opens the file, sees who handles it, and cannot reassign it");

  // ------------------------------------------------------------------ 15. INSIDE ALBANIA: requests go to Amani by account; the office approves
  const iw = await browser.newPage();
  const inside = `inside.${Date.now()}@example.test`;
  await iw.goto(`${WEB}/en/contact?interest=albania_inside`);
  await iw.getByLabel(/Full name/).fill("Elira Inside");
  await iw.getByLabel(/^Email/).fill(inside);
  await iw.getByLabel(/Country/).fill("Albania");
  await iw.getByLabel(/Nationality/).fill("Kosovo");
  await iw.getByRole("checkbox").check();
  await iw.getByRole("button", { name: "Send message" }).click();
  await iw.getByText("Thank you. We have received your message").waitFor();
  await owner.goto(`${BASE}/inquiries`);
  await owner.getByTestId("inside-albania-settings").getByLabel("Handler").locator("option:checked", { hasText: "Amani" }).waitFor({ state: "attached" });
  const ic = owner.getByRole("listitem").filter({ hasText: inside });
  await ic.getByText("Assigned to Amani (Inside Albania) · Inside Albania").waitFor();
  await ic.getByText("Waiting for office approval").waitFor();
  await ic.getByText("Lives in: Albania · Nationality: Kosovo").waitFor();
  ok("a website request from someone living in Albania is assigned to Amani by account and waits for office approval");
  await ic.getByRole("button", { name: "Approve and create candidate" }).click();
  await ic.getByText("Candidate created").waitFor();
  await ic.getByRole("link", { name: "Open candidate" }).waitFor();
  assert.equal(await ic.getByRole("button", { name: "Approve and create candidate" }).count(), 0);
  await owner.screenshot({ path: `${shotDir}/26-inside-albania.png`, fullPage: true });
  await a11y(owner, "inquiries with Inside Albania routing");
  ok("the office approves it once into a candidate, and the approve button disappears");
  // the owner moves a general request (e.g. from WhatsApp) to Inside Albania; the confirmation names who and when
  const gc = owner.getByRole("listitem").filter({ hasText: uniq });
  await gc.getByRole("button", { name: "Assign to Inside Albania" }).click();
  await gc.getByRole("status").filter({ hasText: /Assigned to Amani \(Inside Albania\) · Inside Albania · .* · by Demo Owner/ }).waitFor();
  await gc.getByText("Assignment history").click();
  await gc.getByText(/assigned: Amani \(Inside Albania\) · Demo Owner/).waitFor();
  ok("the owner moves another request to Inside Albania and sees who, when and by whom, with the history");
  await iw.close();

  // ------------------------------------------------------------------ 16. EMPLOYER REQUESTS: many may ask, one reservation at a time
  await owner.goto(otherUrl);
  const rq = owner.getByTestId("employer-requests");
  await rq.getByText("Available", { exact: true }).waitFor();
  for (const emp of ["Sunrise Construction", "Harbor Metalworks"]) {
    await rq.getByRole("button", { name: "Record an employer request" }).click();
    await rq.getByLabel("Employer", { exact: true }).selectOption({ label: emp });
    await rq.getByLabel("Employer contact").fill("Ana HR");
    await rq.getByLabel("Comment").fill(`${emp} asked by email`);
    await rq.getByRole("button", { name: "Save request" }).click();
    await rq.getByTestId("employer-request").filter({ hasText: emp }).getByText("Waiting for office approval").waitFor();
  }
  ok("two employers' requests for the same candidate are recorded and wait for the office");
  const sun = rq.getByTestId("employer-request").filter({ hasText: "Sunrise Construction" });
  await sun.getByRole("button", { name: "Approve and reserve" }).click();
  await sun.getByLabel("Reservation period (days)").fill("14");
  await sun.getByRole("button", { name: "Confirm" }).click();
  await sun.getByText("Approved", { exact: true }).waitFor();
  await rq.getByText(/^Reserved for Sunrise Construction until /).waitFor();
  await sun.getByText("Employer may see: Name, Professional details").waitFor();
  const har = rq.getByTestId("employer-request").filter({ hasText: "Harbor Metalworks" });
  await har.getByRole("button", { name: "Approve and reserve" }).click();
  await har.getByRole("button", { name: "Confirm" }).click();
  await har.getByText(/already reserved for Sunrise Construction until/).waitFor();
  await owner.screenshot({ path: `${shotDir}/27-employer-requests.png`, fullPage: true });
  await a11y(owner, "employer requests on the candidate");
  ok("approving reserves the candidate; a second employer is told who holds the reservation and until when");
  await har.getByRole("button", { name: "Cancel" }).click();
  await sun.getByRole("button", { name: "Revoke access" }).click();
  await sun.getByText("Sunrise Construction will no longer see Nora").waitFor();
  await sun.getByLabel("Reason (optional)").fill("Candidate declined");
  await sun.getByRole("button", { name: "Confirm" }).click();
  await sun.getByText("Access revoked", { exact: true }).waitFor();
  await sun.getByText(/^Employer access revoked on /).waitFor();
  await rq.getByText("Available", { exact: true }).waitFor();
  await sun.getByText("History").click();
  await sun.getByTestId("request-history").getByText(/Access revoked · Demo Owner · Candidate declined/).waitFor();
  ok("revoking access ends the reservation, keeps the request and its history");
  await har.getByRole("button", { name: "Approve and reserve" }).click();
  await har.getByRole("button", { name: "Confirm" }).click();
  await rq.getByText(/^Reserved for Harbor Metalworks until /).waitFor();
  await owner.goto(`${BASE}/requests`);
  await owner.getByRole("heading", { name: "Employer requests" }).waitFor();
  await owner.getByText("No requests here").waitFor();
  await owner.getByLabel("Employer requests").selectOption("approved");
  await owner.getByTestId("employer-request").filter({ hasText: "Harbor Metalworks" }).waitFor();
  await a11y(owner, "employer requests page");
  ok("once released, the other employer can be approved; the office page lists requests by state");

  // ------------------------------------------------------------------ 17. INTERVIEWS AND EMPLOYER DOCUMENTS on an approved request
  await owner.goto(otherUrl);
  const harb = owner.getByTestId("employer-requests").getByTestId("employer-request").filter({ hasText: "Harbor Metalworks" });
  await harb.getByRole("button", { name: "Propose an interview" }).click();
  const nextYear = new Date().getFullYear() + 1;
  await harb.getByLabel("Date and time").fill(`${nextYear}-03-10T10:00`);
  await harb.getByLabel("Interviewer").fill("Ana HR");
  await harb.getByLabel("Link or address").fill("https://meet.example/harbor");
  await harb.getByRole("button", { name: "Propose an interview" }).click();
  const iv = harb.getByTestId("interview");
  await iv.getByText("Proposed", { exact: true }).waitFor();
  await iv.getByText(/· 30 min · Video call$/).waitFor();
  await iv.getByRole("button", { name: "Confirm" }).click();
  await iv.getByText("Confirmed", { exact: true }).waitFor();
  ok("an interview is proposed in Tirana time and confirmed on the approved request");
  const pdfBytes = (body: string) => Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Type /Catalog ${body} >>\nendobj\n%%EOF\n`, "latin1");
  await harb.getByLabel("Type").selectOption("contract");
  await harb.getByLabel(/^File \(PDF/).setInputFiles({ name: "Harbor contract.pdf", mimeType: "application/pdf", buffer: pdfBytes("") });
  await harb.getByRole("button", { name: "Upload" }).click();
  const doc1 = harb.getByTestId("employer-document").filter({ hasText: "Harbor contract.pdf" });
  await doc1.getByText("Waiting for review").waitFor();
  await doc1.getByText(/^Contract · Version 1 ·/).waitFor();
  await doc1.getByRole("button", { name: "Accept" }).click();
  await doc1.getByText("Accepted", { exact: true }).waitFor();
  ok("an employer contract is uploaded as version 1, reviewed and accepted");
  await harb.getByLabel("Type").selectOption("visa");
  await harb.getByLabel(/^File \(PDF/).setInputFiles({ name: "visa.pdf", mimeType: "application/pdf", buffer: pdfBytes("/OpenAction << /S /JavaScript /JS (app.alert(1)) >>") });
  await harb.getByRole("button", { name: "Upload" }).click();
  const bad = harb.getByTestId("employer-document").filter({ hasText: "visa.pdf" });
  await bad.getByText("Blocked", { exact: true }).waitFor();
  await bad.getByText("Failed the safety check: active content: /JavaScript").waitFor();
  if (await bad.getByRole("button", { name: "Download" }).count()) throw new Error("a blocked file offers a download");
  await harb.getByText("Approved", { exact: true }).waitFor(); // reviewing documents never moves the request
  await owner.screenshot({ path: `${shotDir}/28-interviews-documents.png`, fullPage: true });
  await a11y(owner, "interviews and employer documents");
  ok("a file with active content is kept for the record but blocked, with no download");

  // ------------------------------------------------------------------ 18. AGENCIES: who is responsible, follow-ups, the agency on a candidate
  await alice.goto(`${BASE}/agencies`);
  await alice.getByRole("heading", { name: "Agencies" }).waitFor();
  await alice.getByTestId("agency").filter({ hasText: /^Kathmandu Manpower \(demo\)/ }).waitFor();
  if (await alice.getByText("Dhaka Overseas (demo)").count()) throw new Error("staff see an agency they are not responsible for");
  await owner.goto(`${BASE}/agencies`);
  await owner.getByTestId("agency").filter({ hasText: "Dhaka Overseas (demo)" }).getByText(/Management only/).waitFor();
  ok("staff see only the agencies they are responsible for; the owner also sees management-only agencies");
  await alice.getByRole("button", { name: "Add agency" }).click();
  const af = alice.getByRole("form", { name: "Add agency" });
  await af.getByLabel("Name", { exact: true }).fill("Lumbini Recruiters");
  await af.getByLabel(/^Country code/).fill("NP");
  await af.getByLabel("City").fill("Butwal");
  await af.getByRole("button", { name: "Create agency" }).click();
  await alice.getByText("Agency created.").waitFor();
  await alice.getByTestId("agency").filter({ hasText: "Lumbini Recruiters" }).click();
  await alice.getByRole("heading", { name: "Lumbini Recruiters" }).waitFor();
  const agencyUrl = alice.url();
  await alice.getByText("To activate, add a phone or WhatsApp and an e-mail.").waitFor();
  assert.equal(await alice.getByRole("button", { name: "Activate" }).isDisabled(), true, "a draft without contacts cannot be activated");
  await alice.getByLabel("Phone", { exact: true }).fill("00977 71 540 000");
  await alice.getByLabel("E-mail").fill("Info@Lumbini.test");
  await alice.getByRole("button", { name: "Save changes" }).click();
  await alice.getByText("Agency saved.").waitFor();
  assert.equal(await alice.getByLabel("Phone", { exact: true }).inputValue(), "+97771540000");
  assert.equal(await alice.getByLabel("E-mail").inputValue(), "info@lumbini.test");
  await alice.getByRole("button", { name: "Activate" }).click();
  await alice.getByRole("button", { name: "Back to draft" }).waitFor();
  if (await alice.getByRole("button", { name: "Suspend" }).count()) throw new Error("staff are offered the owner's suspend action");
  ok("an agency becomes active only with official contacts, stored in one international form");
  const yday = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Tirane" }).format(new Date(Date.now() - 86_400_000));
  const fuf = alice.getByRole("form", { name: "Add follow-up" });
  await fuf.getByLabel("When (Tirana time)").fill(`${yday}T10:00`);
  await fuf.getByLabel("Purpose").fill("Ask for the passport copies");
  await fuf.getByRole("button", { name: "Add follow-up" }).click();
  await alice.getByText("Follow-up added.").waitFor();
  await alice.getByTestId("follow-up").filter({ hasText: "Ask for the passport copies" }).getByText("Overdue", { exact: true }).waitFor();
  await alice.goto(`${BASE}/agencies`);
  const mine = alice.getByTestId("my-follow-ups");
  await mine.getByText("Ask for the passport copies").waitFor();
  await mine.getByText("Overdue", { exact: true }).waitFor();
  await a11y(alice, "agencies list");
  ok("an overdue follow-up shows in the person's daily list");

  await owner.goto(agencyUrl);
  await owner.getByRole("heading", { name: "Lumbini Recruiters" }).waitFor();
  await owner.getByLabel("New responsible person").selectOption({ label: "Bob Staff" });
  await owner.getByLabel("Reason").fill("Bob covers Nepal from now on");
  await owner.getByRole("button", { name: "Change responsible person" }).click();
  await owner.getByText("Responsible person changed.").waitFor();
  const ah = owner.getByTestId("agency-history");
  await ah.getByText("Alice Staff → Bob Staff").waitFor();
  await ah.getByText("1 open follow-ups moved").waitFor();
  await owner.getByTestId("follow-up").filter({ hasText: "Ask for the passport copies" }).getByText(/· Bob Staff$/).waitFor();
  await owner.screenshot({ path: `${shotDir}/29-agency.png`, fullPage: true });
  await a11y(owner, "agency page");
  await alice.goto(agencyUrl);
  await alice.getByText("No matching agencies").waitFor();
  await bob.goto(`${BASE}/agencies`);
  await bob.getByTestId("agency").filter({ hasText: "Lumbini Recruiters" }).waitFor();
  ok("only the owner changes who is responsible; open follow-ups move and the previous person loses access");

  await owner.goto(otherUrl);
  const ca = owner.getByTestId("candidate-agency");
  await ca.getByText("Direct candidate (not through an agency).").waitFor();
  await ca.getByLabel("Agency").selectOption({ label: "Kathmandu Manpower (demo) (NP)" });
  await ca.getByRole("button", { name: "Link agency" }).click();
  await ca.getByText("This candidate has personal contacts. Archive them before linking an agency.").waitFor();
  await owner.goto(`${BASE}/candidates/new`);
  await owner.getByLabel(/Given names/).fill("Bishal");
  await owner.getByLabel(/Family name/).fill("Gurung");
  await owner.getByRole("button", { name: "Create candidate" }).click();
  await owner.waitForURL(/created=1$/);
  const ca2 = owner.getByTestId("candidate-agency");
  await ca2.getByLabel("Agency").selectOption({ label: "Kathmandu Manpower (demo) (NP)" });
  await ca2.getByRole("button", { name: "Link agency" }).click();
  await ca2.getByText("Agency saved.").waitFor();
  await ca2.getByText(/^Reach this candidate through the agency\. Responsible: Alice Staff$/).waitFor();
  await ca2.getByText("+9771400000").waitFor();
  const oc2 = owner.getByTestId("contacts");
  await oc2.getByRole("button", { name: "Add contact" }).click();
  await owner.getByLabel(/^Number or address/).fill("+355 69 777 8888");
  await oc2.getByRole("button", { name: "Add", exact: true }).click();
  await owner.getByText("This candidate comes through an agency: add only the agency's official contacts, not personal ones.").waitFor();
  await owner.screenshot({ path: `${shotDir}/30-candidate-agency.png`, fullPage: true });
  ok("a candidate with personal contacts cannot be linked; an agency candidate shows the agency and refuses personal contacts");

  // ------------------------------------------------------------------ 19. PRICES: partner rules, the saved price on an application, hidden amounts
  const bishalUrl = owner.url();
  await owner.goto(`${BASE}/prices`);
  const seeded = owner.getByTestId("price-rule").filter({ hasText: "Kathmandu Manpower (demo)" });
  await seeded.getByText("1,200.00 EUR").waitFor();
  await seeded.getByText("Partner default").waitFor();
  await owner.getByRole("button", { name: "Add price rule" }).click();
  await owner.getByLabel("Partner type").selectOption({ label: "Employer (cost)" });
  await owner.getByLabel("Partner", { exact: true }).selectOption({ label: "Sunrise Construction" });
  await owner.getByLabel("Amount").fill("300");
  await owner.getByRole("button", { name: "Save rule" }).click();
  await owner.getByText("Price rule saved.").waitFor();
  await owner.getByTestId("price-rule").filter({ hasText: "Sunrise Construction" }).getByText("300.00 EUR").waitFor();
  await owner.screenshot({ path: `${shotDir}/31-prices.png`, fullPage: true });
  await a11y(owner, "prices");
  ok("the owner sees the agency's sale price and adds an employer cost rule");

  await owner.goto(bishalUrl);
  await owner.getByLabel("Employer", { exact: true }).selectOption({ label: "Sunrise Construction · Albania" });
  await owner.getByLabel("Position").fill("Welder");
  await owner.getByRole("button", { name: "Submit application" }).click();
  await owner.getByText("Application submitted. Status: Applied to employer.").waitFor();
  const bapp = owner.locator('[data-testid="application"]', { hasText: "Sunrise Construction" });
  await bapp.getByText("Price", { exact: true }).click();
  const bprice = bapp.getByTestId("application-price");
  await bprice.getByText("1,200.00 EUR").waitFor();
  await bprice.getByText("300.00 EUR").waitFor();
  await bprice.getByRole("button", { name: "Save this price" }).click();
  await bprice.getByText("Price saved.").waitFor();
  await bprice.getByText("900.00 EUR").waitFor();
  await bprice.getByRole("button", { name: "Apply current prices" }).waitFor();
  await owner.screenshot({ path: `${shotDir}/32-application-price.png`, fullPage: true });
  ok("the application's price comes from the rules (agency sale, employer cost) and is saved with the expected margin");

  await alice.goto(detailUrl);
  const aapp = alice.locator('[data-testid="application"]', { hasText: "Sunrise Construction" }).first();
  await aapp.getByText("Price", { exact: true }).click();
  const aprice = aapp.getByTestId("application-price");
  await aprice.getByText("Direct candidate: no sale price").waitFor();
  await aprice.getByText("Hidden", { exact: true }).waitFor();
  assert.equal(await aprice.getByText("300.00 EUR").count(), 0);
  ok("staff without the cost permission see the employer cost as hidden; a direct candidate has no sale price");

  // ------------------------------------------------------------------ 20. LEDGER: balanced draft, maker-checker, posting, trial balance
  await alice.goto(`${BASE}/ledger`);
  await alice.getByTestId("ledger-entry").filter({ hasText: "Service fee, demo candidate" }).getByText("Posted").waitFor();
  await alice.getByRole("button", { name: "New entry" }).click();
  await alice.getByLabel("Description").fill("Agency fee, Bishal Gurung");
  const lf = alice.getByTestId("ledger-line-form");
  await lf.nth(0).getByLabel("Account").selectOption({ label: "1100 Receivables from agencies" });
  await lf.nth(0).getByLabel("Amount").fill("500");
  await lf.nth(0).getByLabel("Partner (optional)").selectOption({ label: "Kathmandu Manpower (demo) (agency)" });
  await lf.nth(1).getByLabel("Account").selectOption({ label: "4000 Service fees" });
  await lf.nth(1).getByLabel("Amount").fill("450");
  await alice.getByTestId("ledger-form-totals").getByText(/difference 50\.00/).waitFor();
  await lf.nth(1).getByLabel("Amount").fill("500");
  await alice.getByRole("button", { name: "Save as draft" }).click();
  await alice.getByText("Draft saved.").waitFor();
  const aentry = alice.getByTestId("ledger-entry").filter({ hasText: "Agency fee, Bishal Gurung" });
  await aentry.getByRole("button", { name: /Agency fee, Bishal Gurung/ }).click();
  await aentry.getByRole("button", { name: "Submit for approval" }).click();
  await alice.getByTestId("ledger-entry").filter({ hasText: "Agency fee, Bishal Gurung" }).getByText("Waiting for approval").waitFor();
  await alice.getByTestId("ledger-entry").filter({ hasText: "Agency fee, Bishal Gurung" }).getByRole("button", { name: /Agency fee/ }).click();
  await alice.getByText("Someone else must approve an entry you prepared.").waitFor();
  assert.equal(await alice.getByRole("button", { name: "Approve" }).count(), 0);
  await alice.screenshot({ path: `${shotDir}/33-ledger-staff.png`, fullPage: true });
  await a11y(alice, "ledger");
  ok("staff prepare a balanced entry and submit it, but cannot approve their own entry");

  await owner.goto(`${BASE}/ledger`);
  const oentry = () => owner.getByTestId("ledger-entry").filter({ hasText: "Agency fee, Bishal Gurung" });
  await oentry().getByRole("button", { name: /Agency fee/ }).click();
  await oentry().getByRole("button", { name: "Approve" }).click();
  await oentry().getByText("Approved", { exact: true }).waitFor();
  await oentry().getByRole("button", { name: /Agency fee/ }).click();
  await oentry().getByRole("button", { name: "Post", exact: true }).click();
  await oentry().getByText("Posted", { exact: true }).waitFor();
  await oentry().getByText(/^JE-\d{4}-\d{6}/).waitFor();
  const tb = owner.getByTestId("trial-balance");
  // Receivables: the 1,200 demo entry + the 1,500 demo invoice − the 500 demo receipt + this 500 entry.
  await tb.getByRole("row").filter({ hasText: "Receivables from agencies" }).getByText("2,700.00 EUR").first().waitFor();
  await tb.getByRole("row").filter({ hasText: "Total EUR" }).getByText("3,700.00 EUR").first().waitFor();
  await owner.getByText("Setup (owner only)").waitFor();
  await owner.getByTestId("ledger-period").filter({ hasText: "Open" }).waitFor();
  await owner.screenshot({ path: `${shotDir}/34-ledger-owner.png`, fullPage: true });
  ok("the owner approves and posts the entry; it gets a number and the trial balance shows it");

  // ------------------------------------------------------------------ 21. INVOICES AND PAYMENTS: maker-checker, allocation, invoice from a price
  await alice.goto(`${BASE}/finance`);
  const demoInv = alice.getByTestId("fin-doc").filter({ hasText: "Placement fee, demo candidate" });
  await demoInv.getByText("Posted", { exact: true }).waitFor();
  await demoInv.getByText("1,000.00 EUR open").waitFor();
  await alice.getByRole("button", { name: "New invoice or bill" }).click();
  await alice.getByLabel("Partner", { exact: true }).selectOption({ label: "Kathmandu Manpower (demo) (agency)" });
  await alice.getByLabel("Subject").fill("Placement fee, Bishal Gurung");
  const fl = alice.getByTestId("fin-line-form").first();
  await fl.getByLabel("Description").fill("Placement");
  await fl.getByLabel("Account").selectOption({ label: "4000 Service fees" });
  await fl.getByLabel("Amount").fill("800");
  await alice.getByTestId("fin-form-total").getByText("Total: 800.00 EUR").waitFor();
  await alice.getByRole("button", { name: "Save as draft" }).click();
  await alice.getByText("Draft saved. Submit it for approval when it is ready.").waitFor();
  const ainv = () => alice.getByTestId("fin-doc").filter({ hasText: "Placement fee, Bishal Gurung" });
  await ainv().getByRole("button", { name: /Placement fee, Bishal Gurung/ }).click();
  await ainv().getByRole("button", { name: "Submit for approval" }).click();
  await ainv().getByText("Waiting for approval").waitFor();
  await ainv().getByRole("button", { name: /Placement fee, Bishal Gurung/ }).click();
  await alice.getByText("Someone else must approve an entry you prepared.").waitFor();
  assert.equal(await ainv().getByRole("button", { name: "Approve" }).count(), 0);
  await alice.getByRole("button", { name: "Record payment" }).click();
  await alice.getByLabel("Partner", { exact: true }).selectOption({ label: "Kathmandu Manpower (demo) (agency)" });
  await alice.getByLabel("Amount").fill("300");
  await alice.getByLabel("Reference (optional)").fill("Transfer 4471");
  await alice.getByRole("button", { name: "Record payment" }).click();
  await alice.getByText("Payment recorded. Someone else must confirm it.").waitFor();
  await alice.getByTestId("fin-payment").filter({ hasText: "Transfer 4471" }).getByText("Waiting for confirmation").waitFor();
  await alice.screenshot({ path: `${shotDir}/35-finance-staff.png`, fullPage: true });
  await a11y(alice, "finance");
  ok("staff prepare an invoice and record a payment, but cannot approve or confirm their own work");

  await owner.goto(bishalUrl);
  const fapp = owner.locator('[data-testid="application"]', { hasText: "Sunrise Construction" });
  await fapp.getByText("Price", { exact: true }).click();
  await fapp.getByTestId("application-price").getByRole("button", { name: "Draft invoice from this price" }).click();
  await fapp.getByTestId("application-price").getByText("Draft created.").waitFor();
  await owner.goto(`${BASE}/finance`);
  await owner.getByTestId("fin-doc").filter({ hasText: "Placement fee: " }).getByText("Draft", { exact: true }).waitFor();
  const oinv = () => owner.getByTestId("fin-doc").filter({ hasText: "Placement fee, Bishal Gurung" });
  await oinv().getByRole("button", { name: /Placement fee, Bishal Gurung/ }).click();
  await oinv().getByRole("button", { name: "Approve" }).click();
  await oinv().getByText("Approved", { exact: true }).waitFor();
  await oinv().getByRole("button", { name: /Placement fee, Bishal Gurung/ }).click();
  await oinv().getByRole("button", { name: "Post", exact: true }).click();
  await oinv().getByText("800.00 EUR open").waitFor();
  await oinv().getByText(/INV-\d{4}-000002/).waitFor();
  await owner.getByRole("button", { name: "Payments", exact: true }).click();
  const opay = () => owner.getByTestId("fin-payment").filter({ hasText: "Transfer 4471" });
  await opay().getByRole("button", { name: /Transfer 4471/ }).click();
  await opay().getByRole("button", { name: "Confirm payment" }).click();
  await opay().getByText("300.00 EUR not allocated").waitFor();
  await opay().getByRole("button", { name: /Transfer 4471/ }).click();
  const invNo = /INV-\d{4}-000002/;
  const settleSel = opay().getByLabel("Settle document");
  const optLabel = (await settleSel.locator("option").allTextContents()).find((x) => invNo.test(x));
  assert.ok(optLabel, "the new invoice is offered for allocation");
  await settleSel.selectOption({ label: optLabel! });
  assert.equal(await opay().getByLabel("Amount").inputValue(), "300.00");
  await opay().getByRole("button", { name: "Allocate", exact: true }).click();
  await opay().getByText("Confirmed", { exact: true }).waitFor();
  await opay().getByText(/not allocated/).waitFor({ state: "detached" });
  await owner.getByRole("button", { name: "Invoices and bills", exact: true }).click();
  await oinv().getByText("500.00 EUR open").waitFor();
  await owner.mouse.move(0, 0);
  await owner.waitForTimeout(300); // let the tab colours finish their transition
    await owner.screenshot({ path: `${shotDir}/36-finance-owner.png`, fullPage: true });
  ok("the owner drafts an invoice from a saved price, posts the staff invoice, confirms the payment and allocates it: 500 stays open");

  // ------------------------------------------------------------------ 22. SERVICE PRICES: locked price, first advance, Paid in Full
  await alice.goto(`${BASE}/services`);
  const wiaRow = alice.getByTestId("service-row").filter({ hasText: "Work Inside Albania" });
  await wiaRow.getByTestId("service-price").getByText("500.00 EUR").waitFor();
  assert.equal(await wiaRow.getByText("Agency price").count(), 0, "staff never see the agency price");
  assert.equal(await alice.getByRole("button", { name: "Add service" }).count(), 0, "only the owner adds services");
  await alice.goto(detailUrl);
  const svp = alice.getByTestId("service-orders");
  await svp.getByRole("button", { name: "Add service" }).click();
  await svp.getByLabel("Country", { exact: true }).selectOption("AL");
  await svp.getByLabel("Service", { exact: true }).selectOption({ label: "Work Inside Albania (Employment)" });
  await svp.getByTestId("locked-price").getByText("500.00 EUR").waitFor();
  await svp.getByLabel("Amount received").fill("200");
  await svp.getByLabel("Cash box or bank account").selectOption({ label: "1010 Cash box Tirana" });
  await svp.getByLabel("Receipt number (optional)").fill("R-0001");
  await svp.getByRole("button", { name: "Save request" }).click();
  await svp.getByText("Request saved.").waitFor();
  const so = () => svp.getByTestId("service-order").filter({ hasText: "Work Inside Albania" });
  await so().getByTestId("agreed-price").getByText("500.00 EUR").waitFor();
  await so().getByTestId("pending-paid").getByText("200.00 EUR").waitFor();
  await so().getByTestId("remaining").getByText("500.00 EUR").waitFor();
  assert.equal(await so().getByTestId("confirm-payment").count(), 0, "staff cannot confirm money they recorded");
  await alice.screenshot({ path: `${shotDir}/37-service-request-staff.png`, fullPage: true });
  ok("staff add Work Inside Albania with the owner's locked 500 EUR and a 200 EUR first advance waiting for confirmation");

  await owner.goto(detailUrl);
  const osp = owner.getByTestId("service-orders");
  const oso = () => osp.getByTestId("service-order").filter({ hasText: "Work Inside Albania" });
  await oso().getByTestId("confirm-payment").click();
  await oso().getByTestId("confirmed-paid").getByText("200.00 EUR").waitFor();
  await oso().getByTestId("remaining").getByText("300.00 EUR").waitFor();
  await oso().getByRole("button", { name: "Record money received" }).click();
  await oso().getByLabel("Amount received").fill("300");
  await oso().getByRole("button", { name: "Save payment" }).click();
  await oso().getByTestId("pending-paid").getByText("300.00 EUR").waitFor();
  await oso().getByTestId("confirm-payment").click();
  await oso().getByTestId("paid-in-full").waitFor();
  await oso().getByTestId("remaining").getByText("0.00 EUR").waitFor();
  await oso().getByTestId("agreed-price").getByText("500.00 EUR").waitFor();
  await owner.screenshot({ path: `${shotDir}/38-service-paid-in-full.png`, fullPage: true });
  await a11y(owner, "candidate file with services and payments");
  await owner.goto(`${BASE}/services`);
  await owner.getByTestId("service-row").filter({ hasText: "Seasonal work Italy" }).getByText("Price not set").waitFor();
  await owner.getByTestId("service-row").filter({ hasText: "Work Inside Albania" }).getByText(/Agency price/).waitFor();
  await owner.screenshot({ path: `${shotDir}/39-service-prices-owner.png`, fullPage: true });
  await a11y(owner, "service prices");
  ok("200 confirmed leaves 300; 300 more makes it Paid in Full with the price still 500");

  // ------------------------------------------------------------------ 23. RECRUITMENT COMPANIES: deal, candidate source, direct employer = no cost
  await alice.goto(`${BASE}/recruiters`);
  const rrow = alice.getByTestId("recruiter-row").filter({ hasText: "Pokhara Recruitment (demo)" });
  await rrow.getByText("Amounts are visible to the owner only.").waitFor();
  assert.equal(await rrow.getByRole("button", { name: "New deal" }).count(), 0, "only the owner sets deals");
  await alice.goto(detailUrl);
  const cs = alice.getByTestId("candidate-source");
  await cs.getByText("Came to us directly.").waitFor();
  await cs.getByRole("button", { name: "Change source" }).click();
  await cs.getByLabel("Company", { exact: true }).selectOption({ label: "Pokhara Recruitment (demo) (NP)" });
  await cs.getByRole("button", { name: "Save source" }).click();
  await cs.getByText("Source saved.").waitFor();
  await cs.getByText("The cost is visible to the owner only.").waitFor();
  assert.equal(await cs.getByRole("button", { name: "Change source" }).count(), 0, "staff cannot change a source that is set");
  ok("staff link a direct candidate to a recruitment company; the cost stays hidden from them");

  await owner.goto(detailUrl);
  const ocs = owner.getByTestId("candidate-source");
  await ocs.getByTestId("source-cost").getByText(/300\.00 EUR.*100\.00 EUR.*200\.00 EUR/).waitFor();
  await owner.screenshot({ path: `${shotDir}/40-candidate-source-recruiter.png`, fullPage: true });
  await ocs.getByRole("button", { name: "Change source" }).click();
  await ocs.getByLabel("Source", { exact: true }).selectOption("employer");
  await ocs.getByLabel("Direct employer", { exact: true }).selectOption({ index: 1 });
  await ocs.getByLabel("Reason", { exact: true }).fill("The employer sent this candidate");
  await ocs.getByRole("button", { name: "Save source" }).click();
  await ocs.getByTestId("source-free").waitFor();
  await a11y(owner, "candidate source");
  await owner.goto(`${BASE}/recruiters`);
  await owner.getByTestId("recruiter-row").filter({ hasText: "Pokhara Recruitment (demo)" }).getByText("300.00 EUR per candidate").waitFor();
  await owner.screenshot({ path: `${shotDir}/41-recruiters-owner.png`, fullPage: true });
  await a11y(owner, "recruitment companies");
  ok("the owner sees the kept 300 EUR deal and switches the source to a direct employer with no recruitment cost");

  // ------------------------------------------------------------------ 24. SUB-AGENCIES AND AGENCY DEALS
  await alice.goto(`${BASE}/agencies`);
  await alice.getByTestId("agency").filter({ hasText: "Pokhara Sub-agent (demo)" }).getByText("Sub-agency of Kathmandu Manpower (demo)").waitFor();
  await alice.getByTestId("agency").filter({ hasText: /^Kathmandu Manpower \(demo\)/ }).getByRole("link").click();
  await alice.getByTestId("agency-structure").getByTestId("sub-agencies").getByText("Pokhara Sub-agent (demo)").waitFor();
  await alice.getByTestId("agency-deal").getByText("Agency pays us 400.00 EUR per candidate").waitFor();
  assert.equal(await alice.getByTestId("agency-deal").getByRole("button", { name: "New deal" }).count(), 0, "only the owner sets agency deals");
  await alice.getByTestId("agency-structure").getByRole("link", { name: "Add sub-agency" }).click();
  await alice.waitForURL(/\/agencies\?parent=/);
  const sf = alice.getByRole("form", { name: "Add agency" });
  await sf.getByLabel("Name", { exact: true }).fill("Butwal Sub-agent");
  await sf.getByLabel(/^Country code/).fill("NP");
  // The parent comes from the link at once, but the select only shows it after the list of main agencies has loaded; wait for that, then check.
  await alice.waitForFunction(() => [...document.querySelectorAll("select")].some((el) => el.id.endsWith("-par") && el.value !== ""));
  assert.notEqual(await sf.getByLabel("Sub-agency of (optional)").inputValue(), "", "the main agency is preselected");
  await sf.getByRole("button", { name: "Create agency" }).click();
  await alice.getByText("Agency created.").waitFor();
  await alice.getByTestId("agency").filter({ hasText: "Butwal Sub-agent" }).getByText("Sub-agency of Kathmandu Manpower (demo)").waitFor();
  await alice.screenshot({ path: `${shotDir}/42-sub-agencies.png`, fullPage: true });
  ok("staff open a sub-agency under the agency they handle; the agency deal shows to sale-price viewers, set by the owner only");

  await owner.goto(bishalUrl);
  const at = owner.getByTestId("agency-terms");
  await at.getByTestId("terms-buy").getByText("400.00 EUR").waitFor();
  await at.getByTestId("terms-balance").getByText("400.00 EUR").waitFor();
  await at.getByRole("button", { name: "Change date" }).click();
  await at.getByLabel("Reason", { exact: true }).fill("The agency asked for two more weeks");
  await at.getByRole("button", { name: "Save" }).click();
  await at.getByText("Date changed.").waitFor();
  await owner.screenshot({ path: `${shotDir}/43-agency-terms.png`, fullPage: true });
  await a11y(owner, "agency deal on a candidate");
  ok("an agency candidate keeps the 400 EUR deal with a balance and a full-payment date that can be moved with a reason");

  // ------------------------------------------------------------------ 25. LOGOS
  // A real PNG made by the browser itself (a navy square with a gold bar), so no image library is needed here.
  const makePng = (page: import("playwright").Page, w: number, h: number) => page.evaluate(async ([w, h]) => {
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const g = c.getContext("2d")!; g.fillStyle = "#0b2545"; g.fillRect(0, 0, w, h); g.fillStyle = "#c9a227"; g.fillRect(0, h * 0.4, w, h * 0.2);
    return c.toDataURL("image/png").split(",")[1]!;
  }, [w, h] as const).then((b64) => ({ name: "logo.png", mimeType: "image/png", buffer: Buffer.from(b64, "base64") }));
  await owner.goto(`${BASE}/`);
  const cl = owner.getByTestId("logo-card").filter({ hasText: "Company logo" });
  await cl.getByText("No logo yet").waitFor();
  await cl.getByLabel("Upload logo").setInputFiles(await makePng(owner, 600, 200));
  await cl.getByText("Logo saved.").waitFor();
  await cl.getByTestId("logo-img").waitFor();
  await owner.getByTestId("company-logo").first().waitFor();
  await owner.screenshot({ path: `${shotDir}/44-company-logo.png`, fullPage: true });
  await a11y(owner, "dashboard with company logo");
  await alice.goto(`${BASE}/`);
  await alice.getByTestId("company-logo").first().waitFor();
  assert.equal(await alice.getByTestId("logo-card").count(), 0, "only the owner changes the company logo");
  ok("the owner uploads the company logo; everyone sees it in the menu, only the owner can change it");

  await alice.goto(`${BASE}/agencies`);
  await alice.getByTestId("agency").filter({ hasText: /^Kathmandu Manpower \(demo\)/ }).getByRole("link").click();
  const al = alice.getByTestId("logo-card");
  await al.getByText("No logo yet").waitFor();
  await al.getByLabel("Upload logo").setInputFiles({ name: "x.png", mimeType: "image/png", buffer: Buffer.from("definitely not a picture") });
  await al.getByText("This file is not a valid PNG or JPEG image.").waitFor();
  await al.getByLabel("Upload logo").setInputFiles(await makePng(alice, 256, 256));
  await al.getByText("Logo saved.").waitFor();
  await al.getByRole("button", { name: "Remove logo" }).click();
  await al.getByText("Logo removed.").waitFor();
  await al.getByText("No logo yet").waitFor();
  await alice.goto(`${BASE}/employers`);
  const er = alice.getByTestId("employer").filter({ hasText: "Sunrise Construction" });
  await er.getByRole("button", { name: "Logo" }).click();
  await er.getByLabel("Upload logo").setInputFiles(await makePng(alice, 300, 120));
  await er.getByText("Logo saved.").waitFor();
  await er.getByTestId("logo-img").first().waitFor();
  await alice.screenshot({ path: `${shotDir}/45-employer-logo.png`, fullPage: true });
  ok("staff add, check and remove logos on the agencies and employers they may edit; a non-image is refused");

  // ------------------------------------------------------------------ 26. SPENDING, SALARIES, REPORTS
  await alice.goto(`${BASE}/spending`);
  await alice.getByRole("button", { name: "Record spending" }).click();
  const xsp = alice.getByRole("form", { name: "Record spending" });
  await xsp.getByLabel("Amount").fill("45");
  await xsp.getByLabel("What was it for").fill("Printer paper and toner");
  assert.equal(await xsp.getByLabel("Category").locator("option", { hasText: "Staff salaries" }).count(), 0, "staff cannot pick a salary category");
  await xsp.getByRole("button", { name: "Save spending" }).click();
  await alice.getByText("Spending saved. It waits for confirmation.").waitFor();
  const xap = alice.getByTestId("expense").filter({ hasText: "Printer paper and toner" });
  await xap.getByText("Waiting", { exact: true }).waitFor();
  assert.equal(await xap.getByRole("button", { name: "Confirm" }).count(), 0, "the person who recorded it cannot confirm it");
  await alice.goto(`${BASE}/salaries`);
  await alice.getByRole("alert").waitFor();
  assert.equal(await alice.getByTestId("salary-sheet").count(), 0, "staff do not see the salary sheet");
  ok("staff record spending that waits for someone else's confirmation; salaries stay hidden from them");

  await owner.goto(`${BASE}/spending`);
  const xop = owner.getByTestId("expense").filter({ hasText: "Printer paper and toner" });
  await xop.getByRole("button", { name: "Confirm" }).click();
  await xop.getByText("Confirmed", { exact: true }).waitFor();
  await owner.getByRole("button", { name: "Record spending" }).click();
  const xos = owner.getByRole("form", { name: "Record spending" });
  await xos.getByLabel("Category").selectOption({ label: "Staff salaries" });
  await xos.getByLabel("Person").selectOption({ label: "Alice Staff" });
  await xos.getByLabel("Amount").fill("600");
  await xos.getByLabel("What was it for").fill("Salary");
  await xos.getByRole("button", { name: "Save spending" }).click();
  await owner.getByText("Spending saved. It waits for confirmation.").waitFor();
  await owner.getByTestId("expense").filter({ hasText: "Salary" }).filter({ hasText: "600" }).getByRole("button", { name: "Confirm" }).click();
  await owner.getByTestId("expense").filter({ hasText: "Salary" }).filter({ hasText: "600" }).getByText("Confirmed", { exact: true }).waitFor();
  await owner.getByTestId("spend-totals").getByText(/645/).waitFor();
  await owner.screenshot({ path: `${shotDir}/46-spending.png`, fullPage: true });
  await a11y(owner, "spending");
  await owner.goto(`${BASE}/salaries`);
  const salRow = owner.getByTestId("salary-row").filter({ hasText: "Alice" });
  await salRow.getByText("Paid in full").waitFor();
  await owner.screenshot({ path: `${shotDir}/47-salaries.png`, fullPage: true });
  await a11y(owner, "salaries");
  ok("the owner confirms spending, pays a salary as a salary spending line, and the sheet shows it paid in full");

  await owner.goto(`${BASE}/reports`);
  await owner.getByRole("tab", { name: "Month" }).click();
  const xcats = owner.getByTestId("report-categories");
  await xcats.getByText("Office costs").waitFor();
  await xcats.locator("li", { hasText: "Staff salaries" }).getByText(/600/).waitFor();
  await owner.getByTestId("report-activity").waitFor();
  await owner.screenshot({ path: `${shotDir}/48-report-month.png`, fullPage: true });
  await a11y(owner, "reports");
  await bob.goto(`${BASE}/reports`);
  await bob.getByRole("alert").waitFor();
  assert.equal(await bob.getByTestId("report").count(), 0, "bob has no report:view");
  ok("the monthly report shows confirmed spending per category and the work done; staff without report access are refused");

  // ------------------------------------------------------------------ 26b. COMMISSIONS, ADVANCES AND PAYROLL (Phase G)
  await owner.goto(`${BASE}/payroll`);
  await owner.getByRole("heading", { name: "Commissions and payroll" }).waitFor();
  const stRow = owner.getByTestId("payroll-row").filter({ hasText: "Alice" });
  await stRow.getByText("Paid in full").waitFor();
  await a11y(owner, "payroll statement");
  await owner.getByRole("tab", { name: "Rules" }).click();
  await owner.getByText("No rules yet").waitFor();
  const ruleForm = owner.getByRole("form", { name: "Add a commission rule" });
  await ruleForm.getByLabel("Rule name").fill("Ten percent of sale");
  await ruleForm.getByLabel("Percentage", { exact: true }).fill("10");
  await ruleForm.getByRole("button", { name: "Save rule" }).click();
  await owner.getByText("Rule saved.").waitFor();
  await owner.getByTestId("rule-row").filter({ hasText: "Ten percent of sale" }).getByText(/10% of The sale price/).waitFor();
  await owner.screenshot({ path: `${shotDir}/93-payroll-rules.png`, fullPage: true });
  await a11y(owner, "payroll rules");

  await owner.getByRole("tab", { name: "Commissions" }).click();
  await owner.getByText("No commissions yet").waitFor();
  const coForm = owner.getByRole("form", { name: "Add a commission to a request" });
  const coOption = coForm.getByLabel("Request", { exact: true }).locator("option", { hasText: "Work Inside Albania" }).first();
  const coPrice = Number(/(\d[\d,]*\.\d\d) EUR/.exec(await coOption.innerText())![1]!.replace(/,/g, ""));
  const coAmount = (coPrice * 0.1).toFixed(2);
  await coForm.getByLabel("Request", { exact: true }).selectOption((await coOption.getAttribute("value"))!);
  await coForm.getByLabel("Rule", { exact: true }).selectOption({ label: "Ten percent of sale" });
  await coForm.getByLabel("Earned by").selectOption({ label: "Alice Staff" });
  await coForm.getByRole("button", { name: "Add commission" }).click();
  await owner.getByText("Commission added. It is waiting for your approval.").waitFor();
  const coRow = owner.getByTestId("commission-row").filter({ hasText: "Alice" });
  await coRow.getByText("Waiting for approval").waitFor();
  assert.equal((await coRow.getByTestId("commission-amount").innerText()).trim(), `${coAmount} EUR`, "ten percent of the sale price, to the cent");
  // The same request cannot be counted twice for the same person.
  await coForm.getByLabel("Request", { exact: true }).selectOption((await coOption.getAttribute("value"))!);
  await coForm.getByLabel("Rule", { exact: true }).selectOption({ label: "Ten percent of sale" });
  await coForm.getByLabel("Earned by").selectOption({ label: "Alice Staff" });
  await coForm.getByRole("button", { name: "Add commission" }).click();
  await owner.getByRole("alert").getByText(/already has a commission/).waitFor();
  assert.equal(await owner.getByTestId("commission-row").count(), 1, "still one commission");
  await coRow.getByRole("button", { name: "Approve" }).click();
  await coRow.getByRole("button", { name: "Confirm" }).click();
  await coRow.getByText("Approved", { exact: true }).waitFor();
  await coRow.getByRole("button", { name: "Mark as paid" }).click();
  await coRow.getByText("Paid", { exact: true }).waitFor();
  assert.equal(await coRow.getByRole("button", { name: "Cancel commission" }).count(), 0, "a paid commission cannot be cancelled");
  await owner.screenshot({ path: `${shotDir}/94-payroll-commissions.png`, fullPage: true });
  await a11y(owner, "payroll commissions");

  await owner.getByRole("tab", { name: "Advances" }).click();
  await owner.getByText("No advances").waitFor();
  const adForm = owner.getByRole("form", { name: "Give an advance" });
  await adForm.getByLabel("Person").selectOption({ label: "Alice Staff" });
  await adForm.getByLabel("Amount").fill("100");
  await adForm.getByLabel("What is it for?").fill("Rent help");
  await adForm.getByRole("button", { name: "Record advance" }).click();
  await owner.getByText("Advance recorded.").waitFor();
  const adRow = owner.getByTestId("advance-row").filter({ hasText: "Alice" });
  await adRow.getByTestId("advance-balance").filter({ hasText: "100.00 EUR" }).waitFor();
  await adRow.getByRole("button", { name: "Record a repayment" }).click();
  await adRow.getByLabel("Amount").fill("140");
  await adRow.getByRole("button", { name: "Save repayment" }).click();
  await owner.getByRole("alert").getByText(/more than what is still owed/).waitFor();
  await adRow.getByLabel("Amount").fill("40");
  await adRow.getByRole("button", { name: "Save repayment" }).click();
  await owner.getByText("Repayment saved.").waitFor();
  await adRow.getByTestId("advance-balance").filter({ hasText: "60.00 EUR" }).waitFor();
  await owner.screenshot({ path: `${shotDir}/95-payroll-advances.png`, fullPage: true });
  await a11y(owner, "payroll advances");

  await owner.getByRole("tab", { name: "Monthly payroll" }).click();
  const st2 = owner.getByTestId("payroll-row").filter({ hasText: "Alice" });
  const net = (600 + Number(coAmount) - 40).toFixed(2);
  await st2.getByTestId("payroll-net").filter({ hasText: `${net} EUR` }).waitFor();
  assert.match(await st2.innerText(), new RegExp(`${coAmount} EUR`), "the approved commission is in the month");
  assert.match(await st2.innerText(), /40\.00 EUR/, "the advance deduction is in the month");
  assert.equal(await st2.getByText("Paid in full").count(), 0, "paying the salary alone no longer settles the month");
  await owner.screenshot({ path: `${shotDir}/96-payroll-statement.png`, fullPage: true });
  await a11y(owner, "payroll statement with commission and deduction");

  await owner.getByRole("tab", { name: "By person and department" }).click();
  await owner.getByTestId("people-row").filter({ hasText: "Alice" }).first().waitFor();
  await owner.getByTestId("department-row").first().waitFor();
  assert.match(await owner.getByTestId("report-note").innerText(), /not a profit/);
  await a11y(owner, "payroll people report");

  // Staff see only their own commissions and advances; nothing to add or approve.
  await alice.goto(`${BASE}/payroll`);
  await alice.getByRole("heading", { name: "My commissions and advances" }).waitFor();
  assert.deepEqual(await alice.getByRole("tab").allInnerTexts(), ["Commissions", "Advances"], "no payroll, rules or report tabs for staff");
  await alice.getByTestId("commission-row").getByTestId("commission-amount").filter({ hasText: `${coAmount} EUR` }).waitFor();
  assert.equal(await alice.getByRole("form", { name: "Add a commission to a request" }).count(), 0, "staff cannot add commissions");
  assert.equal(await alice.getByRole("button", { name: "Approve" }).count(), 0, "staff cannot approve");
  await alice.getByRole("tab", { name: "Advances" }).click();
  await alice.getByTestId("advance-balance").filter({ hasText: "60.00 EUR" }).waitFor();
  assert.equal(await alice.getByRole("button", { name: "Record a repayment" }).count(), 0, "staff cannot record repayments");
  await a11y(alice, "my commissions and advances");
  await bob.goto(`${BASE}/payroll`);
  await bob.getByText("No commissions yet").waitFor();
  assert.equal(await bob.getByTestId("commission-row").count(), 0, "bob sees nobody's commissions");
  ok("the owner sets a commission rule, adds a commission once per request, approves and pays it, lends and recovers an advance, and the monthly statement adds up; staff see only their own");

  // Arabic, right to left.
  await owner.goto(`${BASE}/payroll`);
  await owner.getByRole("button", { name: "العربية" }).first().click();
  await owner.getByRole("heading", { name: "العمولات والرواتب" }).waitFor();
  assert.equal(await owner.locator("html").getAttribute("dir"), "rtl");
  await owner.getByTestId("payroll-row").first().waitFor();
  await owner.screenshot({ path: `${shotDir}/97-payroll-ar.png`, fullPage: true });
  await a11y(owner, "payroll statement (AR, RTL)");
  await owner.getByRole("button", { name: "English" }).first().click();
  await owner.getByRole("heading", { name: "Commissions and payroll" }).waitFor();
  ok("the payroll screens read right to left in Arabic and pass the accessibility check");

  // ------------------------------------------------------------------ 27. PRINTING: agreement, receipt, invoice, company report
  await owner.goto(detailUrl);
  const pso = owner.getByTestId("service-orders").getByTestId("service-order").filter({ hasText: "Work Inside Albania" });
  await pso.getByTestId("print-receipt").first().click();
  await owner.waitForURL(/\/print\/service-order\/.+doc=receipt/);
  const rcpt = owner.getByTestId("print-sheet");
  await rcpt.getByTestId("receipt-amount").getByText("200.00 EUR").waitFor();
  await rcpt.getByText("Paid in full", { exact: true }).waitFor();
  await rcpt.getByTestId("print-logo").waitFor();
  await rcpt.getByText("Peliçeria, Rruga 5 Maji, City Garden Residence", { exact: true }).waitFor();
  assert.equal(await rcpt.getByTestId("not-confirmed").count(), 0, "a confirmed payment prints as a receipt");
  await owner.screenshot({ path: `${shotDir}/49-print-receipt.png`, fullPage: true });
  await a11y(owner, "printed receipt");
  await owner.goto(detailUrl);
  await pso.getByTestId("print-agreement").click();
  await owner.waitForURL(/doc=agreement/);
  await owner.getByTestId("agreement-price").getByText("500.00 EUR").waitFor();
  await owner.getByTestId("print-sheet").getByText("Paid in full", { exact: true }).waitFor();
  await owner.screenshot({ path: `${shotDir}/50-print-agreement.png`, fullPage: true });
  ok("the service agreement and payment receipts print with the company logo, office address and the locked price");

  await owner.goto(`${BASE}/finance`);
  const pdoc = owner.getByTestId("fin-doc").filter({ hasText: "Placement fee, demo candidate" });
  await pdoc.getByRole("button").first().click();
  await pdoc.getByTestId("print-doc").click();
  await owner.waitForURL(/\/print\/invoice\//);
  await owner.getByTestId("invoice-total").getByText(/1,500\.00 EUR/).waitFor();
  await owner.getByTestId("invoice-party").getByText("Kathmandu Manpower (demo)").waitFor();
  assert.equal(await owner.getByTestId("not-final").count(), 0, "a posted invoice is final");
  await owner.screenshot({ path: `${shotDir}/51-print-invoice.png`, fullPage: true });
  ok("a posted invoice prints with its lines and total");

  await owner.goto(`${BASE}/candidates`);
  await owner.getByTestId("select-mode").click();
  const picks = owner.getByTestId("pick-candidate");
  await picks.nth(0).check();
  await picks.nth(1).check();
  await owner.getByTestId("selection-bar").getByText("2 selected").waitFor();
  await owner.getByLabel("Company name on the report (optional)").fill("Sunrise Construction");
  await owner.getByRole("button", { name: "Company report" }).click();
  await owner.waitForURL(/\/print\/candidates\?ids=/);
  await owner.getByText("2 candidates proposed to Sunrise Construction").waitFor();
  assert.equal(await owner.getByTestId("report-row").count(), 2);
  assert.equal(await owner.getByTestId("report-table").getByText(/@|\+\d{6,}/).count(), 0, "the company report never shows e-mail or phone");
  await owner.screenshot({ path: `${shotDir}/52-print-company-report.png`, fullPage: true });
  await a11y(owner, "company report");
  ok("chosen candidates print as a company report with photos and no contact details");

  // ------------------------------------------------------------------ 28. MISSING DOCUMENTS: required list per service, status, reminders
  await owner.goto(`${BASE}/services`);
  const rdRow = owner.getByTestId("service-row").filter({ hasText: "Work Inside Albania" });
  await rdRow.getByTestId("required-docs-toggle").click();
  const rdEd = rdRow.getByTestId("required-docs-editor");
  await rdEd.getByText("Introduction video in English").waitFor();
  assert.equal(await rdEd.getByTestId("required-doc-item").count(), 7, "the Work Inside Albania defaults are seeded");
  await rdEd.getByLabel("Document", { exact: true }).fill("Police clearance");
  await rdEd.getByRole("button", { name: "Add to the list" }).click();
  await rdEd.getByTestId("required-doc-item").filter({ hasText: "Police clearance" }).waitFor();
  await rdEd.getByLabel("Document", { exact: true }).fill("police clearance ");
  await rdEd.getByRole("button", { name: "Add to the list" }).click();
  await rdEd.getByText("This document is already on the list.").waitFor();
  await owner.screenshot({ path: `${shotDir}/53-required-documents-list.png`, fullPage: true });
  await rdEd.getByTestId("required-doc-item").filter({ hasText: "Police clearance" }).getByRole("button", { name: "Remove" }).click();
  await rdEd.locator('[data-testid="required-doc-item"][data-active="false"]').filter({ hasText: "Police clearance" }).waitFor();
  ok("the owner keeps the required documents per service, starting from the Work Inside Albania list; duplicates are refused");

  await alice.goto(detailUrl);
  const rdo = alice.getByTestId("service-orders").getByTestId("service-order").filter({ hasText: "Work Inside Albania" }).getByTestId("order-documents");
  await rdo.getByTestId("missing-count").waitFor();
  const wv = rdo.getByTestId("required-doc").filter({ hasText: "Work video" });
  assert.equal(await wv.getAttribute("data-status"), "missing");
  assert.equal(await rdo.getByTestId("required-doc").filter({ hasText: "Police clearance" }).count(), 0, "a removed item is not asked for");
  await wv.getByTestId("hand-check").click();
  await rdo.locator('[data-testid="required-doc"][data-status="received"]').filter({ hasText: "Work video" }).waitFor();
  await rdo.getByTestId("remind").click();
  const waLinkEl = rdo.getByTestId("remind-whatsapp");
  const waHref = (await waLinkEl.getAttribute("href")) ?? "";
  assert.match(waHref, /^https:\/\/wa\.me\/355691234567\?text=/, "WhatsApp opens on the candidate's number");
  assert.ok(decodeURIComponent(waHref).includes("Introduction video in English"), "the message lists what is missing");
  assert.ok(!decodeURIComponent(waHref).includes("Work video"), "a received item is not asked for again");
  await alice.context().route("https://wa.me/**", (r) => r.abort());
  const [waPopup] = await Promise.all([alice.waitForEvent("popup"), waLinkEl.click()]);
  await waPopup.close();
  await rdo.getByTestId("reminder-log").getByText(/WhatsApp reminder by/).waitFor();
  await alice.screenshot({ path: `${shotDir}/54-order-documents.png`, fullPage: true });
  await a11y(alice, "order documents");
  ok("each request shows received and missing documents; videos are ticked by hand and a WhatsApp reminder opens with the list and is logged");

  // ------------------------------------------------------------------ CANDIDATE PORTAL: file number + access code, status, upload, staff accept
  const pCard = alice.getByTestId("cportal-card");
  await pCard.scrollIntoViewIfNeeded();
  await pCard.getByTestId("cportal-state").getByText("No access yet.").waitFor();
  await pCard.getByTestId("cportal-create").click();
  const pFileNo = ((await pCard.getByTestId("cportal-fileno").textContent()) ?? "").trim();
  const pCode = ((await pCard.getByTestId("cportal-code").textContent()) ?? "").trim();
  assert.match(pCode, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/, "the access code is readable and shown once");
  await pCard.getByTestId("cportal-state").getByText(/Access active until/).waitFor();
  await pCard.screenshot({ path: `${shotDir}/80-portal-staff-card.png` });

  const pCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const pg = await pCtx.newPage();
  await pg.goto(`${BASE}/portal`);
  await pg.getByTestId("cportal-signin").waitFor();
  await a11y(pg, "candidate portal sign-in (EN)");
  await pg.getByRole("button", { name: "العربية" }).click();
  await pg.getByRole("heading", { name: "بوابتك لدى Globe Bridge" }).waitFor();
  assert.equal(await pg.locator("html").getAttribute("dir"), "rtl", "the portal switches to right-to-left in Arabic");
  await a11y(pg, "candidate portal sign-in (AR, RTL)");
  await pg.getByRole("button", { name: "English" }).click();
  await pg.getByTestId("cportal-signin").waitFor();
  await pg.getByLabel("File number", { exact: true }).fill(pFileNo);
  await pg.getByLabel("Access code", { exact: true }).fill("AAAAA-AAAAA");
  await pg.getByRole("button", { name: "Sign in" }).click();
  await pg.getByRole("alert").getByText(/file number or the access code is not right/).waitFor();
  await pg.getByLabel("Access code", { exact: true }).fill(pCode.toLowerCase().replace("-", " "));
  await pg.getByRole("button", { name: "Sign in" }).click();
  await pg.getByTestId("cportal-page").waitFor();
  await pg.getByTestId("track-procedure").waitFor();
  assert.ok(await pg.getByText(pFileNo).first().isVisible(), "the candidate sees their own file number");
  await pg.getByLabel("Which document?").selectOption("cv");
  await pg.getByLabel("File", { exact: true }).setInputFiles({
    name: "my-cv.pdf", mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n"),
  });
  await pg.getByRole("button", { name: "Send", exact: true }).click();
  await pg.getByText("Received. The office will check it.").waitFor();
  await pg.getByTestId("cportal-mine").getByText("Waiting for the office").waitFor();
  const pOverflow = await pg.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(pOverflow <= 1, `no horizontal scroll on the portal (mobile), overflow ${pOverflow}px`);
  await pg.screenshot({ path: `${shotDir}/81-portal-candidate-mobile.png`, fullPage: true });
  await a11y(pg, "candidate portal (signed in)");
  ok("the candidate signs in with the file number and code (wrong code refused), sees the file and sends a document that waits for the office");

  await alice.reload();
  const pCard2 = alice.getByTestId("cportal-card");
  const pUp = pCard2.getByTestId("cportal-upload").filter({ hasText: "my-cv.pdf" });
  await pUp.getByText("Waiting for you").waitFor();
  assert.equal(await alice.getByTestId("documents-panel").getByText("my-cv.pdf").count(), 0, "a portal file is not in the candidate's documents until staff accept it");
  await pUp.getByRole("button", { name: /^Add to the file/ }).click();
  await pCard2.getByText("Added to the file as a new version.").waitFor();
  await pUp.getByText("Accepted").waitFor();
  await pCard2.screenshot({ path: `${shotDir}/82-portal-staff-accepted.png` });
  await pg.reload();
  await pg.getByTestId("cportal-mine").getByText("Accepted").waitFor();
  await pCtx.close();
  ok("staff see what the candidate sent, add it to the file as a new version, and the candidate sees it was accepted");

  await alice.goto(`${BASE}/missing-documents`);
  const mrow = alice.getByTestId("missing-row").filter({ has: alice.getByTestId("missing-items").getByText(/Introduction video in English/) }).first();
  await mrow.getByText(/Last reminder/).waitFor();
  await alice.getByLabel("Only those not reminded in the last 3 days").check();
  assert.equal(await alice.getByTestId("missing-row").filter({ hasText: /Last reminder/ }).count(), 0, "recently reminded requests are hidden by the filter");
  await alice.getByLabel("Only those not reminded in the last 3 days").uncheck();
  await alice.screenshot({ path: `${shotDir}/55-missing-documents.png`, fullPage: true });
  await a11y(alice, "missing documents");
  ok("the missing documents page lists every open request with what it misses and when it was last reminded");

  // ------------------------------------------------------------------ 29. BULK SHARE TO AN EMPLOYER: secret link, contacts hidden, revoke
  await alice.goto(`${BASE}/candidates`);
  await alice.getByTestId("select-mode").click();
  const shPicks = alice.getByTestId("pick-candidate");
  await shPicks.nth(0).check();
  await shPicks.nth(1).check();
  await alice.getByTestId("share-open").click();
  const shForm = alice.getByTestId("share-form");
  await shForm.getByLabel("Employer", { exact: true }).selectOption({ label: "Harbor Metalworks" });
  assert.equal(await shForm.getByLabel("Hide e-mail and phone").isChecked(), true, "contacts are hidden by default");
  await shForm.getByLabel("Message (optional)").fill("Welders for March");
  await shForm.getByRole("button", { name: "Create link for 2" }).click();
  await recordMissingConsents(alice, "Harbor Metalworks", 2);   // refused first: nobody is in a link without their consent
  await alice.goto(`${BASE}/candidates`);
  await alice.getByTestId("select-mode").click();
  await alice.getByTestId("pick-candidate").nth(0).check();
  await alice.getByTestId("pick-candidate").nth(1).check();
  await alice.getByTestId("share-open").click();
  const shForm2 = alice.getByTestId("share-form");
  await shForm2.getByLabel("Employer", { exact: true }).selectOption({ label: "Harbor Metalworks" });
  await shForm2.getByLabel("Message (optional)").fill("Welders for March");
  await shForm2.getByRole("button", { name: "Create link for 2" }).click();
  const shLink = await alice.getByTestId("share-link").inputValue();
  assert.match(shLink, /\/s\/[A-Za-z0-9_-]{32}$/, "a secret link is shown once");
  await alice.screenshot({ path: `${shotDir}/56-share-link.png`, fullPage: true });
  await a11y(alice, "share with employer");
  ok("staff pick candidates and create a secret link for one employer, with e-mail and phone hidden by default");

  const shCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const emp = await shCtx.newPage();
  await emp.goto(shLink);
  await emp.getByTestId("share-page").getByText("2 candidates proposed to Harbor Metalworks").waitFor();
  await emp.getByText("Welders for March").waitFor();
  assert.equal(await emp.getByTestId("shared-candidate").count(), 2);
  assert.equal(await emp.getByTestId("shared-contacts").count(), 0, "no contact list when hidden");
  assert.equal(await emp.getByTestId("shared-candidate").getByText(/@|00355/).count(), 0, "the employer never sees the candidates' e-mail or phone");
  await emp.screenshot({ path: `${shotDir}/57-employer-shared-page.png`, fullPage: true });
  await a11y(emp, "employer shared page");
  ok("the employer opens the link without an account and sees profiles with photos, without e-mail or phone");

  // D-45: the candidate withdraws consent; the person leaves the live link at once. Recording it again brings them back.
  const wFile = (await emp.getByTestId("shared-candidate").first().textContent())?.match(/GB-\d{4}-\d{6}/)?.[0];
  assert.ok(wFile, "the shared page shows the file number");
  await alice.goto(`${BASE}/candidates`);
  await alice.getByTestId("candidate-card").filter({ hasText: wFile }).first().click();
  const wPanel = alice.getByTestId("consent-panel");
  await wPanel.getByTestId("consent-row").filter({ hasText: "Harbor Metalworks" }).getByTestId("consent-withdraw").click();
  await wPanel.getByTestId("consent-reason").fill("The candidate asked not to be shown");
  await wPanel.getByTestId("consent-withdraw-confirm").click();
  await wPanel.getByTestId("consent-ok").waitFor();
  await wPanel.getByTestId("consent-row").filter({ hasText: "Harbor Metalworks" }).and(alice.locator('[data-state="withdrawn"]')).waitFor();
  await alice.screenshot({ path: `${shotDir}/57b-consent-withdrawn.png`, fullPage: true });
  await a11y(alice, "consent panel");
  await emp.reload();
  await emp.getByTestId("share-page").getByText(/1 candidate/).waitFor();
  assert.equal(await emp.getByTestId("shared-candidate").count(), 1, "the withdrawn candidate is gone from the live link");
  await wPanel.getByTestId("consent-employer").selectOption({ label: "Harbor Metalworks" });
  await wPanel.getByTestId("consent-record").click();
  await wPanel.getByTestId("consent-ok").waitFor();
  await emp.reload();
  await emp.getByTestId("share-page").getByText("2 candidates proposed to Harbor Metalworks").waitFor();
  ok("withdrawing a candidate's consent removes them from the employer's live link at once; recording it again brings them back");

  await alice.goto(`${BASE}/shares`);
  const shRow = alice.getByTestId("share-row").filter({ hasText: "Harbor Metalworks" }).first();
  await shRow.getByTestId("share-meta").getByText(/Opened 3 times/).waitFor();
  await alice.screenshot({ path: `${shotDir}/58-shares.png`, fullPage: true });
  await shRow.getByTestId("share-revoke").click();
  await alice.locator('[data-testid="share-row"][data-state="revoked"]').first().waitFor();
  await emp.reload();
  await emp.getByTestId("share-gone").waitFor();
  assert.equal(await emp.getByTestId("shared-candidate").count(), 0);
  await shCtx.close();
  ok("staff see when the link was opened and can revoke it; a revoked link shows nothing");

  // ------------------------------------------------------------------ 30. TEAM AND ACCESS: accounts, one-time setup link, department access, agency portal
  const TEAM_PW = "Erion-Setup-Pass-2026";
  async function signInWith(page: import("playwright").Page, email: string, pw: string) {
    await page.goto(`${BASE}/login`);
    await page.getByLabel(/^Email$/).fill(email);
    await page.getByLabel(/^Password$/).fill(pw);
    await page.getByRole("button", { name: "Sign in" }).click();
  }
  await owner.goto(`${BASE}/team`);
  const tmForm = owner.getByTestId("account-form");
  await tmForm.getByLabel("Full name").fill("Erion Hoxha");
  await tmForm.getByLabel("E-mail").fill("erion@demo.test");
  await tmForm.getByTestId("account-create").click();
  const tmLink = await owner.getByTestId("setup-link").first().inputValue();
  assert.match(tmLink, /\/setup\/[A-Za-z0-9_-]{32}$/, "a one-time setup link is shown");
  const erionRow = owner.locator('[data-testid="team-account"][data-email="erion@demo.test"]');
  await erionRow.getByTestId("awaiting-setup").waitFor();
  await owner.screenshot({ path: `${shotDir}/59-team-new-account.png`, fullPage: true });
  await a11y(owner, "team and access");
  ok("the owner opens a staff account and gets a one-time link; no password is set by the office");

  const tmCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const erion = await tmCtx.newPage();
  await erion.goto(tmLink);
  await erion.getByLabel("New password").fill("short");
  await erion.getByLabel("Repeat password").fill("short");
  await erion.getByRole("button", { name: "Save password" }).click();
  await erion.getByText("Use at least 12 characters.").waitFor();
  await erion.getByLabel("New password").fill(TEAM_PW);
  await erion.getByLabel("Repeat password").fill(TEAM_PW);
  await a11y(erion, "set your password");
  await erion.getByRole("button", { name: "Save password" }).click();
  await erion.getByTestId("setup-done").waitFor();
  await erion.goto(tmLink);
  await erion.getByLabel("New password").fill(TEAM_PW);
  await erion.getByLabel("Repeat password").fill(TEAM_PW);
  await erion.getByRole("button", { name: "Save password" }).click();
  await erion.getByText("This link is not valid any more. Ask the office for a new one.").waitFor();
  ok("the person chooses their own password from the link; the link works only once");

  await signInWith(erion, "erion@demo.test", TEAM_PW);
  await erion.waitForURL(`${BASE}/`);
  assert.equal(await erion.locator("aside").first().getByRole("link", { name: "Candidates" }).count(), 0, "no access before the owner gives it");
  await owner.reload();
  const erionRow2 = owner.locator('[data-testid="team-account"][data-email="erion@demo.test"]');
  await erionRow2.getByTestId("grant-toggle").click();
  const gForm = erionRow2.getByTestId("grant-form");
  await gForm.getByTestId("grant-permission").selectOption({ label: "See candidates" });
  await gForm.getByTestId("grant-scope").selectOption({ label: "One department" });
  await gForm.getByTestId("grant-ref").selectOption({ label: "Tirana desk" });
  await gForm.getByTestId("grant-add").click();
  await erionRow2.getByTestId("grant-chip").filter({ hasText: "See candidates · Tirana desk" }).waitFor();
  await owner.screenshot({ path: `${shotDir}/60-team-access.png`, fullPage: true });
  await tmCtx.clearCookies();
  await signInWith(erion, "erion@demo.test", TEAM_PW);
  await erion.waitForURL(`${BASE}/`);
  await erion.locator("aside").first().getByRole("link", { name: "Candidates" }).waitFor();
  ok("the owner gives access per department; the person sees the new menu at the next sign-in");

  await owner.goto(`${BASE}/team`);
  const tmForm2 = owner.getByTestId("account-form");
  await tmForm2.getByLabel("Full name").fill("Ram Thapa");
  await tmForm2.getByLabel("E-mail").fill("ram.portal@demo.test");
  await tmForm2.getByTestId("account-agency").selectOption({ label: "Agency: Kathmandu Manpower (demo)" });
  await tmForm2.getByTestId("account-create").click();
  const agLink = await owner.getByTestId("setup-link").first().inputValue();
  const agCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const agPage = await agCtx.newPage();
  await agPage.goto(agLink);
  await agPage.getByLabel("New password").fill(TEAM_PW);
  await agPage.getByLabel("Repeat password").fill(TEAM_PW);
  await agPage.getByRole("button", { name: "Save password" }).click();
  await agPage.getByTestId("setup-done").waitFor();
  await signInWith(agPage, "ram.portal@demo.test", TEAM_PW);
  await agPage.waitForURL(`${BASE}/`);
  await agPage.getByTestId("agency-banner").getByText(/Kathmandu Manpower/).waitFor();
  await agPage.goto(`${BASE}/candidates`);
  await agPage.getByTestId("agency-banner").waitFor();
  await agPage.screenshot({ path: `${shotDir}/61-agency-portal.png`, fullPage: true });
  await a11y(agPage, "agency portal");
  assert.equal(await agPage.locator("aside").first().getByRole("link", { name: "Team and access" }).count(), 0, "only the owner manages the team");
  await tmCtx.close();
  await agCtx.close();
  ok("an agency account signs in to its own portal and sees only its agency's work");

  // ------------------------------------------------------------------ 31. EMPLOYER PORTAL: select from the link, office approves, employer sends the contract
  await alice.goto(`${BASE}/candidates`);
  await alice.getByTestId("select-mode").click();
  await alice.getByTestId("pick-candidate").nth(2).check();
  await alice.getByTestId("share-open").click();
  const epForm = alice.getByTestId("share-form");
  await epForm.getByLabel("Employer", { exact: true }).selectOption({ label: "Sunrise Construction" });
  await epForm.getByRole("button", { name: "Create link for 1" }).click();
  await recordMissingConsents(alice, "Sunrise Construction", 1);
  await alice.goto(`${BASE}/candidates`);
  await alice.getByTestId("select-mode").click();
  await alice.getByTestId("pick-candidate").nth(2).check();
  await alice.getByTestId("share-open").click();
  const epForm2 = alice.getByTestId("share-form");
  await epForm2.getByLabel("Employer", { exact: true }).selectOption({ label: "Sunrise Construction" });
  await epForm2.getByRole("button", { name: "Create link for 1" }).click();
  const epLink = await alice.getByTestId("share-link").inputValue();

  const epCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const epPage = await epCtx.newPage();
  await epPage.goto(epLink);
  const epCard = epPage.getByTestId("shared-candidate").first();
  const epName = (await epCard.locator("p.font-semibold").first().innerText()).trim();
  await epCard.getByTestId("portal-select").click();
  await epCard.getByLabel("Message to the office (optional)").fill("Can start in March");
  await epCard.getByTestId("portal-select-confirm").click();
  await epCard.locator('[data-testid="portal-request"][data-state="pending"]').getByText("Selection received").waitFor();
  await epPage.screenshot({ path: `${shotDir}/62-employer-portal-selected.png`, fullPage: true });
  await a11y(epPage, "employer portal");
  ok("the employer selects a candidate from the shared link; it arrives as a request waiting for the office");

  await owner.goto(`${BASE}/candidates`);
  await owner.getByPlaceholder("Search name or file number").fill(epName.split(" ")[0]!);
  await owner.getByRole("button", { name: "Search", exact: true }).click();
  await owner.getByRole("link", { name: new RegExp(epName.split(" ")[0]!, "i") }).first().click();
  const epRq = owner.getByTestId("employer-requests").getByTestId("employer-request").filter({ hasText: "Employer portal" }).filter({ hasText: "Sunrise Construction" });
  await epRq.getByText("Can start in March").waitFor();
  await epRq.getByRole("button", { name: "Approve and reserve" }).click();
  await epRq.getByRole("button", { name: "Confirm" }).click();
  await epRq.getByText("Approved", { exact: true }).waitFor();
  ok("the office sees the selection marked as coming from the employer portal and approves it as usual");

  await epPage.reload();
  const epCard2 = epPage.getByTestId("shared-candidate").first();
  await epCard2.locator('[data-testid="portal-request"][data-state="approved"]').waitFor();
  await epCard2.getByTestId("portal-upload").getByLabel("File").setInputFiles({
    name: "contract.pdf", mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n"),
  });
  await epCard2.getByTestId("portal-upload-send").click();
  await epCard2.getByText("Document received. The office will check it.").waitFor();
  await epCard2.getByTestId("portal-documents").getByText("Contract v1").waitFor();
  await epPage.screenshot({ path: `${shotDir}/63-employer-portal-upload.png`, fullPage: true });
  await a11y(epPage, "employer portal upload");
  await epCtx.close();
  await owner.reload();
  await owner.getByText(/Sent by the employer through the portal/).first().waitFor();
  ok("after approval the employer sends the contract from the same page; the office sees it came through the portal");

  // ------------------------------------------------------------------ 32. CANDIDATE TRACKING PAGE: private link, no login, stop it
  const tkCard = owner.getByTestId("tracking-card");
  await tkCard.scrollIntoViewIfNeeded();
  await tkCard.getByTestId("tracking-state").getByText("No link yet.").waitFor();
  await tkCard.getByTestId("tracking-create").click();
  const tkLink = await tkCard.getByTestId("tracking-link").inputValue();
  if (!/\/t\/[A-Za-z0-9_-]{20,}$/.test(tkLink)) throw new Error(`unexpected tracking link ${tkLink}`);
  await tkCard.getByTestId("tracking-state").getByText(/Link active until/).waitFor();
  await tkCard.screenshot({ path: `${shotDir}/64-tracking-card.png` });
  ok("staff make a private tracking link for the candidate, shown once with copy, WhatsApp and e-mail");

  const tkCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const tkPage = await tkCtx.newPage();
  await tkPage.goto(tkLink);
  await tkPage.getByTestId("track-page").getByText(`Hello ${epName.split(" ")[0]}`, { exact: false }).waitFor();
  await tkPage.getByTestId("track-procedure").waitFor();
  await tkPage.screenshot({ path: `${shotDir}/65-tracking-page-mobile.png`, fullPage: true });
  await a11y(tkPage, "candidate tracking page");
  ok("the candidate opens the link on a phone without logging in and sees the procedure");

  await owner.reload();
  const tkCard2 = owner.getByTestId("tracking-card");
  await tkCard2.getByTestId("tracking-state").getByText(/opened 1 times/).waitFor();
  await tkCard2.getByRole("button", { name: "Stop the link" }).click();
  await tkCard2.getByRole("button", { name: "Stop the link" }).last().click();
  await tkCard2.getByTestId("tracking-state").getByText("No link yet.").waitFor();
  await tkPage.reload();
  await tkPage.getByTestId("track-gone").waitFor();
  await tkCtx.close();
  ok("staff see the link was opened and can stop it; the old link then shows only the office contact");

  // ------------------------------------------------------------------ public application form → staff inbox
  const apEmail = `apply-e2e-${Date.now()}@example.test`;
  const apCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const ap = await apCtx.newPage();
  await ap.goto(`${WEB}/en/apply`);
  await ap.getByRole("button", { name: "Start my application" }).waitFor();
  await a11y(ap, "application form, choose step (EN)");
  await ap.locator("#route").selectOption("albania_abroad");
  await ap.getByRole("button", { name: "Start my application" }).click();
  await ap.locator("legend", { hasText: "About you" }).waitFor();
  await ap.getByLabel("Given names (as in your passport)").fill("Samir");
  await ap.getByLabel("Family name (as in your passport)").fill("Applicant");
  await ap.getByLabel("Date of birth").fill("1990-05-12");
  await ap.locator("#f-nationality").selectOption("TN");
  await ap.locator("#f-residenceCountry").selectOption("TN");
  await ap.getByLabel("Phone / WhatsApp (with country code)").fill("+216 20 123 456");
  await ap.locator("#f-email").fill(apEmail);
  await ap.screenshot({ path: `${shotDir}/70-application-about-you.png`, fullPage: true });
  await a11y(ap, "application form, about you (EN)");
  await ap.getByRole("button", { name: "Save and continue", exact: true }).click();
  await ap.locator("legend", { hasText: "Work and family" }).waitFor();
  await ap.locator("#f-profession").fill("Welder");
  await ap.getByLabel("Father's given names").fill("Ahmed");
  await ap.getByLabel("Mother's given names").fill("Leila");
  await ap.getByRole("button", { name: "Save and continue", exact: true }).click();
  await ap.locator("legend", { hasText: "Documents" }).waitFor();
  ok("the public form takes the route, the personal details and the family names, saving each step");

  const docBlock = (label: string) => ap.locator("div.rounded-md", { has: ap.getByText(label, { exact: false }) }).filter({ has: ap.locator('input[type="file"]') }).last();
  const passportBlock = docBlock("Passport (scanned PDF)");
  await passportBlock.locator('input[type="file"]').setInputFiles({ ...(await makePng(owner, 300, 400)), name: "passport-photo.png" });
  await ap.getByRole("alert").filter({ hasText: "A passport must be uploaded as a scanned PDF" }).waitFor();
  ok("a phone photo of a passport is refused with a clear message: the passport must be a scanned PDF");
  await passportBlock.locator('input[type="file"]').setInputFiles({ name: "passport.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1") });
  await passportBlock.getByText("Uploaded:").waitFor();
  await docBlock("CV").locator('input[type="file"]').first().setInputFiles({ name: "cv.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1") });
  await docBlock("Passport photo").locator('input[type="file"]').setInputFiles({ ...(await makePng(owner, 300, 400)), name: "photo.png" });
  await ap.getByText("Uploaded:").nth(2).waitFor();
  await ap.screenshot({ path: `${shotDir}/71-application-documents.png`, fullPage: true });
  await a11y(ap, "application form, documents (EN)");
  await ap.getByRole("button", { name: "Save and continue", exact: true }).click();
  await ap.getByRole("heading", { name: "Check before sending" }).waitFor();
  await ap.getByText("Everything required is filled in.").waitFor();
  await ap.getByRole("button", { name: "Send my application" }).click();
  await ap.getByRole("alert").filter({ hasText: "Please tick the box to agree before sending." }).waitFor();
  await ap.getByRole("checkbox").check();
  await ap.getByRole("button", { name: "Send my application" }).click();
  await ap.getByText("Application received").waitFor();
  const apRef = /APP-[0-9A-F]{8}/.exec(await ap.getByText(/Your reference is/).innerText())?.[0];
  assert.ok(apRef, "the done screen shows the reference");
  await ap.screenshot({ path: `${shotDir}/72-application-received.png`, fullPage: true });
  await a11y(ap, "application form, received (EN)");
  ok("the application cannot be sent without consent, and once sent shows a reference");
  await apCtx.close();

  const apm = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
  const apmPage = await apm.newPage();
  await apmPage.goto(`${WEB}/ar/apply`);
  await apmPage.locator("#route").waitFor();
  assert.equal(await apmPage.locator("html").getAttribute("dir"), "rtl");
  const apOverflow = await apmPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(apOverflow <= 1, `no horizontal scroll on /ar/apply (mobile), overflow ${apOverflow}px`);
  await a11y(apmPage, "application form, choose step (AR, phone)");
  await apm.close();
  ok("the application form works right-to-left on a phone without sideways scrolling");

  await owner.goto(`${BASE}/inquiries`);
  const apCard = owner.getByRole("listitem").filter({ hasText: apEmail });
  await apCard.getByText("Website application", { exact: true }).waitFor();
  await apCard.getByText("Application details").click();
  const apPanel = apCard.getByTestId("application-panel");
  await apPanel.getByText(apRef!).waitFor();
  await apPanel.getByText("Passport (scanned PDF)").waitFor();
  await apPanel.getByText("Welder").waitFor();
  const [apDl] = await Promise.all([owner.waitForEvent("download"), apPanel.getByRole("button", { name: /^Download: Passport/ }).click()]);
  assert.equal(apDl.suggestedFilename(), "passport.pdf");
  await owner.screenshot({ path: `${shotDir}/73-crm-application-panel.png`, fullPage: true });
  await a11y(owner, "CRM inquiries with an application panel");
  ok("staff see the application's answers and files in the inbox and can download the passport PDF");

  // approving the application makes the candidate from it (C2): details, files, photo; the I-Form is ready straight away
  await apCard.getByRole("button", { name: "Approve and create candidate" }).click();
  await apCard.getByText("Candidate created from the website application.", { exact: false }).waitFor();
  await apCard.getByText("The photo was added as the candidate's photo.").waitFor();
  await a11y(owner, "CRM inquiries after approving an application");
  await apCard.getByRole("link", { name: "Open candidate" }).click();
  await owner.waitForURL(/\/candidates\/[0-9a-f-]{36}$/);
  await owner.getByLabel("Profession").waitFor();
  assert.equal(await owner.getByLabel("Profession").inputValue(), "Welder");
  assert.equal(await owner.getByLabel(/Father's given/).inputValue(), "Ahmed");
  assert.equal(await owner.getByLabel(/Mother's given/).inputValue(), "Leila");
  assert.equal(await owner.getByLabel("Date of birth").inputValue(), "12/05/1990", "the date typed on the website arrives as 12 May 1990, shown day/month/year");
  await owner.getByRole("img", { name: /Photo of Samir/ }).first().waitFor();
  const apDocs = owner.getByTestId("documents-panel");
  await apDocs.locator("li", { hasText: "Passport (scan)" }).first().waitFor();
  await apDocs.locator("li", { hasText: "CV" }).first().waitFor();
  await owner.getByTestId("iform-panel").getByRole("button", { name: "Download I-Form (Word)" }).waitFor();
  assert.equal(await owner.getByTestId("iform-panel").getByText("Photo", { exact: true }).count(), 0, "nothing is missing for the I-Form");
  await owner.screenshot({ path: `${shotDir}/74-candidate-from-application.png`, fullPage: true });
  await a11y(owner, "candidate created from a website application");
  ok("approving a website application creates the candidate with its details, files and photo; the I-Form is ready");

  // ------------------------------------------------------------------ dashboard: greeting, world clocks, operating counters
  await owner.goto(`${BASE}/`);
  await owner.getByTestId("greeting").waitFor();
  assert.match(await owner.getByTestId("greeting").innerText(), /^(Good morning|Good afternoon|Good evening), Demo$/);
  await owner.getByTestId("brand-line").getByText("Globe Bridge Solutions SHPK").waitFor();
  const wc = owner.getByTestId("world-clocks");
  for (const z of ["Europe/Tirane", "Africa/Tunis", "America/Toronto", "America/New_York"]) await wc.locator(`[data-zone="${z}"]`).waitFor();
  const tiraneNow = () => owner.evaluate(() => new Intl.DateTimeFormat("en", { timeZone: "Europe/Tirane", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date()));
  const before = await tiraneNow();
  const shownTime = await wc.locator('[data-zone="Europe/Tirane"] .tabular-nums').innerText();
  const after = await tiraneNow();
  assert.ok(shownTime === before || shownTime === after, `Tirana clock shows ${shownTime}, the browser says ${before}`);
  await a11y(owner, "dashboard with clocks and counters");

  await wc.getByRole("button", { name: "Edit clocks" }).click();
  await wc.getByLabel("Time zone").fill("Mars/Olympus");
  await wc.getByLabel("City name").fill("Mars");
  await wc.getByRole("button", { name: "Add city" }).click();
  await wc.getByRole("alert").filter({ hasText: "Choose a time zone from the list." }).waitFor();
  await wc.getByLabel("Time zone").fill("Europe/Bucharest");
  await wc.getByLabel("City name").fill("Bucharest");
  await wc.getByRole("button", { name: "Add city" }).click();
  await wc.getByRole("button", { name: "Save clocks" }).click();
  await wc.getByText("Clocks saved.").waitFor();
  await wc.locator('[data-zone="Europe/Bucharest"]').waitFor();
  await owner.reload();
  await owner.getByTestId("world-clocks").locator('[data-zone="Europe/Bucharest"]').waitFor();
  ok("the owner sees the greeting and the world clocks, matching the browser's own time for each zone, and can add a city (a made-up zone is refused); the choice survives a reload");

  await alice.goto(`${BASE}/`);
  await alice.getByTestId("world-clocks").locator('[data-zone="Europe/Bucharest"]').waitFor();
  assert.equal(await alice.getByRole("button", { name: "Edit clocks" }).count(), 0, "staff see the clocks but cannot change them");
  ok("staff see the owner's clocks and have no edit button");

  await owner.goto(`${BASE}/`);
  const counterValue = async (key: string) => Number((await owner.locator(`[data-testid="ops-counter"][data-key="${key}"] .tabular-nums`).innerText()).trim());
  await owner.getByTestId("ops-updated").waitFor();
  for (const [key, path_, listText] of [["newCandidates", /\/candidates\?createdWithinDays=7$/, "Added in the last 7 days"], ["sentToEmployers", /\/candidates\?applicationStatus=any$/, null]] as const) {
    await owner.goto(`${BASE}/`);
    await owner.getByTestId("ops-updated").waitFor();
    const n = await counterValue(key);
    assert.ok(n > 0, `${key} is not zero in the seeded data`);
    await owner.locator(`[data-testid="ops-counter"][data-key="${key}"] a`).click();
    await owner.waitForURL(path_);
    await owner.getByText(`Showing ${n > 25 ? 25 : n} of ${n}`).waitFor();
    if (listText) await owner.getByText(listText).waitFor();
  }
  await owner.goto(`${BASE}/`);
  await owner.getByTestId("ops-updated").waitFor();
  const pending = await counterValue("interviewsPending");
  await owner.locator('[data-testid="ops-counter"][data-key="interviewsPending"] a').click();
  await owner.waitForURL(/\/interviews$/);
  if (pending > 0) await owner.getByTestId("interviews-total").getByText(String(pending), { exact: true }).waitFor();
  else await owner.getByText("No pending interviews.").waitFor();
  await a11y(owner, "pending interviews list");
  ok("each dashboard number opens the list it was counted from, and the list's total is the same number");

  const arDCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const arD = await arDCtx.newPage();
  await signIn(arD, seed.users.alice.email);
  await arD.waitForURL(`${BASE}/`);
  await arD.getByRole("button", { name: "العربية" }).click();
  await arD.waitForFunction(() => document.documentElement.dir === "rtl");
  await arD.getByTestId("greeting").waitFor();
  assert.match(await arD.getByTestId("greeting").innerText(), /^(صباح الخير|مساء الخير|ليلة سعيدة)، /);
  await arD.getByTestId("world-clocks").getByRole("heading", { name: "ساعات العالم" }).waitFor();
  assert.equal(await arD.locator("html").getAttribute("dir"), "rtl");
  await arD.screenshot({ path: `${shotDir}/75-dashboard-ar.png`, fullPage: true });
  await a11y(arD, "dashboard (AR)");
  ok("the dashboard greets in Arabic, right to left, with the clocks and numbers");

  // ------------------------------------------------------------------ alerts, the assistant and the money block
  await owner.goto(`${BASE}/`);
  await owner.getByTestId("finance-block").waitFor();
  const owed = owner.getByTestId("fin-owedToUs");
  await owed.click();
  await owner.waitForURL(/\/finance\?tab=documents&side=receivable&status=unpaid$/);
  await owner.waitForFunction(() => document.querySelector<HTMLSelectElement>('select[id$="-side"]')?.value === "receivable");
  await owner.waitForFunction(() => [...document.querySelectorAll<HTMLSelectElement>("select")].some((x) => x.value === "unpaid"));
  await owner.goto(`${BASE}/`);
  await owner.getByTestId("fin-collectedToday").click();
  await owner.waitForURL(/\/finance\?tab=payments&side=receivable&direction=received&period=today$/);
  await owner.getByRole("button", { name: "Payments" }).waitFor();
  assert.equal(await owner.getByRole("button", { name: "Payments" }).getAttribute("aria-pressed"), "true");
  await owner.goto(`${BASE}/`);
  await owner.getByTestId("finance-block").waitFor();
  await a11y(owner, "dashboard with the money block");
  const bobMoneyCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const bobMoney = await bobMoneyCtx.newPage();
  await signIn(bobMoney, seed.users.bob.email);                            // Bob has no accounting access in this set-up
  await bobMoney.waitForURL(`${BASE}/`);
  await bobMoney.getByTestId("greeting").waitFor();
  await bobMoney.getByTestId("ops-counter").first().waitFor();
  assert.equal(await bobMoney.getByTestId("finance-block").count(), 0);   // no accounting permission: not even an empty block
  await bobMoneyCtx.close();
  ok("the money block shows one line per currency and each card opens the list it counts; a person without accounting access sees no block");

  await owner.getByRole("link", { name: "Alerts" }).first().click();
  await owner.waitForURL(`${BASE}/alerts`);
  await owner.getByRole("heading", { name: "Alerts and assistant" }).waitFor();
  await owner.getByTestId("alert-row").first().waitFor();
  // Which alerts exist depends on the data of the run; whichever the first one is, the screen must show it in a sentence and filter by it.
  const known = ["passport_expired", "passport_expiring", "application_stalled", "documents_missing", "payment_overdue", "interview_soon"];
  const kinds = await owner.locator('[data-testid="alert-row"]').evaluateAll((rows) => rows.map((r) => r.getAttribute("data-kind")));
  assert.ok(kinds.length >= 1 && kinds.every((k) => known.includes(k ?? "")), `alert kinds: ${kinds.join(",")}`);
  const firstKind = kinds[0]!;
  const firstPriority = (await owner.getByTestId("alert-row").first().getAttribute("data-priority"))!;
  assert.match(await owner.getByTestId("alert-row").first().innerText(), /\w+ .*\w/);   // a readable sentence, not raw codes
  assert.doesNotMatch(await owner.getByTestId("alert-list").innerText(), /\{[a-zA-Z]+\}|passport_expir|application_stalled/);   // no unfilled placeholder, no raw kind code
  await owner.screenshot({ path: `${shotDir}/76-alerts.png`, fullPage: true });
  await a11y(owner, "alerts");
  await owner.getByLabel("Type", { exact: true }).selectOption(firstKind);
  await owner.waitForFunction((k) => document.querySelectorAll('[data-testid="alert-row"]').length > 0 && [...document.querySelectorAll('[data-testid="alert-row"]')].every((r) => r.getAttribute("data-kind") === k), firstKind);
  await owner.getByLabel("Priority", { exact: true }).selectOption(firstPriority);
  await owner.waitForFunction((pr) => [...document.querySelectorAll('[data-testid="alert-row"]')].every((r) => r.getAttribute("data-priority") === pr), firstPriority);
  await owner.getByLabel("Priority", { exact: true }).selectOption("");
  await owner.getByLabel("Type", { exact: true }).selectOption("");
  await owner.waitForFunction((n) => document.querySelectorAll('[data-testid="alert-row"]').length === n, kinds.length);
  const rowsBefore = await owner.getByTestId("alert-row").count();
  await owner.getByTestId("alert-row").first().getByRole("button", { name: "Hide for 7 days" }).click();
  await owner.waitForFunction((n) => document.querySelectorAll('[data-testid="alert-row"]').length === n - 1, rowsBefore);
  await owner.getByLabel(/Show hidden alerts \(1\)/).check();
  await owner.waitForFunction((n) => document.querySelectorAll('[data-testid="alert-row"]').length === n, rowsBefore);
  await owner.getByTestId("alert-list").getByText("Hidden", { exact: true }).waitFor();
  ok("alerts read as sentences, filter by type and priority, can be hidden for a week, and come back when hidden ones are shown");

  await owner.getByLabel("Ask the assistant").fill("Which passports are expiring?");
  await owner.getByRole("button", { name: "Ask", exact: true }).click();
  await owner.getByTestId("ask-answer").waitFor();
  assert.match(await owner.getByTestId("ask-answer").innerText(), /Answer from: alerts/);
  await owner.getByLabel("Ask the assistant").fill("what is the weather");
  await owner.getByRole("button", { name: "Ask", exact: true }).click();
  await owner.getByText("I could not match that question to a report.").waitFor();
  assert.equal(await owner.getByTestId("ask-answer").count(), 0);
  ok("the assistant answers from the same records as the alerts, and says so when it cannot match a question");

  await arD.goto(`${BASE}/alerts`);
  await arD.getByRole("heading", { name: "التنبيهات والمساعد" }).waitFor();
  assert.equal(await arD.locator("html").getAttribute("dir"), "rtl");
  await arD.screenshot({ path: `${shotDir}/77-alerts-ar.png`, fullPage: true });
  await a11y(arD, "alerts (AR)");
  ok("the alerts screen reads right to left in Arabic");

  // ------------------------------------------------------------------ export center
  await owner.goto(`${BASE}/candidates`);
  await owner.getByTestId("select-mode").click();
  await owner.getByTestId("pick-candidate").nth(0).check();
  await owner.getByTestId("pick-candidate").nth(1).check();
  await owner.getByTestId("export-open").click();
  const exportBox = owner.getByTestId("export-panel");
  await exportBox.waitFor();
  await exportBox.getByText("2 selected").waitFor();
  assert.equal(await exportBox.getByTestId("export-contacts").count(), 1, "the owner holds every permission, so the contacts option is offered");
  await exportBox.getByTestId("export-col-familyName").uncheck();
  await a11y(owner, "export panel");
  await owner.screenshot({ path: `${shotDir}/78-export-panel.png`, fullPage: true });
  await exportBox.getByLabel("File type").selectOption("csv");
  const [exportCsv] = await Promise.all([owner.waitForEvent("download"), exportBox.getByTestId("export-go").click()]);
  assert.match(exportCsv.suggestedFilename(), /^candidates-\d{8}\.csv$/);
  const exportCsvText = (await readFile(await exportCsv.path()!, "utf8"));
  const exportCsvRows = exportCsvText.replace(/^\ufeff/, "").trimEnd().split("\r\n");
  assert.equal(exportCsvRows.length, 3, "a header and the two picked candidates");
  assert.equal(exportCsvRows[0], "File no,Given names,Nationality,Profession,Destination");   // the unticked column is not in the file
  await exportBox.getByText("The file was downloaded.").waitFor();
  await exportBox.getByTestId("export-contacts").check();
  await exportBox.getByLabel("File type").selectOption("xlsx");
  const [exportXlsx] = await Promise.all([owner.waitForEvent("download"), exportBox.getByTestId("export-go").click()]);
  assert.match(exportXlsx.suggestedFilename(), /\.xlsx$/);
  const xlsxHead = await readFile(await exportXlsx.path()!);
  assert.equal(xlsxHead.subarray(0, 2).toString("latin1"), "PK", "an Excel file is a zip package");
  // A person without the export permission is not offered the button at all.
  const bobExpCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const bobExp = await bobExpCtx.newPage();
  await signIn(bobExp, seed.users.bob.email);
  await bobExp.waitForURL(`${BASE}/`);
  await bobExp.goto(`${BASE}/candidates`);
  await bobExp.getByTestId("select-mode").click();
  await bobExp.getByTestId("selection-bar").waitFor();
  assert.equal(await bobExp.getByTestId("export-open").count(), 0);
  await bobExpCtx.close();
  ok("the owner picks candidates and columns, downloads a CSV with exactly those columns and an Excel file with contacts when asked; both files really arrive");

  // ------------------------------------------------------------------ INTERNAL CHAT: direct, group, file, unread badge, read receipt, search, members only
  const chAliceCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const chAlice = await chAliceCtx.newPage();
  await signIn(chAlice, seed.users.alice.email);
  await chAlice.waitForURL(`${BASE}/`);
  const chBobCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const chBob = await chBobCtx.newPage();
  await signIn(chBob, seed.users.bob.email);
  await chBob.waitForURL(`${BASE}/`);

  await chAlice.goto(`${BASE}/chat`);
  await chAlice.getByText("No conversations yet").waitFor();
  await a11y(chAlice, "chat (empty, EN)");
  await chAlice.getByTestId("chat-new").click();
  await chAlice.getByLabel("Person", { exact: true }).selectOption({ label: "Bob Staff" });
  await chAlice.getByRole("button", { name: "Start chat" }).click();
  await chAlice.getByTestId("chat-title").getByText("Bob Staff").waitFor();
  await chAlice.getByTestId("chat-input").fill("Hello Bob 🙏 the contract is ready");
  await chAlice.getByTestId("chat-send").click();
  await chAlice.getByTestId("chat-message").getByText("the contract is ready").waitFor();

  await chBob.goto(`${BASE}/chat`);
  await chBob.getByTestId("chat-unread").first().waitFor();
  assert.equal((await chBob.getByTestId("chat-unread").first().textContent())?.trim(), "1", "Bob sees one unread message on the menu");
  await chBob.getByTestId("chat-conv").filter({ hasText: "Alice Staff" }).click();
  await chBob.getByTestId("chat-message").getByText("the contract is ready").waitFor();
  await chBob.getByTestId("chat-unread").first().waitFor({ state: "detached" }); // the menu renders twice (sidebar + mobile drawer)
  await chAlice.getByTestId("chat-seen").getByText("Seen", { exact: true }).waitFor({ timeout: 20_000 });
  await chBob.getByTestId("chat-file").setInputFiles({
    name: "plan.pdf", mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n"),
  });
  await chBob.getByTestId("chat-message").getByText("plan.pdf").waitFor();
  await chAlice.getByTestId("chat-message").getByText("plan.pdf").waitFor({ timeout: 20_000 });
  await chBob.screenshot({ path: `${shotDir}/90-chat-direct.png`, fullPage: true });
  await a11y(chBob, "chat conversation (EN)");
  ok("two colleagues chat: unread badge on the menu, the message is read, the sender sees it was seen, a scanned file arrives");

  await chBob.getByTestId("chat-new").click();
  assert.equal(await chBob.getByRole("button", { name: "New group" }).count(), 0, "a person without chat:group cannot start a group");
  await chAlice.getByTestId("chat-new").click();
  await chAlice.getByRole("button", { name: "New group" }).click();
  await chAlice.getByLabel("Group name").fill("Office team");
  await chAlice.getByLabel("Bob Staff", { exact: true }).check();
  await chAlice.getByRole("button", { name: "Create group" }).click();
  await chAlice.getByTestId("chat-title").getByText("Office team").waitFor();
  await chAlice.getByTestId("chat-input").fill("Welcome to the office group");
  await chAlice.getByTestId("chat-send").click();
  await chAlice.getByTestId("chat-message").getByText("Welcome to the office group").waitFor();
  await chAlice.getByTestId("chat-search").fill("contract");
  await chAlice.getByTestId("chat-search").press("Enter");
  await chAlice.getByTestId("chat-hits").getByText(/the contract is ready/).waitFor();
  await chAlice.screenshot({ path: `${shotDir}/91-chat-search.png`, fullPage: true });
  ok("a group is created by someone allowed to, and the search finds messages in the person's own conversations");

  // the owner is not in these conversations, so cannot read them
  await owner.goto(`${BASE}/chat`);
  await owner.getByText("No conversations yet").waitFor();
  await chBobCtx.close();
  await chAlice.context().addCookies([{ name: "gb_lang", value: "ar", url: BASE }]);
  await chAlice.goto(`${BASE}/chat`);
  await chAlice.getByRole("heading", { name: "المحادثات" }).waitFor();
  assert.equal(await chAlice.locator("html").getAttribute("dir"), "rtl");
  await chAlice.getByTestId("chat-conv").first().click();
  await chAlice.getByTestId("chat-message").first().waitFor();
  await chAlice.screenshot({ path: `${shotDir}/92-chat-ar.png`, fullPage: true });
  await a11y(chAlice, "chat conversation (AR, RTL)");
  await chAliceCtx.close();
  ok("only the members read a conversation (not even the owner); the chat works right-to-left in Arabic");

  // ------------------------------------------------------------------ PASSPORT ZONE: read the two printed lines, compare, fill only what is empty
  await alice.goto(`${BASE}/candidates/new`);
  await alice.getByLabel(/Given names/).fill("Elira");
  await alice.getByLabel(/Family name/).fill("Testi");
  await alice.getByRole("button", { name: "Create candidate" }).click();
  await alice.waitForURL(/created=1$/);
  const zoneL1 = "P<ALBTESTI<<ELIRA<<<<<<<<<<<<<<<<<<<<<<<<<<<", zoneL2 = "BA12345675ALB0102030F3109155<<<<<<<<<<<<<<04";
  const pr = alice.getByTestId("passport-reader");
  await pr.scrollIntoViewIfNeeded();
  assert.equal(await pr.getByTestId("passport-reader-read").isDisabled(), true, "nothing to read yet");
  await pr.getByTestId("passport-reader-input").fill(zoneL1 + "\n" + zoneL2);
  await pr.getByTestId("passport-reader-read").click();
  await pr.getByTestId("passport-reader-table").waitFor();
  assert.match((await pr.getByTestId("passport-reader-familyName").textContent()) ?? "", /Same/, "the name matches the file");
  assert.match((await pr.getByTestId("passport-reader-dateOfBirth").textContent()) ?? "", /2001-02-03.*Empty in the file/, "the empty birth date is offered");
  assert.match((await pr.getByTestId("passport-reader-passportNumber").textContent()) ?? "", /••••4567/, "the passport number is shown masked");
  await alice.screenshot({ path: `${shotDir}/91-passport-reader.png`, fullPage: true });
  await a11y(alice, "passport reader (EN)");
  await pr.getByTestId("passport-reader-fill").click();
  await pr.getByTestId("passport-reader-done").waitFor();
  // The comparison re-renders once the filled value has come back from the server, so wait for it (a slow machine otherwise reads the old text).
  await pr.getByTestId("passport-reader-dateOfBirth").getByText("Same").waitFor();
  assert.match((await pr.getByTestId("passport-reader-dateOfBirth").textContent()) ?? "", /Same/, "after filling, the birth date reads as the same");
  await pr.getByTestId("passport-reader-fill").waitFor({ state: "detached" });
  assert.equal(await pr.getByTestId("passport-reader-fill").count(), 0, "nothing is left to fill");
  assert.equal(await alice.getByLabel(/Date of birth/).inputValue(), "03/02/2001", "the form shows the filled value (3 February 2001, day/month/year) without losing the page");
  await alice.reload();
  assert.equal(await alice.getByLabel(/Date of birth/).inputValue(), "03/02/2001", "the filled value was saved");
  // one wrong character in the expiry date breaks its check digit: it is not offered, and the reading says why
  const badZone = zoneL1 + "\n" + zoneL2.slice(0, 21) + "310916" + zoneL2.slice(27);
  await alice.getByTestId("passport-reader-input").fill(badZone);
  await alice.getByTestId("passport-reader-read").click();
  await alice.getByTestId("passport-reader-warn").waitFor();
  assert.match((await alice.getByTestId("passport-reader-passportExpiry").textContent()) ?? "", /Cannot be trusted/, "the misread expiry is flagged, not offered");
  await alice.getByTestId("passport-reader-input").fill("not a passport");
  assert.equal(await alice.getByTestId("passport-reader-read").isDisabled(), true, "too little text is not even sent");
  ok("the two printed passport lines are checked digit by digit, compared with the file, and only empty fields are filled (a misread date is flagged, never offered)");

  // The same reading from a PICTURE, by the OCR engine on this computer; skipped (and said so) where Tesseract is not installed.
  const { execFileSync } = await import("node:child_process");
  const hasTesseract = (() => { try { execFileSync("tesseract", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
  if (!hasTesseract) {
    console.log("  - SKIPPED: reading a passport photo and a document's text (Tesseract is not installed here)");
  } else {
    const sharp = require("../../apps/api/node_modules/sharp") as typeof import("sharp");
    const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const passportPng = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1500" height="900"><rect width="100%" height="100%" fill="white"/>
      <text x="60" y="120" font-family="DejaVu Sans" font-size="48" fill="black">Passport - TESTI Elira</text>
      <text x="60" y="700" font-family="DejaVu Sans Mono" font-size="40" letter-spacing="2" fill="black">${esc(zoneL1)}</text>
      <text x="60" y="770" font-family="DejaVu Sans Mono" font-size="40" letter-spacing="2" fill="black">${esc(zoneL2)}</text></svg>`)).png().toBuffer();
    await alice.getByTestId("passport-reader-file").setInputFiles({ name: "passport-page.png", mimeType: "image/png", buffer: passportPng });
    await alice.getByTestId("passport-reader-read-file").click();
    await alice.getByTestId("passport-reader-engine").waitFor({ timeout: 60_000 });
    assert.match((await alice.getByTestId("passport-reader-engine").textContent()) ?? "", /tesseract/i, "the screen names the engine that read it");
    assert.match((await alice.getByTestId("passport-reader-dateOfBirth").textContent()) ?? "", /2001-02-03.*Same/, "the picture reads the same birth date as the typed lines");
    await a11y(alice, "passport reader with OCR (EN)");
    const certPng = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="500"><rect width="100%" height="100%" fill="white"/>
      <text x="60" y="100" font-family="DejaVu Sans" font-size="44" fill="black">Birth certificate</text>
      <text x="60" y="200" font-family="DejaVu Sans" font-size="44" fill="black">Father: Besnik Qemali</text>
      <text x="60" y="300" font-family="DejaVu Sans" font-size="44" fill="black">Mother: Drita Qemali</text></svg>`)).png().toBuffer();
    const dt = alice.getByTestId("document-text-reader");
    await dt.getByTestId("document-text-file").setInputFiles({ name: "certificate.png", mimeType: "image/png", buffer: certPng });
    await dt.getByTestId("document-text-read").click();
    await dt.getByTestId("document-text-warning").waitFor({ timeout: 60_000 });
    assert.match((await dt.getByTestId("document-text-parents").textContent()) ?? "", /Besnik/, "the father's name is offered as a hint");
    assert.equal(await alice.getByLabel(/Father's given name/).inputValue(), "", "nothing was written into the file");
    await alice.screenshot({ path: `${shotDir}/92-document-text.png`, fullPage: true });
    await a11y(alice, "document text reader (EN)");
    ok("a photo of the passport page is read on this computer and accepted only because the check digits agree; a document's text is shown as unverified and never written into the file");
  }

  // ------------------------------------------------------------------ 33. COMPANY DETAILS AND THE I-FORM TEMPLATE
  await owner.goto(`${BASE}/company`);
  await owner.getByRole("heading", { name: "Company and forms" }).waitFor();
  const cpForm = owner.getByRole("form", { name: "Company details" });
  await cpForm.getByLabel("Address").fill("Rruga Test 9");
  await cpForm.getByLabel("City and country").fill("Tirana, Albania");
  await cpForm.getByLabel("Registration number").fill("L12345678A");
  await cpForm.getByLabel("E-mail").fill("not-an-email");
  await cpForm.getByRole("button", { name: "Save details" }).click();
  await owner.getByRole("alert").first().waitFor();
  await cpForm.getByLabel("E-mail").fill("office@example.com");
  await cpForm.getByRole("button", { name: "Save details" }).click();
  await owner.getByText("Company details saved.").waitFor();
  await owner.reload();
  await owner.getByRole("form", { name: "Company details" }).getByLabel("Registration number").waitFor();
  assert.equal(await owner.getByRole("form", { name: "Company details" }).getByLabel("Address").inputValue(), "Rruga Test 9", "the details are kept");
  await owner.screenshot({ path: `${shotDir}/98-company.png`, fullPage: true });
  await a11y(owner, "company and forms");
  // The new address is what a printed receipt now says; the staff-only registration number is not on any public page.
  await owner.goto(detailUrl);
  const cpOrder = owner.getByTestId("service-orders").getByTestId("service-order").filter({ hasText: "Work Inside Albania" });
  await cpOrder.getByTestId("print-receipt").first().click();
  await owner.waitForURL(/\/print\/service-order\/.+doc=receipt/);
  await owner.getByTestId("print-sheet").getByText("Rruga Test 9", { exact: true }).waitFor();
  const pubCompany = await (await owner.request.get(`${BASE}/api/v1/public/company`)).text();
  assert.ok(pubCompany.includes("Rruga Test 9") && !pubCompany.includes("L12345678A"), "the public lines carry the address but never the registration number");
  ok("the owner saves the company details; the printed receipt shows the new address and the public page never carries the registration number");

  // Staff cannot open the page; the I-Form template is uploaded, refused when unusable, marked official only with a note, and switched.
  await alice.goto(`${BASE}/company`);
  await alice.getByText("Only the owner can open this page.").waitFor();
  assert.equal(await alice.getByRole("form", { name: "Company details" }).count(), 0, "staff see no company form");
  await owner.goto(`${BASE}/company`);
  const tpl = owner.getByRole("form", { name: "I-Form template" });
  await owner.getByTestId("template-current").getByText("In use: the built-in draft template").waitFor();
  await tpl.getByLabel(/^Word file/).setInputFiles({ name: "bad.docx", mimeType: DOCX_MIME, buffer: Buffer.from("this is not a Word file") });
  await tpl.getByRole("button", { name: "Upload and use" }).click();
  await owner.getByRole("alert").getByText(/cannot use this file/).waitFor();
  const builtInDocx = await readFile(new URL("../../apps/api/src/assets/i-form-template.docx", import.meta.url));
  await tpl.getByLabel(/^Word file/).setInputFiles({ name: "my-form.docx", mimeType: DOCX_MIME, buffer: builtInDocx });
  await tpl.getByRole("button", { name: "Upload and use" }).click();
  await owner.getByText("Template saved and in use.").waitFor();
  await owner.getByTestId("template-current").getByText(/Version 1/).waitFor();
  await owner.getByTestId("template-version").filter({ hasText: "my-form.docx" }).getByText("Draft", { exact: true }).waitFor();
  await tpl.getByLabel("This is the official blank form supplied by the authority").check();
  assert.equal(await tpl.getByRole("button", { name: "Upload and use" }).isDisabled(), true, "official needs a note first");
  await tpl.getByLabel(/^Where it came from/).fill("Blank form supplied by the authority");
  await tpl.getByLabel(/^Word file/).setInputFiles({ name: "official.docx", mimeType: DOCX_MIME, buffer: builtInDocx });
  await tpl.getByRole("button", { name: "Upload and use" }).click();
  await owner.getByTestId("template-current").getByText(/Version 2/).waitFor();
  await owner.getByTestId("template-version").filter({ hasText: "official.docx" }).getByText("Official", { exact: true }).waitFor();
  await owner.screenshot({ path: `${shotDir}/99-company-template.png`, fullPage: true });
  await a11y(owner, "company and forms with template versions");
  // The form downloaded now carries no DRAFT line; switching back to the built-in template puts it back.
  const formFromDetail = async () => {
    await owner.goto(detailUrl);
    const [d] = await Promise.all([owner.waitForEvent("download"), owner.getByRole("button", { name: "Download I-Form (Word)" }).click()]);
    return (await (await JSZip.loadAsync(await readFile((await d.path())!))).file("word/document.xml")!.async("string"));
  };
  assert.ok(!(await formFromDetail()).includes("DRAFT – NOT OFFICIAL FORM"), "an official template version leaves the DRAFT line off");
  await owner.goto(`${BASE}/company`);
  await owner.getByRole("button", { name: "Go back to the built-in template" }).click();
  await owner.getByText("Template changed.").waitFor();
  await owner.getByTestId("template-current").getByText("In use: the built-in draft template").waitFor();
  assert.ok((await formFromDetail()).includes("DRAFT – NOT OFFICIAL FORM"), "the built-in template always says DRAFT");
  ok("the owner uploads I-Form templates, an unusable file is refused, official needs a note, the DRAFT line follows the template in use");

  // ------------------------------------------------------------------ THE CANDIDATE ASSISTANT: drop files, check the draft, create (needs the local OCR engine, like the reading above)
  if (!hasTesseract) {
    console.log("  - SKIPPED: the candidate assistant reading dropped files (Tesseract is not installed here)");
  } else {
    const sharpA = require("../../apps/api/node_modules/sharp") as typeof import("sharp");
    const escA = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const textSvg = (w: number, h: number, rows: Array<[number, string, string]>) =>
      sharpA(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="white"/>${rows.map(([y, font, s]) => `<text x="60" y="${y}" font-family="${font}" font-size="${font.includes("Mono") ? 40 : 44}" ${font.includes("Mono") ? 'letter-spacing="2"' : ""} fill="black">${escA(s)}</text>`).join("")}</svg>`)).png().toBuffer();
    const aPassport = await textSvg(1500, 900, [[120, "DejaVu Sans", "Passport - TESTI Elira"], [700, "DejaVu Sans Mono", zoneL1], [770, "DejaVu Sans Mono", zoneL2]]);
    const aCert = await textSvg(1400, 560, [[100, "DejaVu Sans", "Birth certificate"], [200, "DejaVu Sans", "Date of birth: 03/02/2001"], [300, "DejaVu Sans", "Father: Besnik Testi"], [400, "DejaVu Sans", "Mother: Drita Kola"]]);
    const aPhoto = await sharpA(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800"><defs><radialGradient id="g"><stop offset="0" stop-color="#e0ac8c"/><stop offset="1" stop-color="#cfe0f2"/></radialGradient></defs><rect width="100%" height="100%" fill="url(#g)"/></svg>`)).jpeg().toBuffer();

    await alice.goto(`${BASE}/candidates`);
    await alice.getByTestId("assistant-launcher").click();
    const ap = alice.getByRole("dialog", { name: "Candidate assistant" });
    await ap.waitFor();
    assert.match((await ap.textContent()) ?? "", /Nothing is sent to any outside AI service/, "the panel says where the files are read");
    assert.match((await ap.textContent()) ?? "", /Outside AI services .* are not connected/, "and that no outside AI service is connected");
    await ap.getByTestId("assistant-files").setInputFiles([
      { name: "passport-page.png", mimeType: "image/png", buffer: aPassport },
      { name: "birth-certificate.png", mimeType: "image/png", buffer: aCert },
      { name: "me.jpg", mimeType: "image/jpeg", buffer: aPhoto },
      { name: "work-video.mp4", mimeType: "video/mp4", buffer: Buffer.from("this is not really a video") },
    ]);
    const aFile = (name: string) => ap.getByTestId("assistant-file").filter({ hasText: name });
    await aFile("work-video.mp4").getByText("Not added: videos are not supported yet.").first().waitFor();
    await aFile("passport-page.png").getByText(/Looks like: Passport/).waitFor({ timeout: 120_000 });
    await aFile("birth-certificate.png").getByText(/Looks like: Birth certificate/).waitFor({ timeout: 120_000 });
    await aFile("me.jpg").getByText(/Looks like: Photo/).waitFor({ timeout: 120_000 });
    await aFile("passport-page.png").getByText(/must be a scanned PDF/).waitFor();
    assert.match((await aFile("birth-certificate.png").textContent()) ?? "", /Will be stored as: Birth certificate/);
    assert.match((await aFile("me.jpg").textContent()) ?? "", /Will be stored as: Candidate photo/);

    const aFound = ap.getByTestId("assistant-found");
    const row = (label: string) => aFound.locator("li").filter({ hasText: label });
    assert.match((await row("Date of birth").textContent()) ?? "", /03\/02\/2001.*checked by the passport digits/, "a date the passport digits confirm is labelled as checked");
    assert.match((await row("Given names").textContent()) ?? "", /Elira.*please check/, "a name has no check digit, so it is only offered");
    assert.match((await row("Father's given name").textContent()) ?? "", /Besnik.*please check/, "the parents from the certificate are only hints");
    assert.equal(await ap.getByLabel(/Given names/).inputValue(), "Elira", "the draft below is filled from the passport");
    assert.equal(await ap.getByLabel(/Family name/).inputValue(), "Testi");
    assert.equal(await ap.getByLabel(/Father's family name/).inputValue(), "Testi", "the family name is split off a parent's name only when it is the candidate's own");
    assert.equal(await ap.getByLabel(/Mother's given name/).inputValue(), "Drita Kola", "otherwise the whole text stays for the person to split");
    assert.equal(await ap.getByLabel(/Date of birth/).inputValue(), "03/02/2001");

    const typedBox = ap.getByRole("region", { name: "What you know" });
    await typedBox.getByLabel("E-mail").fill("not an email");
    await typedBox.getByText("This is not a valid e-mail address.").waitFor();
    assert.equal(await ap.getByTestId("assistant-create").isDisabled(), true, "a bad e-mail address blocks creating");
    await typedBox.getByLabel("E-mail").fill("elira.testi@example.com");
    await typedBox.getByLabel("Phone number").fill("+355 68 445 1527");
    await typedBox.getByLabel("The same number is on WhatsApp").check();
    await typedBox.getByLabel("Profession").fill("Tailor");
    await typedBox.getByLabel("Destination").selectOption({ label: "Albania" });
    assert.match((await row("Profession").textContent()) ?? "", /Tailor.*typed by you/, "what is typed is marked as typed");
    assert.equal(await ap.getByLabel("Profession", { exact: true }).last().inputValue(), "Tailor", "and fills the draft");
    const aContacts = ap.getByTestId("assistant-contacts");
    await aContacts.getByText("elira.testi@example.com").waitFor();
    await aContacts.getByText("+355684451527").first().waitFor();
    assert.equal(await aContacts.getByText("+355684451527").count(), 2, "the phone number is added as a phone and as WhatsApp");
    assert.match((await ap.getByTestId("assistant-passport").textContent()) ?? "", /ending 4567/, "the passport record is offered, masked");
    await alice.screenshot({ path: `${shotDir}/17a-assistant.png` });
    await a11y(alice, "assistant panel with a draft (EN)");

    // reading created nothing (the API tests prove it); the file is made only by this press
    await ap.getByTestId("assistant-create").click();
    const aDone = ap.getByText("The candidate file was created.");
    await aDone.waitFor({ timeout: 60_000 });
    assert.ok(await aDone.evaluate((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight; }), "the result of pressing Create is scrolled into view, not left below the fold");
    const aSteps = ap.getByTestId("assistant-steps");
    const stepRow = (label: string) => aSteps.locator("li").filter({ hasText: label });
    for (const label of ["Candidate file", "Photo: me.jpg", "Document: birth-certificate.png", "Contact: elira.testi@example.com", "Contact: +355684451527 (WhatsApp)", "Passport record"]) {
      assert.match((await stepRow(label).first().textContent()) ?? "", /Done/, `${label}: done`);
    }
    assert.match((await stepRow("passport-page.png").textContent()) ?? "", /Not stored.*must be a scanned PDF/, "the passport picture was read but honestly not stored");
    await alice.screenshot({ path: `${shotDir}/17b-assistant-created.png` });
    await ap.getByTestId("assistant-open-candidate").click();
    await alice.waitForURL(/\/candidates\/[0-9a-f-]{36}$/);
    await alice.getByRole("heading", { name: /Elira Testi/ }).first().waitFor();
    await alice.getByText("elira.testi@example.com").first().waitFor();
    await alice.getByTestId("documents-panel").getByText("birth-certificate.png").first().waitFor();
    assert.equal(await alice.getByText("No photo yet").count(), 0, "the photo was stored");
    assert.equal(await alice.getByLabel("Profession", { exact: true }).inputValue(), "Tailor");
    await alice.getByTestId("iform-panel").waitFor(); // destination Albania: the I-Form is offered
    ok("the assistant reads a passport picture, a certificate and a photo on this computer into a checked draft, marks every value as typed / checked / please-check, refuses to store a passport picture, says videos are not supported, and creates the candidate with photo, document, contacts and passport record only when asked");

    // the same panel in Arabic, right to left, and focus returning to the button
    const asArCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const asAr = await asArCtx.newPage();
    await signIn(asAr, seed.users.alice.email);
    await asAr.waitForURL(`${BASE}/`);
    await asAr.getByRole("button", { name: "العربية" }).click();
    await asAr.getByTestId("assistant-launcher").click();
    const apAr = asAr.getByRole("dialog", { name: "مساعد المترشحين" });
    await apAr.waitFor();
    assert.equal(await asAr.locator("html").getAttribute("dir"), "rtl");
    assert.match((await apAr.textContent()) ?? "", /لا يُرسَل شيء إلى أي خدمة ذكاء اصطناعي خارجية/);
    await asAr.screenshot({ path: `${shotDir}/17c-assistant-ar.png` });
    await a11y(asAr, "assistant panel (AR, RTL)");
    await asAr.keyboard.press("Escape");
    await apAr.waitFor({ state: "detached" });
    assert.equal(await asAr.evaluate(() => document.activeElement?.getAttribute("data-testid")), "assistant-launcher", "closing returns the focus to the button");
    await asArCtx.close();
    ok("the assistant panel works right to left in Arabic and closes with Escape, returning the focus");

    // on a phone the panel fills the screen and nothing scrolls sideways
    const asMobCtx = await browser.newContext({ viewport: { width: 375, height: 700 } });
    const asMob = await asMobCtx.newPage();
    await signIn(asMob, seed.users.alice.email);
    await asMob.waitForURL(`${BASE}/`);
    await asMob.getByTestId("assistant-launcher").click();
    await asMob.getByRole("dialog", { name: "Candidate assistant" }).waitFor();
    assert.ok(await asMob.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scroll on a phone");
    assert.ok((await asMob.getByTestId("assistant-panel").evaluate((el) => el.getBoundingClientRect().width)) >= 370, "the panel fills the phone screen");
    await asMob.screenshot({ path: `${shotDir}/17d-assistant-mobile.png` });
    await asMobCtx.close();
    ok("the assistant panel fits a phone screen");
  }

  await arDCtx.close();
  console.log(`\nE2E PASSED: ${results.length} checks`);
} catch (e) {
  console.error("\nE2E FAILED:", e);
  console.error(`\nBrowser diagnostics (${diag.length} entries, last 40):\n${diag.slice(-40).join("\n")}`);
  for (const [i, p] of livePages.entries()) {
    if (p.isClosed()) continue;
    console.error(`page ${i}: ${p.url()}  title="${await p.title().catch(() => "?")}"`);
    await p.screenshot({ path: `${shotDir}/failure-${i}.png`, fullPage: true }).catch(() => undefined);
  }
  process.exitCode = 1;
} finally {
  await browser.close();
}
