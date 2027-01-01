import { appendFileSync } from 'node:fs';
import path from 'node:path';
import type { FinishedRun, Reporter } from 'e2e';
import type { Answers } from './clock.ts';
import { readSamples } from './store.ts';
import type { Audience, ImportState, Row, Sample } from './verdict.ts';
import {
  asksDocumentEnd,
  asksParts,
  AUDIENCES,
  importState,
  LIMIT_MS,
  missOf,
  PAGE_LABELS,
  roundsOf,
  rowsOf,
  seconds,
} from './verdict.ts';

/** Marks the page measurement coverage checks, so that their result is never mixed with the functional one. */
export const TIME_TAG = 'page-time';

export interface Summary {
  functional: { passed: number; failed: number };
  importRunning: ImportState;
  /** How often every page should have been opened. */
  rounds: number;
  /** Rows of the measured audiences only. */
  rows: Row[];
  unmeasured: Audience[];
}

const MARKS: Record<Row['verdict'], string> = {
  ok: 'ok',
  outlier: '⚠️ single visit above 2 s',
  slow: '⚠️ ABOVE 2 s',
  'not-shown': '🔴 NOT SHOWN',
  missing: '🔴 NOT MEASURED',
};

/** A run that was cut short: its rows may rest on fewer visits than the rule asks for. Silent about a complete one. */
const coverageOf = (rows: readonly Row[], rounds: number): string[] =>
  [...new Set(rows.map(({ audience }) => audience))].flatMap((audience) => {
    const own = rows.filter((row) => row.audience === audience);
    const made = own.reduce((sum, { samples }) => sum + samples.length, 0);
    const due = own.length * rounds;
    return made < due ? [`${AUDIENCES[audience].label}: only ${made} of ${due} visits measured`] : [];
  });

const pageTimes = (rows: readonly Row[]) => {
  const slow = rows.filter(({ verdict }) => verdict === 'slow').length;
  const outliers = rows.filter(({ verdict }) => verdict === 'outlier').length;
  const measured = slow + outliers + rows.filter(({ verdict }) => verdict === 'ok').length;
  const warning = slow + outliers > 0;
  const text =
    measured === 0
      ? 'NOT MEASURED'
      : `${warning ? 'WARNING' : 'OK'}: ${slow} of ${measured} medians above ${LIMIT_MS / 1000} s` +
        (outliers === 0 ? '' : `, ${outliers} more with a single slow visit`);
  return { warning, text };
};

export function headlines({ functional, importRunning, rounds, rows, unmeasured }: Summary): string[] {
  const missing = rows.filter(({ verdict }) => verdict === 'missing').length;
  const notShown = rows.filter(({ verdict }) => verdict === 'not-shown').length;
  return [
    `Functional result: ${functional.failed === 0 ? 'PASS' : 'FAIL'}: ${functional.passed} passed, ${functional.failed} failed`,
    `Page times: ${pageTimes(rows).text}`,
    ...(missing > 0 ? [`Page coverage: FAIL: ${missing} not measured`] : []),
    ...(notShown > 0 ? [`Page content: FAIL: ${notShown} not shown`] : []),
    `Import running: ${importRunning}`,
    ...coverageOf(rows, rounds),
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

const endOf = (ms: number | null): string => eachOf([ms], 'unknown');
const paintOf = ({ firstPaintMs = null }: Sample): string =>
  firstPaintMs === 'none' || firstPaintMs === 'unsupported' ? firstPaintMs : endOf(firstPaintMs);

/** One answer as its end, several as their number with the first and the last end. */
const answersOf = ({ ended, failed, firstMs, lastMs, unclear }: Answers): string => {
  let text = 'none listed';
  if (ended === 1) {
    text = endOf(firstMs);
  } else if (ended > 1) {
    text = `${ended}× ${endOf(firstMs)} to ${endOf(lastMs)}`;
  }
  return [text, ...(failed > 0 ? [`${failed} failed`] : []), ...(unclear > 0 ? [`${unclear} unclear`] : [])].join(', ');
};
const cartPart =
  (part: 'account' | 'carts' | 'checks') =>
  ({ cartAnswers = null }: Sample): string => {
    if (cartAnswers === null) {
      return 'unknown';
    }
    return cartAnswers === 'incomplete' ? 'incomplete' : answersOf(cartAnswers[part]);
  };

const cartStart =
  (part: 'account' | 'carts' | 'checks') =>
  ({ cartAnswers = null }: Sample): string => {
    if (cartAnswers === null) {
      return 'unknown';
    }
    return cartAnswers === 'incomplete' ? 'incomplete' : endOf(cartAnswers[part].startMs);
  };

const pricingPart =
  (part: 'endMs' | 'firstByteMs' | 'startMs') =>
  ({ pricingCall = null }: Sample): string => {
    if (pricingCall === null) {
      return 'unknown';
    }
    if (pricingCall === 'incomplete') {
      return pricingCall;
    }
    if (pricingCall.listed === 0) {
      return 'none listed';
    }
    if (pricingCall.listed > 1) {
      return `ambiguous, ${pricingCall.listed} listed`;
    }
    if (pricingCall.failed > 0) {
      return 'failed';
    }
    return pricingCall.unclear > 0 ? 'unclear' : endOf(pricingCall[part]);
  };

/** Only what the browser's own timing list proves. They never touch a verdict. */
const partLines = (
  title: string,
  rows: readonly Row[],
  parts: readonly (readonly [heading: string, part: (sample: Sample) => string])[],
  note: string,
) => {
  if (rows.length === 0) {
    return [];
  }
  const header = ['Customer', 'Layout', 'Visit', ...parts.map(([heading]) => heading), 'First visible'];
  const cells = rows.map(({ audience, layout, samples, visit }) => [
    AUDIENCES[audience].label,
    layout,
    visit,
    ...parts.map(([, part]) => samples.map(part).join(' / ')),
    eachOf(
      samples.map(({ shownMs }) => shownMs),
      'not shown',
    ),
  ]);
  const table = [header, header.map(() => '---'), ...cells];
  return [`### ${title}`, '', ...table.map((line) => `| ${line.join(' | ')} |`), '', note, ''];
};
const visitParts = (rows: readonly Row[]): string[] => {
  const asked = rows.filter((row) => asksParts(row) && row.samples.length > 0);
  return [
    ...partLines(
      'Home parts',
      asked.filter(({ page }) => page === 'home'),
      [['First paint', paintOf]],
      'First paint: the first text or picture of any kind, not the prices.',
    ),
    ...partLines(
      'Product parts',
      asked.filter(({ page }) => page === 'product'),
      [
        ['Price request start', pricingPart('startMs')],
        ['Reply first byte', pricingPart('firstByteMs')],
        ['Whole reply end', pricingPart('endMs')],
      ],
      "The page's own request for the signed-in prices. The recommended cards come in the same reply, so the price can " +
        'be visible earlier than its end. A request is listed only once its whole reply is over, so "none listed" does ' +
        'not say that none was sent, and one listed does not prove that only one was. Start to end is not the time the ' +
        'server took for the prices, and the first byte of the reply does not say that a price was in it.',
    ),
    ...partLines(
      'Cart parts',
      asked.filter(({ page }) => page === 'cart'),
      [
        ['Who is signed in, asked', cartStart('account')],
        ['Who is signed in', cartPart('account')],
        ['Carts and first totals, asked', cartStart('carts')],
        ['Carts and first totals', cartPart('carts')],
        ['Totals on their own, asked', cartStart('checks')],
        ['Totals on their own', cartPart('checks')],
      ],
      'The end of each answer. A request is listed only once it is over, so "none listed" does not say that none was ' +
        'sent, and one listed does not prove that only one was. Not the time the server took. The list has no methods: ' +
        'a second answer with carts can be a read or a save. Asked: when the page sent the request, only where exactly ' +
        'one is listed and it succeeded. Requests that overlap did not wait for each other to end; one sent after ' +
        'another ended may have waited for something else.',
    ),
  ];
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
    ...visitParts(summary.rows),
  ].join('\n');

const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export const htmlOf = (summary: Summary): string => `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>AKROS page times</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;margin:24px;color:#1a1a1a;background:#fff}
table{border-collapse:collapse}th,td{padding:6px 12px;border-bottom:1px solid #ddd;text-align:left;white-space:nowrap}
.not-shown td,.missing td{background:#fde2e1;font-weight:600}.slow td,.outlier td{background:#fff3cd}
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
    rounds: roundsOf(process.env.AKROS_PAGE_TIME_ROUNDS),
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
    const times = pageTimes(summary.rows);
    if (process.env.GITHUB_ACTIONS === 'true' && times.warning)
      console.log(`::warning title=AKROS pages above ${LIMIT_MS / 1000} s::${times.text}`);
  },
});
