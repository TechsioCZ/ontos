import type { ContractRow } from '../../src/owners/contract-matrix.ts';

/*
 * How a row of the owner contract matrix reads as cells, used to check that the table of `CHANNEL_PUBLICATION_GAPS.md`
 * is exactly the data in `src/owners/contract-matrix.ts`.
 */

const ADAPTER_TEXT = {
  GOVERNED_ADAPTER_BOUND: 'Governed owner adapter, bound in production (`src/owners/composition.ts`)',
  UNAVAILABLE_NAMING_OWNER: 'Unavailable port, `CAPABILITY_MISSING`',
} as const;

const code = (text: string): string => `\`${text}\``;

/** The cells of one row, with the key first so a row is found by it. */
export const matrixCells = (row: ContractRow): readonly string[] => [
  `${code(row.key)}: ${row.input}`,
  row.operation,
  row.version,
  row.caller,
  row.completeness,
  row.invalidation,
  row.missingContract,
  row.ownerIssue,
  `${row.ports.map(code).join(', ')}: ${ADAPTER_TEXT[row.adapter]}`,
];

/** The cells of every data row of a markdown table, trimmed, so the formatter's column padding does not matter. */
export const parseMarkdownTable = (table: string): readonly (readonly string[])[] =>
  table
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .slice(2)
    .map((line) =>
      line
        .slice(1, line.lastIndexOf('|'))
        .split(/(?<!\\)\|/u)
        .map((cell) => cell.trim().replaceAll(String.raw`\|`, '|')),
    );
