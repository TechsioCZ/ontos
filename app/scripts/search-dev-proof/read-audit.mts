import { DateTime, Option, Schema } from 'effect';

import { RECEIPT_STEP } from './read-receipt.mts';
import { check } from './report.mts';
import type { ProofCheck, ProofVerdict, ProofReportSchema } from './report.mts';

/*
 * Core's read evidence of one proof run's window (#1676, #1709), judged from the counts DEV's read-only inspect job
 * prints. The Search reads that carry a typed question declare capture mode `none`, for which Core writes no
 * `core.data_access_events` row; `verticals/commerce-search/tests/unit/query-retention.test.ts` pins those
 * declarations. Any row, payload or input hash of theirs is retention and FAILs at once. Zero only PASSes when Search's
 * own staff configuration and status reads, which declare `metadata_only` and which the proof run makes, were recorded
 * in the same window: otherwise the audit or the window proves nothing and the checks are BLOCKED.
 */

const READ_AUDIT_MARKER = 'SEARCH_READ_AUDIT ';
const PHASE = 'query-retention';
export const CONTROL_STEP = 'Demo owner capabilities evidence overlaps the proof read';
export const ROWS_STEP = 'no Search read that carries a question writes a read evidence row';
export const PAYLOADS_STEP = 'no Search read that carries a question keeps its payload';
export const HASHES_STEP = 'no Search read that carries a question keeps a hash of its input';
const DISPATCH =
  'dispatch zerops-dev.yml mode=inspect with search_read_from and search_read_until set to the proof report startedAt ' +
  'and finishedAt (at most one day apart), then pass that run log via --inspect-log';
const NO_LINE = `a ${READ_AUDIT_MARKER.trim()} line in the inspect log: ${DISPATCH}`;
const NO_CONTROL =
  "Search's metadata_only staff reads of the proof run recorded in the window; check that the bounds are the proof " +
  `run's own and that it read the Search configuration, then ${DISPATCH}`;

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const retentionFields = {
  questionInputHashes: count,
  questionPayloads: count,
  questionRows: count,
};
const ReadAuditCountsSchema = Schema.Struct({ ...retentionFields, recordedStaffReads: count });
type ReadAuditCounts = typeof ReadAuditCountsSchema.Type;
const InspectSchema = Schema.Struct({
  ...ReadAuditCountsSchema.fields,
  from: Schema.Unknown,
  ownerCapabilitiesAt: Schema.Unknown,
  tenant: Schema.Unknown,
  until: Schema.Unknown,
});
type Proof = Pick<typeof ProofReportSchema.Type, 'checks' | 'startedAt' | 'finishedAt' | 'mode' | 'runId'>;
const matched = (audit: typeof InspectSchema.Type, proof: Proof) => {
  const start = DateTime.toEpochMillis(proof.startedAt);
  const end = DateTime.toEpochMillis(proof.finishedAt);
  const times = audit.ownerCapabilitiesAt;
  if (
    proof.mode !== 'run' ||
    end <= start ||
    end - start > 86_400_000 ||
    audit.tenant !== 'ontos-demo' ||
    audit.from !== DateTime.formatIso(proof.startedAt) ||
    audit.until !== DateTime.formatIso(proof.finishedAt) ||
    !Schema.is(Schema.Array(Schema.Int))(times) ||
    times.length > Math.min(256, audit.recordedStaffReads) ||
    times.some((at) => at < start || at >= end)
  ) {
    return false;
  }
  return proof.checks.some(({ fields, httpStatus, phase, step, verdict }) => {
    const { questionAt, staffFrom, staffUntil } = fields;
    return (
      phase === PHASE &&
      step === RECEIPT_STEP &&
      verdict === 'PASS' &&
      httpStatus === 200 &&
      fields['runId'] === proof.runId &&
      fields['tenant'] === audit.tenant &&
      Schema.is(Schema.Int)(staffFrom) &&
      Schema.is(Schema.Int)(staffUntil) &&
      Schema.is(Schema.Int)(questionAt) &&
      start <= staffFrom &&
      staffFrom <= staffUntil &&
      staffUntil <= questionAt &&
      questionAt < end &&
      times.some((at) => staffFrom <= at && at <= staffUntil)
    );
  });
};
const decodeCounts = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ ...retentionFields, recordedStaffReads: Schema.optionalKey(Schema.Unknown) })),
);
const decodeControl = Schema.decodeUnknownOption(Schema.fromJsonString(InspectSchema), {
  onExcessProperty: 'error',
});

// A job log can include the shell command that prints the marker. Only output lines are evidence.
const auditLines = (log: string) =>
  log
    .split('\n')
    .map((line) =>
      line.replace(/^(?:[^\t]+\t[^\t]+\t)?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+/u, '').trimStart(),
    )
    .filter((line) => line === READ_AUDIT_MARKER.trim() || line.startsWith(READ_AUDIT_MARKER));

/** A kept thing FAILs on its own; nothing kept PASSes only with a live audit in the window. */
const retentionVerdict = (kept: number, alive: boolean): ProofVerdict => {
  if (kept > 0) {
    return 'FAIL';
  }
  return alive ? 'PASS' : 'BLOCKED';
};

const retention = (step: string, kept: number, alive: boolean, expected: string, fields: ReadAuditCounts) => {
  const verdict = retentionVerdict(kept, alive);
  return check(PHASE, step, verdict, { expected: verdict === 'BLOCKED' ? NO_CONTROL : expected, fields });
};

/** The four checks of the inspect log, or all four BLOCKED naming the missing input. */
export const judgeReadAudit = (log: Option.Option<string>, proof?: Proof): readonly ProofCheck[] => {
  const lines = auditLines(Option.getOrElse(log, () => ''));
  const audits = lines.flatMap((line) =>
    Option.toArray(
      decodeCounts(line.slice(READ_AUDIT_MARKER.length)).pipe(
        Option.filter(
          ({ questionInputHashes, questionPayloads, questionRows }) =>
            Math.max(questionPayloads, questionInputHashes) <= questionRows,
        ),
      ),
    ),
  );
  const [first] = audits;
  if (first === undefined) {
    return [CONTROL_STEP, ROWS_STEP, PAYLOADS_STEP, HASHES_STEP].map((step) =>
      check(PHASE, step, 'BLOCKED', { expected: NO_LINE }),
    );
  }
  const fields = { questionInputHashes: 0, questionPayloads: 0, questionRows: 0, recordedStaffReads: 0 };
  for (const audit of audits) {
    fields.questionInputHashes = Math.max(fields.questionInputHashes, audit.questionInputHashes);
    fields.questionPayloads = Math.max(fields.questionPayloads, audit.questionPayloads);
    fields.questionRows = Math.max(fields.questionRows, audit.questionRows);
    fields.recordedStaffReads = Math.max(
      fields.recordedStaffReads,
      Schema.is(count)(audit.recordedStaffReads) ? audit.recordedStaffReads : 0,
    );
  }
  const [only] = lines;
  const alive =
    lines.length === 1 &&
    only !== undefined &&
    proof !== undefined &&
    Option.exists(decodeControl(only.slice(READ_AUDIT_MARKER.length)), (audit) => matched(audit, proof));
  return [
    check(PHASE, CONTROL_STEP, alive ? 'PASS' : 'BLOCKED', { expected: NO_CONTROL, fields }),
    retention(ROWS_STEP, fields.questionRows, alive, 'no row: these reads declare capture mode none', fields),
    retention(PAYLOADS_STEP, fields.questionPayloads, alive, 'no stored evidence payload', fields),
    retention(
      HASHES_STEP,
      fields.questionInputHashes,
      alive,
      'no query_hash: a hash may not stand in for history',
      fields,
    ),
  ];
};
