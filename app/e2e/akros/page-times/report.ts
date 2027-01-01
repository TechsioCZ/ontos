import { appendFileSync } from 'node:fs';
import path from 'node:path';
import type { FinishedRun, Reporter } from 'e2e';
import { readSamples } from './store.ts';
import type { Audience, ImportState, Row } from './verdict.ts';
import {
  asksDocumentEnd,
  AUDIENCES,
  importState,
  LIMIT_MS,
  missOf,
  PAGE_LABELS,
  rowsOf,
  seconds,
  tooSlow,
} from './verdict.ts';

/** Marks the tests whose only question is the time, so that their result is never mixed with the functional one. */
export const TIME_TAG = 'page-time';

export interface Summary {
  functional: { passed: number; failed: number };
  importRunning: ImportState;
  /** Rows of the measured audiences only. */
  rows: Row[];
  unmeasured: Audience[];
}

const MARKS: Record<Row['verdict'], string> = {
  ok: 'ok',
  outlier: '⚠️ single visit above 2 s',
  slow: '🔴 ABOVE 2 s',
  missing: '🔴 NOT MEASURED',
};

export function headlines({ functional, importRunning, rows, unmeasured }: Summary): string[] {
  const slow = tooSlow(rows).length;
  const outliers = rows.filter(({ verdict }) => verdict === 'outlier').length;
  const times =
    rows.length === 0
      ? 'NOT MEASURED'
      : `${slow === 0 ? 'PASS' : 'FAIL'}: ${slow} of ${rows.length} above ${LIMIT_MS / 1000} s or not measured` +
        (outliers === 0 ? '' : `, ${outliers} more with a single slow visit`);
  return [
    `Functional result: ${functional.failed === 0 ? 'PASS' : 'FAIL'}: ${functional.passed} passed, ${functional.failed} failed`,
    `Page times: ${times}`,
    `Import running: ${importRunning}`,
    ...unmeasured.map((audience) => `${AUDIENCES[audience].label}: not measured in this run`),
  ];
}

const HEADER = ['Customer', 'Page', 'Layout', 'Visit', 'Shown after', 'Each visit', 'First byte', 'Requests', 'Result'];

const cellsOf = (row: Row): string[] => [
  AUDIENCES[row.audience].label,
  PAGE_LABELS[row.page],
  row.layout,
  row.visit,
  row.verdict === 'missing' ? '–' : seconds(row.medianMs),
  row.samples
    .map((sample) => {
      const miss = missOf(sample);
      return `${seconds(sample.shownMs)}${sample.openedFirst ? '*' : ''}${miss === '' ? '' : ` (${miss})`}`;
    })
    .join(' / ') || '–',
  row.firstByteMs === null ? '–' : seconds(row.firstByteMs),
  row.verdict === 'missing' ? '–' : String(row.requests),
  MARKS[row.verdict],
];

const NOTE =
  'Shown after: the middle value of the visits, from the start of the navigation until the content stayed on screen. ' +
  'First visit: empty browser cache. * this layout opened the page before the other one in that round.';

const DOCUMENT_HEADER = ['Customer', 'Page', 'Layout', 'Visit', 'First byte', 'Document response end', 'First visible'];
const DOCUMENT_NOTE =
  'Visits in the order they were made, each from the start of its own navigation. The three times stand on their ' +
  'own: they do not say which answer brought the prices, nor what took the time. Unfinished: the response was still ' +
  'arriving when the visit was read.';
const eachOf = (times: readonly (number | null)[], absent: string): string =>
  times.map((ms) => (ms === null ? absent : seconds(ms))).join(' / ');

/** The plain times of the visits that ask for them. They never touch a verdict. */
const documentLines = (rows: readonly Row[]): string[] => {
  const timed = rows.filter((row) => asksDocumentEnd(row) && row.samples.length > 0);
  if (timed.length === 0) {
    return [];
  }
  const cells = timed.map(({ audience, layout, page, samples, visit }) => [
    AUDIENCES[audience].label,
    PAGE_LABELS[page],
    layout,
    visit,
    eachOf(
      samples.map(({ firstByteMs }) => firstByteMs),
      'unknown',
    ),
    samples
      .map(({ documentEndMs, documentUnfinished }) =>
        documentUnfinished ? 'unfinished' : eachOf([documentEndMs ?? null], 'unknown'),
      )
      .join(' / '),
    eachOf(
      samples.map(({ shownMs }) => shownMs),
      'not shown',
    ),
  ]);
  const table = [DOCUMENT_HEADER, DOCUMENT_HEADER.map(() => '---'), ...cells];
  return ['### Document times', '', ...table.map((line) => `| ${line.join(' | ')} |`), '', DOCUMENT_NOTE, ''];
};

export const markdownOf = (summary: Summary): string =>
  [
    '## AKROS regression suite',
    '',
    ...headlines(summary).map((line) => `- **${line}**`),
    '',
    ...(summary.rows.length === 0
      ? []
      : [HEADER, HEADER.map(() => '---'), ...summary.rows.map(cellsOf)].map((cells) => `| ${cells.join(' | ')} |`)),
    '',
    NOTE,
    '',
    ...documentLines(summary.rows),
  ].join('\n');

const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export const htmlOf = (summary: Summary): string => `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>AKROS page times</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;margin:24px;color:#1a1a1a;background:#fff}
table{border-collapse:collapse}th,td{padding:6px 12px;border-bottom:1px solid #ddd;text-align:left;white-space:nowrap}
.slow td,.missing td{background:#fde2e1;font-weight:600}.outlier td{background:#fff3cd}
</style>
<h1>AKROS page times</h1>
<ul>${headlines(summary)
  .map((line) => `<li><strong>${escape(line)}</strong></li>`)
  .join('')}</ul>
<table><thead><tr>${HEADER.map((cell) => `<th>${cell}</th>`).join('')}</tr></thead><tbody>
${summary.rows
  .map(
    (row) =>
      `<tr class="${row.verdict}">${cellsOf(row)
        .map((cell) => `<td>${escape(cell)}</td>`)
        .join('')}</tr>`,
  )
  .join('\n')}
</tbody></table><p>${NOTE}</p></html>
`;

/** Undefined when the run was not asked for page times, such as a single test file or the acceptance probes. */
function summaryOf(run: FinishedRun): Summary | undefined {
  const { errors, results } = run.report.run;
  const selected = results.filter((result) => result.selected);
  if (!selected.some(({ tags }) => tags.includes(TIME_TAG))) return undefined;
  const functional = selected.filter(({ tags }) => !tags.includes(TIME_TAG));
  const audiences = Object.keys(AUDIENCES) as Audience[];
  const measured = audiences.map((audience) => ({ audience, samples: readSamples(run.outputDir, audience) }));
  return {
    functional: {
      passed: functional.filter(({ status }) => status === 'passed').length,
      failed: functional.filter(({ status }) => status !== 'passed' && status !== 'skipped').length + errors.length,
    },
    importRunning: importState(process.env.AKROS_IMPORT_RUNNING),
    rows: measured.flatMap(({ audience, samples }) => (samples.length === 0 ? [] : rowsOf(audience, samples))),
    unmeasured: measured.flatMap(({ audience, samples }) => (samples.length === 0 ? [audience] : [])),
  };
}

/** The table beside the HTML report, on the page of the GitHub run and at the end of the log. */
export const pageTimesReporter = (): Reporter => ({
  name: 'page-times',
  reportFiles: (run) => {
    const summary = summaryOf(run);
    const file = path.join(run.outputDir, 'results', 'page-times.html');
    return summary ? [{ path: file, content: htmlOf(summary), label: 'Page times' }] : [];
  },
  onRunFinished: async (run) => {
    const summary = summaryOf(run);
    const file = process.env.GITHUB_STEP_SUMMARY;
    if (summary && file) appendFileSync(file, markdownOf(summary));
  },
  onSummary: (_rows, run) => {
    const summary = summaryOf(run);
    if (!summary) return;
    console.log(`\n${markdownOf(summary)}`);
    if (process.env.GITHUB_ACTIONS === 'true' && tooSlow(summary.rows).length > 0)
      console.log(`::error title=AKROS pages above ${LIMIT_MS / 1000} s::${headlines(summary)[1]}`);
  },
});
