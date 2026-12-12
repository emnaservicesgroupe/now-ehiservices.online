import { describe, expect, it } from "vitest";
import {
  buildDraft, canCreate, cleanEmail, cleanPhone, emptyTyped, fieldState, isVideo, planContacts, planStorage, splitParent, typedErrors,
  type Hint, type Reading,
} from "../../apps/crm/lib/assistant";

const LISTS = { nationalities: ["TN", "AL", "RO"], destinations: ["AL", "RO", "CA"] } as const;
const hint = (field: Hint["field"], value: string, trust: Hint["trust"] = "unverified", source: Hint["source"] = "passport_zone"): Hint => ({ field, value, trust, source });
const reading = (kind: Reading["kind"], over: Partial<Reading> & { name?: string; contentType?: Reading["file"]["contentType"] } = {}): Reading => ({
  file: { name: over.name ?? `${kind}.png`, bytes: 1000, contentType: over.contentType ?? "image/png" },
  kind, engine: "tesseract", verified: false, hints: [], parents: [], emails: [], phones: [], problems: [], ...over,
});
const passport = (over: Partial<Reading> = {}) => reading("passport", {
  name: "passport.png", verified: true,
  hints: [
    hint("familyName", "Ben Ali"), hint("givenNames", "Samir"), hint("sex", "male", "checked"), hint("dateOfBirth", "1990-05-12", "checked"),
    hint("passportExpiry", "2031-09-15", "checked"), hint("passportNumber", "BA1234567", "checked"), hint("nationality", "TN", "checked"), hint("passportCountry", "TN", "checked"),
  ],
  ...over,
});

describe("splitParent (a parent's name from a certificate, split without guessing)", () => {
  it("takes the family name off the end only when it is the candidate's own", () => {
    expect(splitParent("Mohamed Ben Ali", "Ben Ali")).toEqual({ given: "Mohamed", family: "Ben Ali" });
    expect(splitParent("MOHAMED  ALI BEN ALI", "ben ali")).toEqual({ given: "MOHAMED ALI", family: "BEN ALI" });
    expect(splitParent("Mohamed Éléra", "Elera")).toEqual({ given: "Mohamed", family: "Éléra" });
  });
  it("keeps the whole text as given names when the family name is not the candidate's - nothing is dropped, nothing is invented", () => {
    expect(splitParent("Fatma Trabelsi", "Ben Ali")).toEqual({ given: "Fatma Trabelsi", family: "" });
    expect(splitParent("Fatma", "Ben Ali")).toEqual({ given: "Fatma", family: "" });
    expect(splitParent("Ben Ali", "Ben Ali")).toEqual({ given: "Ben Ali", family: "" }); // the whole text IS the family name: not split into an empty given name
    expect(splitParent("Mohamed Ben Ali", "")).toEqual({ given: "Mohamed Ben Ali", family: "" });
  });
});

describe("buildDraft (one draft from every file and what was typed)", () => {
  it("takes a passport's checked values as 'checked' and its names as 'unverified'", () => {
    const b = buildDraft([passport()], emptyTyped(), LISTS);
    expect(b.draft).toMatchObject({ givenNames: "Samir", familyName: "Ben Ali", sex: "male", dateOfBirth: "1990-05-12", nationality: "TN", passportExpiry: "2031-09-15" });
    expect(b.found.dateOfBirth).toMatchObject({ trust: "checked", from: "passport.png" });
    expect(b.found.givenNames).toMatchObject({ trust: "unverified" });
    expect(b.passport).toEqual({ number: "BA1234567", issuingCountry: "TN", expiryDate: "2031-09-15" });
  });

  it("a passport record is kept only when the digits confirmed BOTH the number and the expiry date", () => {
    const loose = passport({ hints: passport().hints.map((h) => (h.field === "passportExpiry" ? { ...h, trust: "unverified" as const } : h)) });
    expect(buildDraft([loose], emptyTyped(), LISTS).passport).toBeNull();
    const noCountry = passport({ hints: passport().hints.filter((h) => h.field !== "passportCountry") });
    expect(buildDraft([noCountry], emptyTyped(), LISTS).passport).toBeNull();
  });

  it("a checked passport date beats a certificate's, and the disagreement is reported rather than hidden", () => {
    const cert = reading("birth_certificate", { name: "cert.png", hints: [hint("dateOfBirth", "1990-05-13", "unverified", "printed_label")] });
    const b = buildDraft([cert, passport()], emptyTyped(), LISTS); // the certificate was dropped first
    expect(b.draft.dateOfBirth).toBe("1990-05-12");
    expect(b.conflicts).toEqual([{ field: "dateOfBirth", kept: expect.objectContaining({ value: "1990-05-12", trust: "checked" }), other: expect.objectContaining({ value: "1990-05-13", from: "cert.png" }) }]);
  });

  it("two files that agree report no conflict, whatever the case or accents", () => {
    const cv = reading("cv", { hints: [hint("givenNames", "SAMIR", "unverified", "text_pattern")] });
    expect(buildDraft([passport(), cv], emptyTyped(), LISTS).conflicts).toEqual([]);
  });

  it("what the person typed always wins over a machine reading", () => {
    const cv = reading("cv", { hints: [hint("profession", "Clerk", "unverified", "printed_label")] });
    const b = buildDraft([cv], { ...emptyTyped(), profession: "Welder", destinationCountry: "AL" }, LISTS);
    expect(b.draft).toMatchObject({ profession: "Welder", destinationCountry: "AL" });
    expect(b.found.profession).toMatchObject({ trust: "typed", value: "Welder" });
    expect(b.conflicts[0]).toMatchObject({ field: "profession", other: { value: "Clerk" } });
  });

  it("a profession read from a CV is offered as unverified when nobody typed one", () => {
    const cv = reading("cv", { hints: [hint("profession", "Tailor", "unverified", "printed_label")] });
    expect(fieldState(buildDraft([cv], emptyTyped(), LISTS).found.profession, "Tailor")).toBe("unverified");
  });

  it("a nationality or destination outside the lists is reported, not forced into a field", () => {
    const pk = passport({ hints: passport().hints.map((h) => (h.field === "nationality" ? { ...h, value: "PK" } : h)) });
    const b = buildDraft([pk], { ...emptyTyped(), destinationCountry: "ZZ" }, LISTS);
    expect(b.draft.nationality).toBe("");
    expect(b.notes).toEqual(expect.arrayContaining([{ code: "nationality_not_listed", value: "PK" }, { code: "destination_not_listed", value: "ZZ" }]));
  });

  it("fills the parents from a birth certificate as unverified, splitting the family name only when it is the candidate's", () => {
    const cert = reading("birth_certificate", { name: "cert.png", parents: [{ who: "father", value: "Mohamed Ben Ali" }, { who: "mother", value: "Fatma Trabelsi" }] });
    const b = buildDraft([passport(), cert], emptyTyped(), LISTS);
    expect(b.draft).toMatchObject({ fatherGivenNames: "Mohamed", fatherFamilyName: "Ben Ali", motherGivenNames: "Fatma Trabelsi", motherFamilyName: "" });
    expect(b.found.fatherGivenNames).toMatchObject({ trust: "unverified", from: "cert.png" });
  });

  it("starts empty with no files, and the names are what is needed to create", () => {
    const b = buildDraft([], emptyTyped(), LISTS);
    expect(canCreate(b.draft)).toBe(false);
    expect(canCreate({ ...b.draft, givenNames: "Samir", familyName: " " })).toBe(false);
    expect(canCreate({ ...b.draft, givenNames: "Samir", familyName: "Ben Ali" })).toBe(true);
  });
});

describe("fieldState (the badge next to a field)", () => {
  it("shows where a value came from, and 'edited' as soon as the person changes it", () => {
    const b = buildDraft([passport()], emptyTyped(), LISTS);
    expect(fieldState(b.found.dateOfBirth, "1990-05-12")).toBe("checked");
    expect(fieldState(b.found.givenNames, "Samir")).toBe("unverified");
    expect(fieldState(b.found.givenNames, "Samira")).toBe("edited");
    expect(fieldState(undefined, "")).toBe("empty");
    expect(fieldState(undefined, "typed by hand")).toBe("edited");
  });
});

describe("planStorage (where each dropped file would go)", () => {
  it("sends a certificate and a CV to documents, a picture with no writing to the photo, and other files to 'other'", () => {
    const r = [reading("birth_certificate"), reading("cv", { contentType: "application/pdf" }), reading("photo", { contentType: "image/jpeg" }), reading("document")];
    expect(planStorage(r)).toEqual([{ as: "document", kind: "birth_certificate" }, { as: "document", kind: "cv" }, { as: "photo" }, { as: "document", kind: "other" }]);
  });
  it("stores a passport only as a scanned PDF: a picture of one is read for the draft and not stored", () => {
    expect(planStorage([passport({ file: { name: "p.pdf", bytes: 5, contentType: "application/pdf" } })])).toEqual([{ as: "document", kind: "passport_scan" }]);
    expect(planStorage([passport()])).toEqual([{ as: "skip", reason: "passport_pdf_only" }]);
  });
  it("uses one photo only, and never a PDF as a photo", () => {
    const r = [reading("photo", { contentType: "image/jpeg" }), reading("photo", { name: "second.png" })];
    expect(planStorage(r)).toEqual([{ as: "photo" }, { as: "skip", reason: "second_photo" }]);
    expect(planStorage([reading("document", { contentType: "application/pdf" })], { 0: "photo" })).toEqual([{ as: "skip", reason: "photo_needs_image" }]);
  });
  it("lets the person correct the guess, or leave a file out", () => {
    const r = [reading("document"), reading("cv")];
    expect(planStorage(r, { 0: "diploma", 1: "skip" })).toEqual([{ as: "document", kind: "diploma" }, { as: "skip", reason: "user_skipped" }]);
    expect(planStorage(r, { 0: "auto" })[0]).toEqual({ as: "document", kind: "other" });
  });
});

describe("contacts", () => {
  it("cleans a typed e-mail address and a phone number written in any digits", () => {
    expect(cleanEmail("  Samir.BenAli@Example.COM ")).toBe("samir.benali@example.com");
    expect(cleanEmail("not an email")).toBeNull();
    expect(cleanPhone("+355 68 445 1527")).toBe("+355684451527");
    expect(cleanPhone("00216 20 123 456")).toBe("+21620123456");
    expect(cleanPhone("+٣٥٥ ٦٨ ٤٤٥ ١٥٢٧")).toBe("+355684451527");
    expect(cleanPhone("068 445 1527")).toBe("0684451527"); // local format: kept as typed, never guessed at
    expect(cleanPhone("12345")).toBeNull();
    expect(cleanPhone("call me")).toBeNull();
    expect(typedErrors({ ...emptyTyped(), email: "x", phone: "1" })).toEqual({ email: true, phone: true });
    expect(typedErrors(emptyTyped())).toEqual({});
  });

  it("selects what was typed (first one primary) and only OFFERS what a file contained", () => {
    const cv = reading("cv", { name: "cv.pdf", emails: ["other@example.com", "samir@example.com"], phones: ["+355684451527", "+21620123456"] });
    const plan = planContacts({ ...emptyTyped(), email: "samir@example.com", phone: "+355 68 445 1527", whatsappSame: true }, [cv]);
    expect(plan.map((c) => [c.kind, c.value, c.source, c.selected, c.isPrimary])).toEqual([
      ["email", "samir@example.com", "typed", true, true],
      ["phone", "+355684451527", "typed", true, true],
      ["whatsapp", "+355684451527", "typed", true, true],
      ["email", "other@example.com", "file", false, false],
      ["phone", "+21620123456", "file", false, false], // the file's copy of the typed number adds nothing
    ]);
  });
  it("offers nothing when there is nothing", () => { expect(planContacts(emptyTyped(), [])).toEqual([]); });
});

describe("videos", () => {
  it("are recognised so the screen can say they are not supported yet", () => {
    expect(isVideo({ type: "video/mp4", name: "a.mp4" })).toBe(true);
    expect(isVideo({ type: "", name: "WORK.MOV" })).toBe(true);
    expect(isVideo({ type: "application/pdf", name: "a.pdf" })).toBe(false);
  });
});
