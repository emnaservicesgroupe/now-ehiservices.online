import JSZip from "jszip";
import type { ImageInfo } from "./image-info";

/** Fills the company's own "I-Form" Word template (apps/api/src/assets/i-form-template.docx) with a candidate's data.
 *  Only what we actually hold is written: items the template asks for but we have no data for stay EMPTY (nothing is invented).
 *  Rows are located by their printed label, so a template edit that moves rows cannot silently put data in the wrong box. */

export type IFormData = {
  givenNames: string;
  familyName: string;
  fatherName: string | null;
  motherName: string | null;
  age: number | null;
  photo: (ImageInfo & { bytes: Buffer }) | null;
  /** Everything else the CRM holds that an I-Form needs, written below the template's own table. `null` means "we do not have it": the form then says so in red. */
  extra?: { label: string; value: string | null; note?: string }[];
};

/** Box the passport photo is fitted into (aspect ratio is always preserved). The template says "47 mm x 36 mm"; portrait is the
 *  usual passport-photo orientation. Owner to confirm (docs/10) — change these two numbers if landscape is wanted. */
export const PHOTO_BOX_MM = { width: 36, height: 47 } as const;
const EMU_PER_MM = 36_000;

const FONT = '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>';
// Characters XML 1.0 cannot carry at all (a pasted control character would corrupt the whole document).
const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;
export const xmlEscape = (s: string) =>
  s.replace(INVALID_XML, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

const textRun = (s: string, bold = false) =>
  `<w:r><w:rPr>${FONT}${bold ? "<w:b/>" : ""}</w:rPr><w:t xml:space="preserve">${xmlEscape(s)}</w:t></w:r>`;

/** Printed at the very top of every filled form. Remove it only when the owner supplies the official blank form and approves. */
export const DRAFT_BANNER = "DRAFT – NOT OFFICIAL FORM";
const draftBanner = () =>
  `<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="120"/></w:pPr><w:r><w:rPr>${FONT}<w:b/><w:color w:val="B91C1C"/><w:sz w:val="28"/></w:rPr>` +
  `<w:t xml:space="preserve">${xmlEscape(DRAFT_BANNER)}</w:t></w:r></w:p>`;

const REL_ID = "rIdGbPhoto";

function pictureRun(photo: NonNullable<IFormData["photo"]>, fileName: string): string {
  const scale = Math.min(PHOTO_BOX_MM.width / photo.width, PHOTO_BOX_MM.height / photo.height);
  const cx = Math.max(1, Math.round(photo.width * scale * EMU_PER_MM));
  const cy = Math.max(1, Math.round(photo.height * scale * EMU_PER_MM));
  return (
    `<w:r><w:drawing>` +
    `<wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">` +
    `<wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="9001" name="Candidate photo" descr="Candidate photo"/>` +
    `<wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr>` +
    `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:nvPicPr><pic:cNvPr id="0" name="${fileName}"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="${REL_ID}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
    `</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`
  );
}

const cellText = (xml: string) => [...xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]).join("");

/** Replace the (empty) paragraph of a row's LAST cell. Refuses to overwrite anything that is not empty. */
function fillAnswerCell(row: string, paragraphContent: string, extraParagraph = ""): string {
  const at = row.lastIndexOf("<w:tc>");
  if (at < 0) throw new Error("I-Form template: row has no cells");
  const cell = row.slice(at);
  const empty = /(<\/w:pPr>)(<\/w:p>)/.exec(cell);
  if (!empty || cellText(cell).trim() !== "") throw new Error("I-Form template: answer cell is not empty");
  const filled = cell.slice(0, empty.index) + empty[1] + paragraphContent + empty[2] + extraParagraph + cell.slice(empty.index + empty[0].length);
  return row.slice(0, at) + filled;
}

type Target = "name" | "photo" | "father" | "mother";
const LABELS: Array<[Target, RegExp]> = [
  ["name", /^name\s*\/\s*surname/i],
  ["photo", /passport copy[\s\S]*photo/i],
  ["father", /^fathers?\W*s?\s*name/i],
  ["mother", /^mothers?\W*s?\s*name/i],
];

/** The words printed where the CRM holds nothing. Never a guess, never a blank that looks like "none". */
export const MISSING_TEXT = "Missing / Required";
export const PHOTO_SIZE_NOTE =
  "Photo size: the template text says 47 mm x 36 mm and this form fits the photo into a 36 mm wide x 47 mm high portrait box; other sources mention 35 x 45 mm. Confirm the size the authority requires before submitting.";

const para = (runs: string, after = 60) => `<w:p><w:pPr><w:spacing w:after="${after}"/></w:pPr>${runs}</w:p>`;
const colored = (s: string, color: string, bold = false) =>
  `<w:r><w:rPr>${FONT}${bold ? "<w:b/>" : ""}<w:color w:val="${color}"/></w:rPr><w:t xml:space="preserve">${xmlEscape(s)}</w:t></w:r>`;
const BORDER = (side: string) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="808080"/>`;
const cell = (w: number, inner: string) => `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/></w:tcPr>${inner}</w:tc>`;

function supplementaryXml(extra: NonNullable<IFormData["extra"]>): string {
  const rows = extra.map((e) => {
    const value = e.value === null || e.value.trim() === ""
      ? para(colored(MISSING_TEXT, "B91C1C", true))
      : e.value.split("\n").map((line) => para(textRun(line))).join("");
    const note = e.note ? para(colored(e.note, "555555")) : "";
    return `<w:tr>${cell(3200, para(textRun(e.label, true)))}${cell(5800, value + note)}</w:tr>`;
  }).join("");
  return (
    para(colored("Supplementary information from the CRM", "000000", true), 120) +
    para(colored("Not part of the template above. Items shown in red are not recorded and must be obtained from the applicant. Nothing here is guessed.", "555555")) +
    `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map(BORDER).join("")}</w:tblBorders></w:tblPr>` +
    `<w:tblGrid><w:gridCol w:w="3200"/><w:gridCol w:w="5800"/></w:tblGrid>${rows}</w:tbl>` +
    para(colored(PHOTO_SIZE_NOTE, "555555"), 0)
  );
}

/** `official: true` is set only for a template version the owner has marked as the official blank form (migration 0047); only then is the draft line left off. */
export async function buildIForm(template: Buffer, d: IFormData, opts: { official?: boolean } = {}): Promise<Buffer> {
  const zip = await JSZip.loadAsync(template);
  const docFile = zip.file("word/document.xml");
  if (!docFile) throw new Error("I-Form template: word/document.xml missing");
  const xml = await docFile.async("string");

  const rows = [...xml.matchAll(/<w:tr[ >][\s\S]*?<\/w:tr>/g)];
  const seen = new Set<Target>();
  let out = xml;
  for (const m of rows) {
    const row = m[0];
    // The label sits in the second cell; the first cell is just the item number.
    const cells = row.split("<w:tc>").slice(1);
    const labelText = cellText(cells[1] ?? "").trim();
    const hit = LABELS.find(([, re]) => re.test(labelText));
    if (!hit) continue;
    const [target] = hit;
    if (seen.has(target)) throw new Error(`I-Form template: label for "${target}" appears twice`);
    seen.add(target);
    let filled = row;
    if (target === "name") filled = fillAnswerCell(row, textRun(`${d.givenNames} ${d.familyName}`.trim()));
    if (target === "father" && d.fatherName) filled = fillAnswerCell(row, textRun(d.fatherName));
    if (target === "mother" && d.motherName) filled = fillAnswerCell(row, textRun(d.motherName));
    if (target === "photo" && (d.photo || d.age !== null)) {
      const ext = d.photo?.contentType === "image/png" ? "png" : "jpg";
      const pic = d.photo ? pictureRun(d.photo, `candidate-photo.${ext}`) : "";
      const age = d.age !== null
        ? `<w:p><w:pPr><w:spacing w:line="360" w:lineRule="auto"/></w:pPr>${textRun("Age: ", true)}${textRun(String(d.age))}</w:p>`
        : "";
      filled = d.photo ? fillAnswerCell(row, pic, age) : fillAnswerCell(row, "", age);
    }
    out = out.replace(row, () => filled); // function form: a name containing "$&" or "$1" must stay literal text
  }
  for (const [t] of LABELS) if (!seen.has(t)) throw new Error(`I-Form template: row for "${t}" not found`);
  // The owner asked for every filled form to say it is a draft until the official blank form is supplied (docs/10 D-44).
  if (!out.includes("<w:body>")) throw new Error("I-Form template: document body not found");
  out = out.replace("<w:body>", () => `<w:body>${opts.official === true ? "" : draftBanner()}`);
  if (d.extra && d.extra.length > 0) {
    const at = out.lastIndexOf("<w:sectPr");
    const block = para("", 120) + supplementaryXml(d.extra) + para("", 0);   // a paragraph after a table is required by Word
    out = at >= 0 ? out.slice(0, at) + block + out.slice(at) : out.replace("</w:body>", () => `${block}</w:body>`);
  }
  zip.file("word/document.xml", out);

  if (d.photo) {
    const ext = d.photo.contentType === "image/png" ? "png" : "jpg";
    zip.file(`word/media/gb-photo.${ext}`, d.photo.bytes);
    const relsFile = zip.file("word/_rels/document.xml.rels");
    if (!relsFile) throw new Error("I-Form template: document relationships missing");
    const rels = await relsFile.async("string");
    zip.file("word/_rels/document.xml.rels", rels.replace(
      "</Relationships>",
      `<Relationship Id="${REL_ID}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/gb-photo.${ext}"/></Relationships>`,
    ));
    const ctFile = zip.file("[Content_Types].xml");
    if (!ctFile) throw new Error("I-Form template: content types missing");
    let ct = await ctFile.async("string");
    const mime = d.photo.contentType;
    if (!new RegExp(`Extension="${ext}"`, "i").test(ct)) ct = ct.replace("<Default ", `<Default Extension="${ext}" ContentType="${mime}"/><Default `);
    zip.file("[Content_Types].xml", ct);
  }
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
