import { DateTime, Option } from 'effect';
import { ProofRunIdSchema, check } from './report.mts';
import { RECEIPT_STEP } from './read-receipt.mts';
import { describe, expect, it } from 'effect-rstest';

import { CONTROL_STEP, HASHES_STEP, PAYLOADS_STEP, ROWS_STEP, judgeReadAudit } from './read-audit.mts';

/*
 * Core's read evidence of a proof run's window (#1676, #1709): the Search reads that carry a question write no row
 * (capture mode none), so zero PASSes only next to recorded Search staff reads of the same window; a kept row, payload
 * or input hash FAILs its own check; a missing, malformed or inconsistent line is BLOCKED.
 */

const runId = ProofRunIdSchema.make('c0d13f23-ec57-44f9-a10d-c43ddcaed4d9');
const tenant = 'ontos-demo';
const proof = {
  checks: [
    check('query-retention', RECEIPT_STEP, 'PASS', {
      fields: { questionAt: 20, runId, staffFrom: 0, staffUntil: 10, tenant },
      httpStatus: 200,
    }),
  ],
  finishedAt: DateTime.makeUnsafe(1000),
  mode: 'run',
  runId,
  startedAt: DateTime.makeUnsafe(0),
} as const;
const metadata = {
  from: DateTime.formatIso(proof.startedAt),
  ownerCapabilitiesAt: [0],
  tenant,
  until: DateTime.formatIso(proof.finishedAt),
};
const empty = { questionInputHashes: 0, questionPayloads: 0, questionRows: 0, recordedStaffReads: 1 };
const line = (counts: Readonly<Record<string, string | number | readonly number[]>>) =>
  Option.some(
    `inspect\tRead DEV durable work\t2026-12-20T04:00:00.0000000Z SEARCH_READ_AUDIT ${JSON.stringify(counts)}\n`,
  );
const counts = (questionRows: number, questionPayloads: number, questionInputHashes: number, recorded: number) =>
  line({ ...metadata, questionInputHashes, questionPayloads, questionRows, recordedStaffReads: recorded });
const verdicts = (log: Option.Option<string>) =>
  Object.fromEntries(judgeReadAudit(log, proof).map(({ step, verdict }) => [step, verdict]));

describe('Core read evidence of the Search reads that carry a question', () => {
  it('passes when the question reads kept nothing and Search staff reads were recorded in the window', () => {
    expect(verdicts(counts(0, 0, 0, 4))).toEqual({
      [CONTROL_STEP]: 'PASS',
      [HASHES_STEP]: 'PASS',
      [PAYLOADS_STEP]: 'PASS',
      [ROWS_STEP]: 'PASS',
    });
  });

  it('fails a metadata-only row of a question read: the declaration writes none', () => {
    expect(verdicts(counts(2, 0, 0, 4))).toEqual({
      [CONTROL_STEP]: 'PASS',
      [HASHES_STEP]: 'PASS',
      [PAYLOADS_STEP]: 'PASS',
      [ROWS_STEP]: 'FAIL',
    });
  });

  it('fails a kept payload and a kept input hash by name, even without the control', () => {
    expect(verdicts(counts(3, 1, 0, 0))).toEqual({
      [CONTROL_STEP]: 'BLOCKED',
      [HASHES_STEP]: 'BLOCKED',
      [PAYLOADS_STEP]: 'FAIL',
      [ROWS_STEP]: 'FAIL',
    });
    expect(verdicts(counts(3, 0, 2, 4))).toEqual({
      [CONTROL_STEP]: 'PASS',
      [HASHES_STEP]: 'FAIL',
      [PAYLOADS_STEP]: 'PASS',
      [ROWS_STEP]: 'FAIL',
    });
  });

  it('blocks zero question rows when no Search staff read was recorded in the window', () => {
    const checks = judgeReadAudit(counts(0, 0, 0, 0), proof);
    expect(checks.map(({ verdict }) => verdict)).toEqual(['BLOCKED', 'BLOCKED', 'BLOCKED', 'BLOCKED']);
    for (const judged of checks) {
      expect(judged.expected).toContain('search_read_from');
      expect(judged.expected).toContain('--inspect-log');
    }
  });

  it('blocks every check for a missing log, a missing line and a malformed or inconsistent line', () => {
    for (const log of [
      Option.none<string>(),
      Option.some('SEARCH_SETTINGS_AUDIT []\n'),
      Option.some('SEARCH_READ_AUDIT {"questionRows":0\n'),
      line({ questionInputHashes: 0, questionPayloads: 0, questionRows: 0 }),
      line({ questionInputHashes: 0, questionPayloads: 0, questionRows: 0, recordedStaffReads: 1, rows: 0 }),
      line({ questionInputHashes: 0, questionPayloads: 0, questionRows: 0, recordedStaffReads: '1' }),
      counts(0, 0, 0, -1),
      counts(1, 2, 0, 4),
    ]) {
      const checks = judgeReadAudit(log, proof);
      expect(checks.map(({ step, verdict }) => [step, verdict])).toEqual([
        [CONTROL_STEP, 'BLOCKED'],
        [ROWS_STEP, 'BLOCKED'],
        [PAYLOADS_STEP, 'BLOCKED'],
        [HASHES_STEP, 'BLOCKED'],
      ]);
      for (const judged of checks) {
        expect(judged.expected).toContain('zerops-dev.yml mode=inspect');
      }
    }
  });

  it('never lets a later clean marker erase retention', () => {
    const log = Option.all([counts(5, 5, 5, 0), counts(0, 0, 0, 1)]).pipe(Option.map((lines) => lines.join('')));
    expect(Object.values(verdicts(log))).toEqual(['BLOCKED', 'FAIL', 'FAIL', 'FAIL']);
    const clean = Option.getOrThrow(counts(0, 0, 0, 1));
    const retained = Option.getOrThrow(line({ questionInputHashes: 1, questionPayloads: 0, questionRows: 5 }));
    expect(Object.values(verdicts(Option.some(clean + retained)))).toEqual(['BLOCKED', 'FAIL', 'BLOCKED', 'FAIL']);
    for (const prefix of [clean, 'SEARCH_READ_AUDIT\n', 'SEARCH_READ_AUDIT invalid\n']) {
      expect(Object.values(verdicts(Option.some(prefix + clean)))).toEqual([
        'BLOCKED',
        'BLOCKED',
        'BLOCKED',
        'BLOCKED',
      ]);
    }
    expect(
      Object.values(
        verdicts(
          Option.some(
            `inspect\tRead DEV durable work\t2026-12-20T04:00:00.0000000Z echo 'SEARCH_READ_AUDIT {}'\r\n${clean}`,
          ),
        ),
      ),
    ).toEqual(['PASS', 'PASS', 'PASS', 'PASS']);
  });
});

it('blocks skipped, foreign, stale or unrelated reads and fails retention without metadata', () => {
  for (const report of [
    { ...proof, checks: [] },
    { ...proof, mode: 'dry-run' as const },
    { ...proof, runId: ProofRunIdSchema.make('72bcd003-fcd5-4676-b1c8-8354cb322ad1') },
  ]) {
    expect(judgeReadAudit(counts(0, 0, 0, 1), report).every((c) => c.verdict === 'BLOCKED')).toBe(true);
  }
  for (const changes of [
    { tenant: 'other' },
    { from: metadata.until },
    { until: metadata.from },
    { ownerCapabilitiesAt: [] },
    { ownerCapabilitiesAt: [11] },
    { ownerCapabilitiesAt: [1000] },
  ]) {
    expect(Object.values(verdicts(line({ ...empty, ...metadata, ...changes })))).toEqual([
      'BLOCKED',
      'BLOCKED',
      'BLOCKED',
      'BLOCKED',
    ]);
  }
  expect(Object.values(verdicts(line(empty)))).toEqual(['BLOCKED', 'BLOCKED', 'BLOCKED', 'BLOCKED']);
  expect(
    Object.values(verdicts(line({ ...empty, questionInputHashes: 1, questionPayloads: 1, questionRows: 1 }))),
  ).toEqual(['BLOCKED', 'FAIL', 'FAIL', 'FAIL']);
});

it('keeps retention failures but never trusts malformed or extended controls', () => {
  const clean = Option.getOrThrow(counts(0, 0, 0, 1));
  for (const extra of [{ recordedStaffReads: '1' }, { unexpected: 'private-input' }]) {
    const marker = { ...empty, ...metadata, ...extra };
    expect(Object.values(verdicts(line(marker)))).toEqual(['BLOCKED', 'BLOCKED', 'BLOCKED', 'BLOCKED']);
    const retained = Option.getOrThrow(line({ ...marker, questionRows: 1 }));
    for (const log of [retained, clean + retained, retained + clean]) {
      const checks = judgeReadAudit(Option.some(log), proof);
      expect(checks.map(({ verdict }) => verdict)).toEqual(['BLOCKED', 'FAIL', 'BLOCKED', 'BLOCKED']);
      expect(JSON.stringify(checks)).not.toContain('private-input');
    }
  }
});

it('never treats a timestamp in raw marker data as a log prefix', () => {
  const clean = Option.getOrThrow(counts(0, 0, 0, 1));
  const data = { ...empty, ...metadata, extra: '2026-12-20T04:00:00Z private-input', questionRows: 1 };
  const raw = `SEARCH_READ_AUDIT ${JSON.stringify(data)}\n`;
  for (const log of [raw + clean, clean + raw, raw]) {
    for (const report of [proof, undefined]) {
      const checks = judgeReadAudit(Option.some(log), report);
      expect(checks.map(({ verdict }) => verdict)).toEqual(['BLOCKED', 'FAIL', 'BLOCKED', 'BLOCKED']);
      expect(JSON.stringify(checks)).not.toContain(data.extra);
    }
  }
});

it('accepts at most 256 owner timestamps even when staff reads cover all of them', () => {
  for (const size of [256, 257]) {
    const log = line({
      ...empty,
      ...metadata,
      ownerCapabilitiesAt: Array.from({ length: size }, () => 0),
      recordedStaffReads: size,
    });
    expect(Object.values(verdicts(log))).toEqual(Array.from({ length: 4 }, () => (size === 256 ? 'PASS' : 'BLOCKED')));
  }
});
