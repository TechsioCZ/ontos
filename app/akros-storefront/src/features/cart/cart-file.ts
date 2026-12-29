import {
  MAX_STOREFRONT_CART_LINES,
  isStockQuantity,
} from "@app/merchandise-storefront-contracts/order-quantity";
import type { CartLine } from "./cart-state";

/** Largest number of data rows one imported file may carry; later rows are reported, not read. */
export const CART_FILE_MAX_ROWS = MAX_STOREFRONT_CART_LINES;

/** Largest XLSX upload in bytes; a bigger file is refused before it is opened. */
export const XLSX_MAX_BYTES = 2 * 1024 * 1024;

/** Largest number of sheet rows (header included) an XLSX upload may carry; a bigger sheet is refused. */
export const XLSX_MAX_ROWS = 5000;

/** AKROS exchanges a fixed order list. Other storefronts export a localized, descriptive cart. */
export type CartFileTemplate =
  | "akros"
  | {
      code: string;
      name: string;
      quantity: string;
      unit: string;
    };

export type CartFileLine = Pick<CartLine, "name" | "quantity" | "sku" | "unit" | "variantLabel">;
export type CartFileCell = { text: string } | { quantity: number };

/** Both writers share the same columns. Only sales quantities are numbers; even digit-only SKUs are text. */
export const cartFileRows = (
  lines: readonly CartFileLine[],
  template: CartFileTemplate,
): CartFileCell[][] => {
  if (template === "akros") {
    return [
      [{ text: "kód" }, { text: "počet" }],
      ...lines.map(({ quantity, sku }) => [{ text: sku }, { quantity }]),
    ];
  }
  return [
    [template.code, template.name, template.quantity, template.unit].map((text) => ({ text })),
    ...lines.map(({ name, quantity, sku, unit, variantLabel }) => [
      { text: sku },
      {
        text:
          variantLabel === undefined || variantLabel === "" ? name : `${name} – ${variantLabel}`,
      },
      { quantity },
      { text: unit },
    ]),
  ];
};

const formulaStart = /^[=+\-@\t\r]/u;

/** RFC 4180 cell; text a spreadsheet would run as a formula is kept as text. */
const csvCell = (value: string, text = false) => {
  const safe = text && formulaStart.test(value) ? `'${value}` : value;
  return /[";\r\n]/u.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

/** UTF-8 with BOM, semicolon-separated CRLF rows and quantities in the shopper's number format. */
export const toCsv = (
  lines: readonly CartFileLine[],
  template: CartFileTemplate,
  locale: string,
) => {
  const quantity = new Intl.NumberFormat(locale, { maximumFractionDigits: 6, useGrouping: false });
  const rows = cartFileRows(lines, template).map((row, index) =>
    row
      .map((cell) =>
        "quantity" in cell ? quantity.format(cell.quantity) : csvCell(cell.text, index > 0),
      )
      .join(";"),
  );
  return `\uFEFF${rows.join("\r\n")}\r\n`;
};

/** One data row of an imported file; `row` is the 1-based line of the file a spreadsheet shows. */
export interface CartFileRow {
  code: string;
  quantity: number;
  row: number;
}

export interface CartFileParse {
  /** Rows whose code is missing or whose quantity is not a positive number. */
  invalid: { code: string; row: number }[];
  rows: CartFileRow[];
  /** The file had more than CART_FILE_MAX_ROWS data rows; only the first ones were read. */
  truncated: boolean;
}

/** One line of an imported file: its cells in column order and the 1-based line a spreadsheet shows. */
export interface CartFileRecord {
  cells: string[];
  row: number;
}

/** RFC 4180 records with the given separator; quotes may hold separators, quotes and line breaks. */
const records = (text: string, separator: string) => {
  const result: CartFileRecord[] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  let row = 1;
  let start = 1;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        if (char === "\n") {
          row += 1;
        }
        cell += char;
      }
    } else if (char === '"' && cell === "") {
      quoted = true;
    } else if (char === separator) {
      cells.push(cell);
      cell = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") {
        index += 1;
      }
      cells.push(cell);
      result.push({ cells, row: start });
      cells = [];
      cell = "";
      row += 1;
      start = row;
    } else {
      cell += char;
    }
  }
  if (cell !== "" || cells.length) {
    cells.push(cell);
    result.push({ cells, row: start });
  }
  return result;
};

/** `;` (Czech Excel) wins over a tab, a tab over `,`: a decimal comma never decides the separator. */
const separatorOf = (text: string) => {
  const first = text.split(/\r?\n/u).find((line) => line.trim() !== "") ?? "";
  if (first.includes(";")) {
    return ";";
  }
  return first.includes("\t") ? "\t" : ",";
};

const fold = (value: string) =>
  value
    .normalize("NFD")
    .replaceAll(/\p{M}/gu, "")
    .toLowerCase()
    .replaceAll(/[^a-z]/gu, "");
const codeTitles = new Set(["kod", "code", "sku", "katalogovecislo", "kodzbozi"]);
const quantityTitles = new Set(["mnozstvi", "mnozstvo", "quantity", "qty", "pocet", "ks"]);

/** `1 250,5`, `1250.5` and `12` read as numbers; anything else is not a quantity. */
const quantityOf = (value: string) => {
  const compact = value.replaceAll(/\s/gu, "").replace(",", ".");
  return /^\d+(?:\.\d+)?$/u.test(compact) ? Number(compact) : Number.NaN;
};

/**
 * Decodes an uploaded file: UTF-8 when the bytes are valid UTF-8 (our export, modern tools), otherwise windows-1250,
 * the encoding Czech and Slovak Excel ("CSV (oddělený středníkem)") and ABRA exports write by default.
 */
export const decodeCartFile = (bytes: ArrayBuffer | Uint8Array): string => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1250").decode(bytes);
  }
};

/** The same reading for any format that yields records (CSV text, XLSX sheet): blank lines are skipped. */
export const parseCartRecords = (lines: readonly CartFileRecord[]): CartFileParse => {
  const all = lines.filter((record) => record.cells.some((value) => value.trim() !== ""));
  const titles = (all[0]?.cells ?? []).map(fold);
  const codeColumn = titles.findIndex((title) => codeTitles.has(title));
  const quantityColumn = titles.findIndex((title) => quantityTitles.has(title));
  const headed = codeColumn !== -1 && quantityColumn !== -1;
  const data = headed ? all.slice(1) : all;
  const code = headed ? codeColumn : 0;
  const quantity = headed ? quantityColumn : 1;
  const result: CartFileParse = {
    invalid: [],
    rows: [],
    truncated: data.length > CART_FILE_MAX_ROWS,
  };
  for (const record of data.slice(0, CART_FILE_MAX_ROWS)) {
    const entry = {
      // An exported code the spreadsheet guard prefixed (`'-X`) reads back as the code.
      code: (record.cells[code] ?? "").trim().replace(/^'(?=[=+\-@\t\r])/u, ""),
      quantity: quantityOf(record.cells[quantity] ?? ""),
      row: record.row,
    };
    if (
      entry.code === "" ||
      entry.code.length > 64 ||
      entry.quantity <= 0 ||
      !isStockQuantity(entry.quantity)
    ) {
      result.invalid.push({ code: entry.code, row: entry.row });
    } else {
      result.rows.push(entry);
    }
  }
  return result;
};

/**
 * Reads an order list: a code column and a quantity column. A header row is optional and may name the columns in
 * Czech, Slovak or English (an exported cart reads back as is); without one, the code is the first column and the
 * quantity the second. Dependency-free; accepts a BOM, CRLF or LF, quotes, `;`/tab/`,` and a decimal comma.
 */
export const parseCsv = (text: string): CartFileParse => {
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  return parseCartRecords(records(body, separatorOf(body)));
};
