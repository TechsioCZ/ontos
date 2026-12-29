import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import type { Unzipped } from "fflate";
import type { CartLine } from "./cart-state";
import { XLSX_MAX_BYTES, XLSX_MAX_ROWS, cartFileItems } from "./cart-file";
import type { CartFileHeader, CartFileRecord } from "./cart-file";

/**
 * The cart as an XLSX workbook and an XLSX upload back as records. Only what the cart needs: one sheet, inline and
 * shared strings, numbers, default styles, and no formulas written or evaluated (a cached value is read as shown).
 * Loaded with a dynamic import, so the shopper's bundle carries fflate only on this path.
 */

/** Largest decompressed XML part read from an upload; a zip that expands further is refused as unreadable. */
const PART_MAX_BYTES = 16 * 1024 * 1024;

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const RELATIONSHIPS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006/relationships";

const CONTENT_TYPES = `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`;
const PACKAGE_RELS = `${XML_HEAD}<Relationships xmlns="${PACKAGE}"><Relationship Id="rId1" Type="${RELATIONSHIPS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
const WORKBOOK = `${XML_HEAD}<workbook xmlns="${MAIN}" xmlns:r="${RELATIONSHIPS}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`;
const WORKBOOK_RELS = `${XML_HEAD}<Relationships xmlns="${PACKAGE}"><Relationship Id="rId1" Type="${RELATIONSHIPS}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${RELATIONSHIPS}/styles" Target="styles.xml"/></Relationships>`;
const STYLES = `${XML_HEAD}<styleSheet xmlns="${MAIN}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs></styleSheet>`;

/** Characters XML 1.0 cannot carry are dropped; the markup characters are escaped. */
const xmlText = (value: string) =>
  value
    .replaceAll(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/** A sheet cell: text (always an inline string, so `=`, `+`, `-` or `@` stay text) or a number written as a number. */
type Cell = { text: string } | { number: number };

const cellXml = (value: Cell, reference: string) =>
  "number" in value
    ? `<c r="${reference}"><v>${value.number}</v></c>`
    : `<c r="${reference}" t="inlineStr"><is><t xml:space="preserve">${xmlText(value.text)}</t></is></c>`;

/** The export has four columns, A to D. */
const columnName = (index: number) => String.fromCodePoint(65 + index);

/** The cart as an XLSX workbook: a header row (code, name, quantity, unit), then one row per cart line. */
export const toXlsx = (
  lines: readonly Pick<CartLine, "name" | "quantity" | "sku" | "unit" | "variantLabel">[],
  header: CartFileHeader,
): Uint8Array<ArrayBuffer> => {
  const rows: Cell[][] = [
    [
      { text: header.code },
      { text: header.name },
      { text: header.quantity },
      { text: header.unit },
    ],
    ...cartFileItems(lines).map((item): Cell[] => [
      { text: item.code },
      { text: item.name },
      { number: item.quantity },
      { text: item.unit },
    ]),
  ];
  const sheetData = rows
    .map((values, index) => {
      const reference = index + 1;
      const cells = values.map((value, column) =>
        cellXml(value, `${columnName(column)}${reference}`),
      );
      return `<row r="${reference}">${cells.join("")}</row>`;
    })
    .join("");
  // A copy on a plain ArrayBuffer, which a Blob accepts as it is.
  return new Uint8Array(
    zipSync({
      "_rels/.rels": strToU8(PACKAGE_RELS),
      "[Content_Types].xml": strToU8(CONTENT_TYPES),
      "xl/_rels/workbook.xml.rels": strToU8(WORKBOOK_RELS),
      "xl/styles.xml": strToU8(STYLES),
      "xl/workbook.xml": strToU8(WORKBOOK),
      "xl/worksheets/sheet1.xml": strToU8(
        `${XML_HEAD}<worksheet xmlns="${MAIN}"><sheetData>${sheetData}</sheetData></worksheet>`,
      ),
    }),
  );
};

export type CartXlsxRefusal = "too-large" | "too-many-rows" | "unreadable";

export type CartXlsxRead =
  | { kind: "read"; records: CartFileRecord[] }
  | { kind: "refused"; reason: CartXlsxRefusal };

const partText = (parts: Unzipped, name: string) => {
  const part = parts[name];
  if (part === undefined) {
    throw new Error(`XLSX part is missing: ${name}`);
  }
  return strFromU8(part);
};

const xmlOf = (text: string) => {
  const document = new DOMParser().parseFromString(text, "application/xml");
  if (document.querySelectorAll("parsererror").length > 0) {
    throw new Error("XLSX XML is not well formed");
  }
  return document;
};

/** The first sheet's part, found through the workbook and its relationships (Excel may name parts freely). */
const firstSheetPath = (parts: Unzipped) => {
  const sheetId = xmlOf(partText(parts, "xl/workbook.xml"))
    .querySelector("sheet")
    ?.getAttributeNode("r:id")?.value;
  const target =
    [...xmlOf(partText(parts, "xl/_rels/workbook.xml.rels")).querySelectorAll("Relationship")]
      .find((relation) => relation.getAttributeNode("Id")?.value === sheetId)
      ?.getAttributeNode("Target")?.value ?? "";
  if (target === "") {
    throw new Error("XLSX has no first sheet");
  }
  return target.startsWith("/") ? target.slice(1) : `xl/${target}`;
};

/** Plain text of a string item: its text runs, never the phonetic guides (`rPh`) Excel keeps for Japanese text. */
const richText = (item: Element) => {
  let text = "";
  for (const child of item.children) {
    if (child.localName === "t") {
      text += child.textContent ?? "";
    } else if (child.localName === "r") {
      for (const run of child.children) {
        if (run.localName === "t") {
          text += run.textContent ?? "";
        }
      }
    }
  }
  return text;
};

const sharedStrings = (parts: Unzipped): string[] => {
  if (parts["xl/sharedStrings.xml"] === undefined) {
    return [];
  }
  return Array.from(
    xmlOf(partText(parts, "xl/sharedStrings.xml")).querySelectorAll("si"),
    richText,
  );
};

/** The column index of a cell reference such as `B7` (A = 0). */
const columnIndex = (reference: string) => {
  const letters = /^[A-Z]+/u.exec(reference)?.[0] ?? "";
  if (letters === "") {
    throw new Error("XLSX cell has no column");
  }
  let index = 0;
  for (const letter of letters) {
    index = index * 26 + (letter.codePointAt(0) ?? 0) - 64;
  }
  return index - 1;
};

/** A cell's value as text: a formula is read as its cached result, numbers as their plain value. */
const cellText = (element: Element, shared: readonly string[]) => {
  const value = element.querySelector("v")?.textContent ?? "";
  switch (element.getAttribute("t") ?? "n") {
    case "s": {
      const text = shared[Number(value)];
      if (text === undefined) {
        throw new Error("XLSX shared string index is out of range");
      }
      return text;
    }
    case "inlineStr": {
      const item = element.querySelector("is");
      return item === null ? "" : richText(item);
    }
    case "str":
    case "e":
    case "b": {
      return value;
    }
    default: {
      // Integer identifiers must not lose leading zeros or digits beyond JS safe precision.
      if (/^\d+$/u.test(value.trim())) {
        return value;
      }
      const number = Number(value);
      return value.trim() !== "" && Number.isFinite(number) ? String(number) : value;
    }
  }
};

const sheetRecords = (sheet: Document, shared: readonly string[]): CartFileRecord[] =>
  Array.from(sheet.querySelectorAll("row"), (row, index) => {
    const cells: (string | undefined)[] = [];
    for (const element of row.querySelectorAll("c")) {
      cells[columnIndex(element.getAttribute("r") ?? "")] = cellText(element, shared);
    }
    return {
      cells: Array.from(cells, (value) => value ?? ""),
      row: Number(row.getAttribute("r")) || index + 1,
    };
  });

/**
 * Reads the first sheet of an XLSX upload as records, for the same header detection and preview as the CSV import.
 * Refuses files over XLSX_MAX_BYTES or sheets over XLSX_MAX_ROWS; never evaluates formulas. Never throws.
 */
export const readCartXlsx = (bytes: Uint8Array): CartXlsxRead => {
  if (bytes.byteLength > XLSX_MAX_BYTES) {
    return { kind: "refused", reason: "too-large" };
  }
  try {
    const parts = unzipSync(bytes, {
      filter: (file) => file.name.startsWith("xl/") && file.originalSize <= PART_MAX_BYTES,
    });
    const sheet = xmlOf(partText(parts, firstSheetPath(parts)));
    if (sheet.querySelectorAll("row").length > XLSX_MAX_ROWS) {
      return { kind: "refused", reason: "too-many-rows" };
    }
    return { kind: "read", records: sheetRecords(sheet, sharedStrings(parts)) };
  } catch {
    return { kind: "refused", reason: "unreadable" };
  }
};
