import { Effect, Option } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ROWS_STEP, HASHES_STEP, PAYLOADS_STEP } from './read-audit.mts';
import {
  requireProof,
  AUDIT_MARKER,
  OWNER_STEP,
  SALES_STEP,
  auditRowsOf,
  judgeSettingsAudit,
} from './settings-audit.mts';
import type { AuditExpectation, AuditRow } from './settings-audit.mts';

/*
 * The DEV settings audit (#1599) judged from the inspect job's line: one action.executed record per allowed per-shop
 * change of the run, naming demo-owner and the revisions Search recorded; one action.rejected record and no Search
 * revision for demo-sales' refused save. Other runs' rows are ignored, a run without a change or refusal is BLOCKED.
 */

const runId = '0b6f3c1e-9d1a-4c55-8f3e-2a7b9c4d5e60';
const otherRunId = '99999999-9999-4999-8999-999999999999';
const owner = '11111111-1111-4111-8111-111111111111';
const sales = '22222222-2222-4222-8222-222222222222';
const storefrontAppId = 'demo-storefront';
const before = '33333333-3333-4333-8333-333333333333';
const after = '44444444-4444-4444-8444-444444444444';
const expectation: AuditExpectation = { ownerPrincipalId: owner, runId, salesPrincipalId: sales, storefrontAppId };
const key = (step: string) => `search-dev-proof:${runId}:${step}`;

/** A row exactly as the inspect line carries it: `json_strip_nulls` leaves out every absent column. */
type InspectRow = Readonly<Record<string, string>>;

const executed = {
  actorPrincipalId: owner,
  eventType: 'action.executed',
  evidenceStorefrontAppId: storefrontAppId,
  evidenceTargetKind: 'STOREFRONT',
  invocationPrincipalId: owner,
  outcome: 'succeeded',
  outcomeCode: 'action_executed',
  outcomeStage: 'execution',
  status: 'succeeded',
  targetResourceId: storefrontAppId,
} satisfies InspectRow;
const save = {
  ...executed,
  actionKey: 'commerce.search.save-storefront-search-configuration-draft',
  evidencePreviousRevisionId: before,
  evidenceRevisionId: after,
  idempotencyKey: key('configuration save a draft that turns Category results ready'),
  invocationId: 'invocation-save',
  searchBasedOnRevisionId: before,
  searchRevisionId: after,
} satisfies InspectRow;
const activation = {
  ...executed,
  actionKey: 'commerce.search.activate-storefront-search-configuration',
  evidencePreviousRevisionId: before,
  evidenceRevisionId: after,
  idempotencyKey: key('configuration activate the validated draft'),
  invocationId: 'invocation-activate',
  searchActivatedRevisionId: after,
  searchPreviousActiveRevisionId: before,
} satisfies InspectRow;
const refusal = {
  actionKey: 'commerce.search.save-storefront-search-configuration-draft',
  actorPrincipalId: sales,
  eventType: 'action.rejected',
  idempotencyKey: key('configuration access refused storefront draft save'),
  invocationId: 'invocation-refused',
  invocationPrincipalId: sales,
  outcome: 'denied',
  outcomeCode: 'spicedb_permission_denied',
  outcomeStage: 'authz',
  status: 'rejected',
  targetResourceId: storefrontAppId,
} satisfies InspectRow;

const without = (row: InspectRow, column: string): InspectRow =>
  Object.fromEntries(Object.entries(row).filter(([name]) => name !== column));
const ofOtherRun = (row: InspectRow) => ({
  ...row,
  idempotencyKey: (row['idempotencyKey'] ?? '').replace(runId, otherRunId),
});
const invocationIds = (rows: readonly AuditRow[]) => rows.map(({ invocationId }) => invocationId);
const inspectLine = (rows: readonly InspectRow[]) => `${AUDIT_MARKER}${JSON.stringify(rows)}`;

/** The verdicts of both checks for rows read through the inspect line, as the command reads them. */
const verdicts = (...rows: readonly InspectRow[]) =>
  Option.match(auditRowsOf(inspectLine(rows)), {
    onNone: () => ['UNREADABLE'],
    onSome: (read) => judgeSettingsAudit(read, expectation).map(({ verdict }) => verdict),
  });

describe('settings audit', () => {
  it('reads the rows of the last marker line of a GitHub job log', () => {
    const log = [
      'inspect\tRead DEV durable work\t2026-12-20T10:00:00.0000000Z  authority_key | revision',
      `inspect\tRead DEV durable work\t2026-12-20T10:00:01.0000000Z ${inspectLine([])}`,
      `inspect\tRead DEV durable work\t2026-12-20T10:00:02.0000000Z ${inspectLine([save])}\r`,
    ].join('\n');
    expect(auditRowsOf(log).pipe(Option.map(invocationIds))).toEqual(Option.some(['invocation-save']));
    expect(auditRowsOf('no marker here')).toEqual(Option.none());
    expect(auditRowsOf(`${AUDIT_MARKER}{"not":"rows"}`)).toEqual(Option.none());
  });

  it('passes one exact record per allowed change and the refusal record alone for the refused save', () => {
    expect(verdicts(save, activation, refusal)).toEqual(['PASS', 'PASS']);
    const read = Option.getOrThrow(auditRowsOf(inspectLine([save, activation, refusal])));
    const [ownerCheck, salesCheck] = judgeSettingsAudit(read, expectation);
    expect(ownerCheck.step).toBe(OWNER_STEP);
    expect(ownerCheck.fields).toEqual({ activations: 1, changes: 2, faulty: 0, firstFault: null, saves: 1 });
    expect(salesCheck.step).toBe(SALES_STEP);
  });

  it('fails an allowed change without its record, with two records, or naming other revisions or actor', () => {
    expect(verdicts(without(save, 'eventType'), refusal)[0]).toBe('FAIL');
    expect(verdicts(save, { ...save, outcomeCode: 'action_executed' }, refusal)[0]).toBe('FAIL');
    expect(verdicts({ ...save, evidencePreviousRevisionId: after }, refusal)[0]).toBe('FAIL');
    expect(verdicts(without(activation, 'evidencePreviousRevisionId'), refusal)[0]).toBe('FAIL');
    expect(verdicts({ ...save, actorPrincipalId: sales }, refusal)[0]).toBe('FAIL');
    expect(verdicts({ ...save, targetResourceId: 'another-shop' }, refusal)[0]).toBe('FAIL');
  });

  it('fails a refused save that wrote a Search revision, an executed record or no record', () => {
    expect(verdicts(save, { ...refusal, searchRevisionId: after })[1]).toBe('FAIL');
    expect(verdicts(save, { ...refusal, eventType: 'action.executed', outcome: 'succeeded' })[1]).toBe('FAIL');
    expect(verdicts(save, without(refusal, 'eventType'))[1]).toBe('FAIL');
    expect(verdicts(save, { ...refusal, status: 'succeeded' })[1]).toBe('FAIL');
  });

  it('ignores other runs and is BLOCKED when this run changed nothing or sent no refused save', () => {
    expect(verdicts(ofOtherRun(save), ofOtherRun(refusal))).toEqual(['BLOCKED', 'BLOCKED']);
  });
});

it.effect('reports retention even if the proof cannot be decoded', () =>
  Effect.gen(function* unreadable() {
    for (const log of [
      Option.some(
        'SEARCH_READ_AUDIT {"questionRows":5,"questionInputHashes":5,"questionPayloads":5,"recordedStaffReads":0}',
      ),
      Option.some(
        'SEARCH_READ_AUDIT {"questionRows":1,"questionInputHashes":1,"questionPayloads":0,"recordedStaffReads":"1"}\nSEARCH_READ_AUDIT {"questionRows":1,"questionInputHashes":0,"questionPayloads":1,"unknown":"private-input"}',
      ),
    ]) {
      for (const text of [Option.none<string>(), Option.some('{')]) {
        const failure = yield* Effect.flip(requireProof(text, log));
        expect(failure.message).not.toContain('private-input');
        for (const step of [ROWS_STEP, HASHES_STEP, PAYLOADS_STEP]) {
          expect(failure.message).toContain(step);
        }
      }
    }
  }),
);
