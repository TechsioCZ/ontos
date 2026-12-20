import { expect, it } from 'effect-rstest';
import { statisticsCsv } from '../../src/statistics/statistics-csv.ts';

const headers = ['group', 'value'] as const;
const rowsOf = (csv: string) => {
  expect(csv.codePointAt(0)).toBe(0xfe_ff);
  return csv
    .slice(1)
    .split('\r\n')
    .map((row) => {
      const cells = /^"(?<group>(?:[^"]|"")*)";"(?<value>(?:[^"]|"")*)"$/u.exec(row)?.groups;
      if (!cells) {
        return expect.unreachable('Expected two quoted CSV cells');
      }
      return [cells['group']?.replaceAll('""', '"'), cells['value']?.replaceAll('""', '"')];
    });
};

it('exports the display field rather than the stage key and converts minor units', () => {
  const series = [
    { key: 'LEAD', label: 'A', value: 10_000 },
    { key: 'QUALIFIED', label: 'B', value: 20_000 },
  ];
  const [header, ...rows] = rowsOf(statisticsCsv(series, 'CZK', headers));
  expect(header).toEqual(headers);
  expect(rows.map(([group, value]) => ({ group, value: Number(value?.match(/^\d+/u)?.[0]) }))).toEqual(
    series.map(({ label, value }) => ({ group: label, value: value / 100 })),
  );
});

it('keeps delimiters and line breaks in one cell and neutralizes formulas', () => {
  const label = '=HYPERLINK("url");\nrow';
  const rows = rowsOf(statisticsCsv([{ key: 'x', label, value: 3 }], 'count', headers));
  expect(rows).toEqual([headers, [`'${label}`, String(3)]]);
});
