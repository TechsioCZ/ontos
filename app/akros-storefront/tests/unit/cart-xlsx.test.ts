import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "@rstest/core";
import { XLSX_MAX_BYTES, XLSX_MAX_ROWS, parseCartRecords } from "@/features/cart/cart-file";
import { readCartXlsx, toXlsx } from "@/features/cart/cart-xlsx";
import { cs } from "@/i18n/cs";

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const RELATIONSHIPS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/** A workbook whose first sheet is `sheet` (rows as XML) and whose strings are `shared` (si items as XML). */
const workbook = (sheet: string, shared?: string) => {
  const parts = {
    "xl/_rels/workbook.xml.rels": strToU8(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId3" Type="${RELATIONSHIPS}/worksheet" Target="/xl/worksheets/sheet7.xml"/></Relationships>`,
    ),
    "xl/workbook.xml": strToU8(
      `<workbook xmlns="${MAIN}" xmlns:r="${RELATIONSHIPS}"><sheets><sheet name="List1" sheetId="1" r:id="rId3"/></sheets></workbook>`,
    ),
    "xl/worksheets/sheet7.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${MAIN}"><sheetData>${sheet}</sheetData></worksheet>`,
    ),
  };
  if (shared === undefined) {
    return zipSync(parts);
  }
  return zipSync({
    ...parts,
    "xl/sharedStrings.xml": strToU8(`<sst xmlns="${MAIN}">${shared}</sst>`),
  });
};

const { header } = cs.cart.file;

describe("cart XLSX export and import", () => {
  it("reads back the rows it wrote, with numbers as numbers", () => {
    const bytes = toXlsx(
      [
        {
          name: 'Šroub "A2"; nerez',
          quantity: 1250.5,
          sku: "10093300020008",
          unit: "ks",
          variantLabel: "M 2 x 8",
        },
        { name: "Podložka", quantity: 3, sku: "ABC-1", unit: "m" },
      ],
      header,
    );

    const read = readCartXlsx(bytes);
    if (read.kind !== "read") {
      throw new Error("the export should read back");
    }
    expect(read.records[0].cells).toStrictEqual([
      header.code,
      header.name,
      header.quantity,
      header.unit,
    ]);
    expect(parseCartRecords(read.records)).toStrictEqual({
      invalid: [],
      rows: [
        { code: "10093300020008", quantity: 1250.5, row: 2 },
        { code: "ABC-1", quantity: 3, row: 3 },
      ],
      truncated: false,
    });
  });

  it("preserves numeric SKU digits, decimal sales units and sparse row numbers", () => {
    const read = readCartXlsx(
      workbook(
        '<row r="7"><c r="A7"><v>00012345678901234567</v></c><c r="B7"><v>1.25</v></c></row>',
      ),
    );
    expect(read.kind === "read" && parseCartRecords(read.records).rows).toStrictEqual([
      { code: "00012345678901234567", quantity: 1.25, row: 7 },
    ]);
  });

  it("keeps formula-looking text as text, in the export and on import", () => {
    const bytes = toXlsx([{ name: "=HYPERLINK(1)", quantity: 2, sku: "-X", unit: "@ks" }], header);
    const sheet = strFromU8(unzipSync(bytes)["xl/worksheets/sheet1.xml"]);
    const document = new DOMParser().parseFromString(sheet, "application/xml");
    expect(document.getElementsByTagNameNS(MAIN, "f")).toHaveLength(0);
    expect(document.getElementsByTagNameNS(MAIN, "c")).toHaveLength(8);
    const read = readCartXlsx(bytes);
    expect(read.kind === "read" && read.records[1].cells).toStrictEqual([
      "-X",
      "=HYPERLINK(1)",
      "2",
      "@ks",
    ]);
    const formulaInput = workbook(
      '<row r="1"><c r="A1" t="inlineStr"><is><t>=1+1</t></is></c><c r="B1"><v>4</v></c></row>',
    );
    expect(readCartXlsx(formulaInput)).toStrictEqual({
      kind: "read",
      records: [{ cells: ["=1+1", "4"], row: 1 }],
    });
  });

  it("reads an Excel-like sheet with shared strings, rich text, gaps and a formula's cached value", () => {
    const shared = [
      "<si><t>kód</t></si>",
      "<si><r><t>Množ</t></r><r><t>ství</t></r></si>",
      "<si><t>A1</t></si>",
      '<si><r><t>B</t></r><r><t>-2</t></r><rPh sb="0" eb="1"><t>ruby</t></rPh></si>',
    ].join("");
    const bytes = workbook(
      [
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>',
        '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>12</v></c></row>',
        '<row r="3"><c r="A3" t="s"><v>3</v></c><c r="C3"><f>2*3</f><v>6</v></c></row>',
        '<row r="4"></row>',
      ].join(""),
      shared,
    );
    const read = readCartXlsx(bytes);
    expect(read).toStrictEqual({
      kind: "read",
      records: [
        { cells: ["kód", "", "Množství"], row: 1 },
        { cells: ["A1", "", "12"], row: 2 },
        { cells: ["B-2", "", "6"], row: 3 },
        { cells: [], row: 4 },
      ],
    });
    if (read.kind !== "read") {
      throw new Error("the Excel-like sheet should read");
    }
    expect(parseCartRecords(read.records)).toStrictEqual({
      invalid: [],
      rows: [
        { code: "A1", quantity: 12, row: 2 },
        { code: "B-2", quantity: 6, row: 3 },
      ],
      truncated: false,
    });
  });

  it("refuses a file over 2 MB before it is opened", () => {
    expect(readCartXlsx(new Uint8Array(XLSX_MAX_BYTES + 1))).toStrictEqual({
      kind: "refused",
      reason: "too-large",
    });
  });

  it("refuses a sheet over 5 000 rows", () => {
    const rows = Array.from(
      { length: XLSX_MAX_ROWS + 1 },
      (_, index) => `<row r="${index + 1}"><c r="A${index + 1}"><v>${index}</v></c></row>`,
    ).join("");
    expect(readCartXlsx(workbook(rows))).toStrictEqual({
      kind: "refused",
      reason: "too-many-rows",
    });
  });

  it("refuses a file that is not an XLSX workbook", () => {
    expect(readCartXlsx(strToU8("A1;10\r\n"))).toStrictEqual({
      kind: "refused",
      reason: "unreadable",
    });
  });
});
