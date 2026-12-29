import { describe, expect, it } from "@rstest/core";
import { CART_FILE_MAX_ROWS, decodeCartFile, parseCsv, toCsv } from "@/features/cart/cart-file";
import { cs } from "@/i18n/cs";

describe("cart CSV export", () => {
  it("writes a BOM, semicolons, CRLF, RFC 4180 quotes and a decimal comma", () => {
    const csv = toCsv(
      [
        {
          name: 'Šroub "A2"; nerez',
          quantity: 1250.5,
          sku: "10093300020008",
          unit: "ks",
          variantLabel: "M 2 x 8",
        },
        { name: "=HYPERLINK(1)", quantity: 3, sku: "-X", unit: "m" },
      ],
      cs.cart.file.header,
      "cs-CZ",
    );
    expect(csv.codePointAt(0)).toBe(0xfe_ff);
    const lines = csv.slice(1).split("\r\n");
    expect(lines).toHaveLength(4);
    expect(lines[3]).toBe("");
    expect(lines[1].split('""')).toHaveLength(3);
    expect(lines[1].split(";").at(-2)).toBe("1250,5");
    expect(
      lines[2]
        .split(";")
        .slice(0, 2)
        .map((cell) => cell[0]),
    ).toEqual(["'", "'"]);
    expect(parseCsv(csv)).toStrictEqual({
      invalid: [],
      rows: [
        { code: "10093300020008", quantity: 1250.5, row: 2 },
        { code: "-X", quantity: 3, row: 3 },
      ],
      truncated: false,
    });
  });

  it("reads its own export back", () => {
    const csv = toCsv(
      [
        { name: "Matice; M6", quantity: 0.25, sku: "ABC-1", unit: "kg" },
        { name: "Podložka", quantity: 2, sku: "-X", unit: "ks" },
      ],
      cs.cart.file.header,
      "cs-CZ",
    );
    expect(parseCsv(csv)).toStrictEqual({
      invalid: [],
      rows: [
        { code: "ABC-1", quantity: 0.25, row: 2 },
        { code: "-X", quantity: 2, row: 3 },
      ],
      truncated: false,
    });
  });
});

describe("cart CSV import", () => {
  it("keeps header-like SKUs and isolates quantities outside the import contract", () => {
    expect(parseCsv("SKU-001;0,25\n00012;0.0000001\n00012;1,75")).toStrictEqual({
      invalid: [{ code: "00012", row: 2 }],
      rows: [
        { code: "SKU-001", quantity: 0.25, row: 1 },
        { code: "00012", quantity: 1.75, row: 3 },
      ],
      truncated: false,
    });
  });

  it("reads headerless comma files with LF and quoted cells", () => {
    expect(parseCsv('A1,10\n"B,2","1 000"\n\nC3,x\n,5\n').rows).toStrictEqual([
      { code: "A1", quantity: 10, row: 1 },
      { code: "B,2", quantity: 1000, row: 2 },
    ]);
    expect(parseCsv("A1,10\nC3,x\n,5\n").invalid).toStrictEqual([
      { code: "C3", row: 2 },
      { code: "", row: 3 },
    ]);
  });

  it("finds named columns in any order and counts lines inside quotes", () => {
    const file = 'poznámka;Množství;KÓD\r\n"dva\r\nřádky";2,5;X1\r\n';
    expect(parseCsv(file).rows).toStrictEqual([{ code: "X1", quantity: 2.5, row: 2 }]);
    expect(parseCsv("sku\tqty\nY\t4\n").rows).toStrictEqual([{ code: "Y", quantity: 4, row: 2 }]);
  });

  it("decodes a windows-1250 file that Czech Excel saved, and UTF-8 as UTF-8", () => {
    const file = "kód;název;množství;jednotka\r\nA1;Šroub;100;ks\r\n";
    // The same text as Czech Excel saves it: windows-1250, one byte per letter.
    const cp1250 = Uint8Array.from(
      file,
      (char) => ({ á: 0xe1, í: 0xed, ó: 0xf3, Š: 0x8a, ž: 0x9e })[char] ?? char.codePointAt(0) ?? 0,
    );
    const decoded = decodeCartFile(cp1250);
    expect(decoded).toBe(file);
    expect(parseCsv(decoded)).toMatchObject({
      invalid: [],
      rows: [{ code: "A1", quantity: 100, row: 2 }],
    });
    expect(decodeCartFile(new TextEncoder().encode(`\uFEFF${file}`))).toBe(file);
  });

  it("reads at most the row cap", () => {
    const file = Array.from({ length: CART_FILE_MAX_ROWS + 1 }, (_, index) => `C${index};1`).join(
      "\n",
    );
    const parsed = parseCsv(file);
    expect(parsed.rows).toHaveLength(CART_FILE_MAX_ROWS);
    expect(parsed.truncated).toBe(true);
  });
});
