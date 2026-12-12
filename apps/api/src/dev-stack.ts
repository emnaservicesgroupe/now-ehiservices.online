/**
 * LOCAL DEVELOPMENT / E2E ONLY. Creates a throwaway database, seeds SYNTHETIC users and starts the API on :4000.
 * Never point this at a real database: it refuses any database name that does not start with `gb_dev`.
 * Login values are generated randomly on every run and written to the file given as argv[3]; nothing fixed is committed.
 *
 *   tsx apps/api/src/dev-stack.ts <admin-connection-url> <out-file.json>
 */
import { randomBytes, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { Client, Pool } from "pg";
import { generateKeyPair } from "jose";
import { migrate } from "@globe-bridge/database";
import { buildApp } from "./server";
import { standInScanner } from "./document-services";
import { hashPassword } from "./security";
import { ALBANIA_DEFAULTS } from "./required-documents";

const [adminUrl, outFile] = process.argv.slice(2);
if (!adminUrl || !outFile) throw new Error("usage: dev-stack <admin-connection-url> <out-file.json>");
if (process.env["NODE_ENV"] === "production") throw new Error("dev-stack must never run in production");

const DB = "gb_dev_e2e";
const withDb = (name: string, user?: string, pass?: string) => {
  const u = new URL(adminUrl);
  u.pathname = "/" + name;
  if (user) { u.username = user; u.password = pass ?? ""; }
  return u.toString();
};
const rnd = () => randomBytes(18).toString("base64url");

const root = new Client({ connectionString: adminUrl });
await root.connect();
await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
await root.query(`CREATE DATABASE ${DB}`);
await root.end();

const admin = new Client({ connectionString: withDb(DB) });
await admin.connect();
await migrate(admin);
const appLogin = rnd(), authLogin = rnd(), userLogin = rnd() + "Aa1!";
await admin.query(`ALTER ROLE gb_app LOGIN PASSWORD '${appLogin}'`);
await admin.query(`ALTER ROLE gb_auth LOGIN PASSWORD '${authLogin}'`);

const entity = randomUUID();
await admin.query("INSERT INTO legal_entities (id, name) VALUES ($1, 'Globe Bridge Solutions SHPK (demo)')", [entity]);
const hash = await hashPassword(userLogin);
const users = {
  owner: { id: randomUUID(), email: "owner@demo.test", name: "Demo Owner" },
  alice: { id: randomUUID(), email: "alice@demo.test", name: "Alice Staff" },
  bob: { id: randomUUID(), email: "bob@demo.test", name: "Bob Staff" },
  amani: { id: randomUUID(), email: "amani@demo.test", name: "Amani (Inside Albania)" },
};
for (const [k, u] of Object.entries(users)) {
  await admin.query("INSERT INTO users (id, email, display_name, is_owner, mfa_required) VALUES ($1,$2,$3,$4,$4)", [u.id, u.email, u.name, k === "owner"]);
  await admin.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1,$2)", [u.id, hash]);
}
await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'*:*','all')", [users.owner.id]);
await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'inquiry:view','all'), ($1,'inquiry:update','all')", [users.alice.id]); // Alice triages website leads; Bob cannot
for (const u of [users.alice, users.bob]) {
  for (const p of ["candidate:view", "candidate:create", "candidate:update", "candidate:share"]) {
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'created'), ($1,$2,'assigned')", [u.id, p]);
  }
}
// Departments the owner can move files between (reassignment is owner-only, blueprint C03).
await admin.query("INSERT INTO departments (legal_entity_id, key, name) VALUES ($1,'tirana','Tirana desk'), ($1,'abroad','Outside Albania desk')", [entity]);
// Amani works the Inside Albania requests assigned to her (by user id, blueprint §07) and the candidates she is given.
const insideDept = (await admin.query("INSERT INTO departments (legal_entity_id, key, name) VALUES ($1,'inside_albania','Albania Job Skill — Inside Albania') RETURNING id", [entity])).rows[0].id;
for (const p of ["inquiry:view", "inquiry:update", "candidate:view", "candidate:update"]) {
  await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'assigned')", [users.amani.id, p]);
}
await admin.query("INSERT INTO system_settings (key, value, updated_by) VALUES ('inside_albania', $1, $2)",
  [JSON.stringify({ handlerUserId: users.amani.id, departmentId: insideDept }), users.owner.id]);
// Recruitment: both may work with employers and applications, but an application is only ever visible through its candidate,
// so Bob (who owns no candidate Alice can see) still cannot reach Alice's applications.
for (const u of [users.alice, users.bob]) {
  for (const p of ["employer_request:view", "employer_request:create", "employer_request:update", "interview:manage", "employer_document:upload", "employer:view", "employer:create", "employer:update", "application:view", "application:create", "application:update", "job:view", "job:create", "job:update"]) {
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [u.id, p]);
  }
}
// Jobs: Alice writes and publishes; Bob is the second person who approves (nobody approves their own job, the owner aside).
await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'job:approve','all')", [users.bob.id]);
// Agencies: staff see and work only the agencies they are responsible for ('assigned'); the owner sees all of them.
for (const u of [users.alice, users.bob]) {
  for (const p of ["agency:view", "agency:create", "agency:update"]) {
    await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'assigned')", [u.id, p]);
  }
}
await admin.query(`INSERT INTO agencies (legal_entity_id, name, country, city, contact_person, phone, email, status, owner_user_id, creator_user_id)
  VALUES ($1,'Kathmandu Manpower (demo)','NP','Kathmandu','Ram Thapa','+9771400000','ram@example.test','active',$2,$2),
         ($1,'Dhaka Overseas (demo)','BD','Dhaka',NULL,NULL,NULL,'draft',NULL,$3)`, [entity, users.alice.id, users.owner.id]);
// Prices: Alice sees agency sale prices (not employer costs or margins); Bob sees no amounts. Only the owner manages rules.
await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'price:view_sale','all')", [users.alice.id]);
await admin.query(`INSERT INTO price_rules (legal_entity_id, partner_kind, agency_id, mode, amount, currency, valid_from, agreement_ref, created_by)
  SELECT $1, 'agency', a.id, 'priced', 1200, 'EUR', current_date - 30, 'Demo agreement', $2 FROM agencies a WHERE a.name = 'Kathmandu Manpower (demo)'`,
  [entity, users.owner.id]);
// Ledger: a small chart of accounts, this month's open period and one posted service fee. Alice prepares entries; the
// owner approves and posts. Bob has no ledger access.
for (const p of ["ledger:view", "ledger:create"]) {
  await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'all')", [users.alice.id, p]);
}
await admin.query("BEGIN");
await admin.query("SELECT set_config('app.actor_id', $1, true)", [users.owner.id]);
const ledgerAcc: Record<string, string> = {};
for (const [code, name, kind] of [["1000", "Bank", "asset"], ["1100", "Receivables from agencies", "asset"], ["2000", "Payables to employers", "liability"],
  ["4000", "Service fees", "income"], ["5000", "Recruitment costs", "expense"]] as const) {
  ledgerAcc[code] = (await admin.query("SELECT gb.create_ledger_account($1,$2,$3,$4) AS id", [entity, code, name, kind])).rows[0].id;
}
await admin.query("SELECT gb.create_ledger_period($1, date_trunc('month', current_date)::date, (date_trunc('month', current_date) + interval '1 month - 1 day')::date)", [entity]);
const demoAgency = (await admin.query("SELECT id FROM agencies WHERE name = 'Kathmandu Manpower (demo)'")).rows[0].id;
const demoEntry = (await admin.query("SELECT gb.create_journal_entry($1, current_date, 'Service fee, demo candidate', $2::jsonb) AS id", [entity, JSON.stringify([
  { accountId: ledgerAcc["1100"], debit: "1200.00", currency: "EUR", partyKind: "agency", partyId: demoAgency },
  { accountId: ledgerAcc["4000"], credit: "1200.00", currency: "EUR" },
])])).rows[0].id;
for (const [v, a] of [[1, "submit"], [2, "approve"], [3, "post"]] as const) await admin.query("SELECT gb.journal_action($1,$2,$3,NULL)", [demoEntry, v, a]);
// Invoices and payments: control accounts, one supplier, one posted 1,500 EUR invoice to the demo agency with 500 EUR
// received and allocated (1,000 still open). Alice may prepare invoices and record payments; the owner approves and confirms.
await admin.query("SELECT gb.set_ledger_settings($1,$2,$3)", [entity, ledgerAcc["1100"], ledgerAcc["2000"]]);
await admin.query("SELECT gb.create_supplier($1,'Tirana Print (demo)','AL',NULL)", [entity]);
const demoInvoice = (await admin.query("SELECT gb.create_finance_document($1,'sales_invoice','agency',$2,'EUR',current_date,current_date + 30,'Placement fee, demo candidate',NULL,NULL,$3::jsonb) AS id",
  [entity, demoAgency, JSON.stringify([{ accountId: ledgerAcc["4000"], description: "Placement fee", amount: "1500.00" }])])).rows[0].id;
for (const [v, a] of [[1, "submit"], [2, "approve"], [3, "post"]] as const) await admin.query("SELECT gb.finance_document_action($1,$2,$3,NULL)", [demoInvoice, v, a]);
const demoReceipt = (await admin.query("SELECT gb.record_payment($1,'received','receivable','agency',$2,'EUR',500,current_date,$3,'Bank transfer',NULL) AS id",
  [entity, demoAgency, ledgerAcc["1000"]])).rows[0].id;
await admin.query("SELECT gb.payment_action($1,1,'confirm',NULL)", [demoReceipt]);
await admin.query("SELECT gb.allocate_payment($1,$2,500)", [demoReceipt, demoInvoice]);
// Service price list (Mohamed's §15): Work Inside Albania at 500 EUR with a 200 EUR first advance, one tourism service, and a
// cash box for staff to record money received. Requests take the price in force on the day they are made.
await admin.query("SELECT gb.create_ledger_account($1,'1010','Cash box Tirana','asset')", [entity]);
const wia = (await admin.query("SELECT gb.create_service($1,$2::jsonb) AS id", [entity, JSON.stringify({ country: "AL", kind: "employment", name: "Work Inside Albania" })])).rows[0].id;
await admin.query("SELECT gb.set_service_price($1,$2::jsonb)", [wia, JSON.stringify({ candidatePrice: "500", agencyPrice: "400", currency: "EUR", requiredAdvance: "200" })]);
const tour = (await admin.query("SELECT gb.create_service($1,$2::jsonb) AS id", [entity, JSON.stringify({ country: "IT", kind: "tourism", name: "Tourist visa Italy" })])).rows[0].id;
await admin.query("SELECT gb.set_service_price($1,$2::jsonb)", [tour, JSON.stringify({ candidatePrice: "150", currency: "EUR" })]);
await admin.query("SELECT gb.create_service($1,$2::jsonb)", [entity, JSON.stringify({ country: "IT", kind: "employment", name: "Seasonal work Italy" })]);
// Recruitment companies (paid per candidate): one demo company with a 300 EUR deal (100 EUR advance, balance on visa).
const demoRecruiter = (await admin.query("SELECT gb.create_recruiter($1,$2::jsonb) AS id", [entity, JSON.stringify({ name: "Pokhara Recruitment (demo)", country: "NP", city: "Pokhara", contactPerson: "Sita Gurung" })])).rows[0].id;
await admin.query("SELECT gb.set_recruiter_deal($1,$2::jsonb)", [demoRecruiter, JSON.stringify({ costPerCandidate: "300", currency: "EUR", advance: "100", balanceDue: "visa_received", validFrom: "2026-01-01" })]);
// Agency deal (owner): Kathmandu Manpower pays us 400 EUR per candidate (150 first), in full within 30 days; it charges
// the candidate 700. Alice runs a sub-agency under it.
await admin.query("SELECT gb.set_agency_deal($1,$2::jsonb)", [demoAgency, JSON.stringify({ buyPrice: "400", sellPrice: "700", currency: "EUR", advance: "150", fullPaymentDays: 30, validFrom: "2026-01-01" })]);
await admin.query(`INSERT INTO agencies (legal_entity_id, name, country, city, contact_person, phone, email, status, owner_user_id, creator_user_id, parent_agency_id)
  VALUES ($1,'Pokhara Sub-agent (demo)','NP','Pokhara','Bina Rai','+9776100000','bina@example.test','active',$2,$2,$3)`, [entity, users.alice.id, demoAgency]);
// Spending (item 6): two expense accounts, office and salary categories, and a 600 EUR monthly salary for Alice.
const officeAcc = (await admin.query("SELECT gb.create_ledger_account($1,'6000','Office costs','expense') AS id", [entity])).rows[0].id;
const wagesAcc = (await admin.query("SELECT gb.create_ledger_account($1,'6100','Salaries','expense') AS id", [entity])).rows[0].id;
await admin.query("SELECT gb.set_expense_category($1,NULL,$2::jsonb)", [entity, JSON.stringify({ name: "Office costs", accountId: officeAcc })]);
await admin.query("SELECT gb.set_expense_category($1,NULL,$2::jsonb)", [entity, JSON.stringify({ name: "Staff salaries", accountId: wagesAcc, isSalary: true })]);
await admin.query("SELECT gb.set_staff_salary($1,$2,$3::jsonb)", [entity, users.alice.id, JSON.stringify({ monthlyAmount: "600", currency: "EUR", validFrom: "2026-01-01" })]);
// Required documents (item 8): the Work Inside Albania default list, so new requests show what is still missing.
for (const [n, d] of ALBANIA_DEFAULTS.entries()) await admin.query("SELECT gb.set_required_document($1,NULL,$2::jsonb)", [wia, JSON.stringify({ ...d, position: n + 1 })]);
await admin.query("COMMIT");
// Staff see and manage recruitment companies; amounts stay with the owner.
for (const u of [users.alice, users.bob]) {
  await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'recruiter:view','all'), ($1,'recruiter:manage','all')", [u.id]);
}
// Alice also reviews employer documents (contracts, visas); Bob can add them but not review them.
await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'employer_document:review','all')", [users.alice.id]);
// Alice may also download personal-data forms (the Albania I-Form) for the candidates she can see; Bob may not.
await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'candidate:export','created')", [users.alice.id]);
// Documents: both may add and read documents of their own candidates; only Alice may also review (verify / reject) them.
for (const p of ["document:view", "document:upload"]) await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,$2,'created'), ($3,$2,'created')", [users.alice.id, p, users.bob.id]);
await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'document:review','created')", [users.alice.id]);
// Alice may also read full passport numbers and check passports on her candidates; Bob sees them masked.
await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'candidate:view_identity','created'), ($1,'candidate:verify','created')", [users.alice.id]);
// Internal chat: Alice and Bob can chat; only Alice may start groups. The owner reaches it through the all-permissions grant.
await admin.query("INSERT INTO scope_grants (user_id, permission, scope_kind) VALUES ($1,'chat:use','all'), ($2,'chat:use','all'), ($1,'chat:group','all')", [users.alice.id, users.bob.id]);
await admin.end();

const app = await buildApp({
  scanner: standInScanner, // development only: recognises the harmless EICAR test string; production uses ClamAV
  appPool: new Pool({ connectionString: withDb(DB, "gb_app", appLogin), max: 8 }),
  authPool: new Pool({ connectionString: withDb(DB, "gb_auth", authLogin), max: 4 }),
  jwt: await generateKeyPair("EdDSA", { crv: "Ed25519" }),
  mfaKey: randomBytes(32),
  now: () => new Date(),
  accessTtlSec: 600, refreshIdleSec: 7 * 86_400, refreshAbsoluteSec: 30 * 86_400, maxFailedAttempts: 5, accountMaxFailedAttempts: 50, lockoutSec: 900,
  allowedOrigins: ["http://localhost:3000", "http://localhost:3001"], cookieSecure: false, trustProxy: false,
  rateLimit: { global: 100_000, login: 100_000, public: 100_000 }, logger: false,
});
await app.listen({ host: "127.0.0.1", port: 4000 });
await writeFile(outFile, JSON.stringify({ userLogin, entity, users }), { mode: 0o600 });
console.log("dev stack ready: API on http://127.0.0.1:4000 (synthetic data, database " + DB + ")");
