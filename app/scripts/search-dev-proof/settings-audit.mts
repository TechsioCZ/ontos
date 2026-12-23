#!/usr/bin/env node
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Config, Console, DateTime, Effect, Exit, FileSystem, Layer, Option, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';

import { judgeReadAudit } from './read-audit.mts';
import { loadConfig } from './config.mts';
import {
  ProofCheckSchema,
  ProofRecorder,
  ProofRecorderLive,
  ProofReportSchema,
  ProofRunIdSchema,
  check,
  countVerdicts,
  exitCodeOf,
  record,
} from './report.mts';
import type { ProofCheck, ProofFields } from './report.mts';
import { OWNER_ACTOR } from './seed.mts';

/*
 * The audit record of a per-shop Search settings change on DEV (#1599, owner answer 6 of 20 Dec 2026), judged after a
 * proof run. Every Search configuration Action of a run is a governed Action, so Core writes its Audit Event: an
 * allowed save or activation is one `action.executed` record naming the actor and the Storefront, with the revision
 * before and after the change; a refused one is one `action.rejected` record and Search records nothing. Core's audit
 * table has no staff read, so DEV's read-only inspect job (`zerops-dev.yml` mode=inspect, `ops/zerops-dev/inspect.sql`)
 * prints one `SEARCH_SETTINGS_AUDIT` line with every Search configuration invocation of the proof runs of the last two
 * days, its Audit Events and the revisions Search recorded for it. This command judges one run's invocations, by their
 * run-stable idempotency keys, against demo-owner, demo-sales and the proof storefront of the operator's DEV files.
 * It reads two local files and the DEV inputs and sends nothing.
 */

/** The line the inspect job prints; the JSON array of audit rows follows the marker. */
export const AUDIT_MARKER = 'SEARCH_SETTINGS_AUDIT ';
const PHASE = 'configuration';
/** `configuration-access.mts` sends demo-sales' refused Storefront save under this step of the run's idempotency keys. */
const REFUSED_SAVE_STEP = 'configuration access refused storefront draft save';
const STOREFRONT = 'STOREFRONT';
export const OWNER_STEP =
  'every allowed per-shop settings change by demo-owner leaves one Core audit record with the revision before and after';
export const SALES_STEP = "a refused per-shop settings change by demo-sales leaves only Core's refusal record";
const OWNER_EXPECTED =
  'per invocation of the run: one action.executed record by demo-owner on the proof storefront whose evidence names ' +
  'the revision before and after that Search recorded';
const SALES_EXPECTED =
  'one invocation by demo-sales, rejected, with one action.rejected record (denied at authz) on the proof storefront ' +
  'and no Search revision';
const INSPECT_EXPECTED = `a ${AUDIT_MARKER.trim()} line in the log of zerops-dev.yml mode=inspect, run on DEV after this proof run`;

const ActionKeySchema = Schema.String.pipe(Schema.brand('SettingsAuditActionKey'));
const IdempotencyKeySchema = Schema.String.pipe(Schema.brand('SettingsAuditIdempotencyKey'));
const InvocationIdSchema = Schema.String.pipe(Schema.brand('SettingsAuditInvocationId'));
const PrincipalIdSchema = Schema.String.pipe(Schema.brand('SettingsAuditPrincipalId'));
const ResourceIdSchema = Schema.String.pipe(Schema.brand('SettingsAuditResourceId'));
const RevisionIdSchema = Schema.String.pipe(Schema.brand('SettingsAuditRevisionId'));

/** One Core Audit Event of one Search configuration invocation, or the invocation alone when it has none. */
const AuditRowSchema = Schema.Struct({
  actionKey: ActionKeySchema,
  actorPrincipalId: Schema.optionalKey(PrincipalIdSchema),
  eventType: Schema.optionalKey(Schema.String),
  evidencePreviousRevisionId: Schema.optionalKey(RevisionIdSchema),
  evidenceRevisionId: Schema.optionalKey(RevisionIdSchema),
  evidenceStorefrontAppId: Schema.optionalKey(ResourceIdSchema),
  evidenceTargetKind: Schema.optionalKey(Schema.String),
  idempotencyKey: IdempotencyKeySchema,
  invocationId: InvocationIdSchema,
  invocationPrincipalId: Schema.optionalKey(PrincipalIdSchema),
  outcome: Schema.optionalKey(Schema.String),
  outcomeCode: Schema.optionalKey(Schema.String),
  outcomeStage: Schema.optionalKey(Schema.String),
  searchActivatedRevisionId: Schema.optionalKey(RevisionIdSchema),
  searchBasedOnRevisionId: Schema.optionalKey(RevisionIdSchema),
  searchPreviousActiveRevisionId: Schema.optionalKey(RevisionIdSchema),
  searchRevisionId: Schema.optionalKey(RevisionIdSchema),
  status: Schema.String,
  targetResourceId: Schema.optionalKey(ResourceIdSchema),
});
export type AuditRow = typeof AuditRowSchema.Type;
const decodeRows = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(AuditRowSchema)));

/** The rows of the last marker line of an inspect log; none when the log holds no decodable line. */
export const auditRowsOf = (log: string): Option.Option<readonly AuditRow[]> => {
  const line = log.split('\n').findLast((text) => text.includes(AUDIT_MARKER));
  return line === undefined ? Option.none() : decodeRows(line.slice(line.indexOf(AUDIT_MARKER) + AUDIT_MARKER.length));
};

/** Whom and what one run is judged against. */
export interface AuditExpectation {
  readonly ownerPrincipalId: string;
  readonly runId: string;
  readonly salesPrincipalId: string;
  readonly storefrontAppId: string;
}

/** One invocation and its Audit Events (rows without an event carry the invocation only). */
interface Invocation {
  readonly events: readonly AuditRow[];
  readonly first: AuditRow;
}

const invocationsOf = (rows: readonly AuditRow[]): readonly Invocation[] => {
  const grouped = new Map<string, AuditRow[]>();
  for (const row of rows) {
    grouped.set(row.invocationId, [...(grouped.get(row.invocationId) ?? []), row]);
  }
  return [...grouped.values()].flatMap(([first, ...rest]) =>
    first === undefined ? [] : [{ events: [first, ...rest].filter((row) => row.eventType !== undefined), first }],
  );
};

const onProofStorefront = (event: AuditRow, storefrontAppId: string) =>
  event.targetResourceId === storefrontAppId &&
  event.evidenceTargetKind === STOREFRONT &&
  event.evidenceStorefrontAppId === storefrontAppId;

/** The revision before and after a change as Search recorded it: a saved draft's base, or the activation's. */
const searchRevisions = (event: AuditRow) =>
  event.searchRevisionId === undefined
    ? { after: event.searchActivatedRevisionId, before: event.searchPreviousActiveRevisionId }
    : { after: event.searchRevisionId, before: event.searchBasedOnRevisionId };

/** Why one allowed change's audit is wrong, or nothing when it is one exact record. */
const ownerFault = ({ events }: Invocation, expectation: AuditExpectation): string | undefined => {
  const [event] = events;
  if (event === undefined || events.length !== 1) {
    return `${String(events.length)} audit records`;
  }
  if (event.eventType !== 'action.executed' || event.outcome !== 'succeeded') {
    return `${event.eventType ?? 'no'} record`;
  }
  if (event.actorPrincipalId !== expectation.ownerPrincipalId) {
    return 'a record naming another actor';
  }
  if (!onProofStorefront(event, expectation.storefrontAppId)) {
    return 'a record of another target';
  }
  const { after, before } = searchRevisions(event);
  if (after === undefined || before === undefined) {
    return 'no revision before and after in Search';
  }
  return event.evidencePreviousRevisionId === before && event.evidenceRevisionId === after
    ? undefined
    : 'evidence revisions other than those Search recorded';
};

const runKey = (runId: string, step: string) => `${OWNER_ACTOR}:${runId}:${step}`;
const keySuffix = (key: string, runId: string) => key.slice(runKey(runId, '').length);

const judgeOwner = (invocations: readonly Invocation[], expectation: AuditExpectation): ProofCheck => {
  const changes = invocations.filter(
    ({ first }) =>
      first.actionKey.includes('-storefront-search-') &&
      first.invocationPrincipalId === expectation.ownerPrincipalId &&
      first.status === 'succeeded',
  );
  if (changes.length === 0) {
    return check(PHASE, OWNER_STEP, 'BLOCKED', {
      expected: `${OWNER_EXPECTED}; this run made no allowed per-shop settings change`,
    });
  }
  const faults = changes.flatMap((change) => {
    const fault = ownerFault(change, expectation);
    return fault === undefined ? [] : [`${keySuffix(change.first.idempotencyKey, expectation.runId)}: ${fault}`];
  });
  const activations = changes.filter(({ first }) => first.actionKey.includes('.activate-')).length;
  const fields: ProofFields = {
    activations,
    changes: changes.length,
    faulty: faults.length,
    firstFault: faults[0] ?? null,
    saves: changes.length - activations,
  };
  return check(PHASE, OWNER_STEP, faults.length === 0 ? 'PASS' : 'FAIL', { expected: OWNER_EXPECTED, fields });
};

/** Why the refusal's audit is wrong, or nothing when it is Core's one refusal record and Search wrote nothing. */
const salesFault = ({ events, first }: Invocation, expectation: AuditExpectation): string | undefined => {
  const [event] = events;
  if (first.invocationPrincipalId !== expectation.salesPrincipalId || first.status !== 'rejected') {
    return `an invocation ${first.status} for another person`;
  }
  if (event === undefined || events.length !== 1) {
    return `${String(events.length)} audit records`;
  }
  const refused =
    event.eventType === 'action.rejected' &&
    event.outcome === 'denied' &&
    event.outcomeStage === 'authz' &&
    event.outcomeCode === 'spicedb_permission_denied' &&
    event.actorPrincipalId === expectation.salesPrincipalId &&
    event.targetResourceId === expectation.storefrontAppId;
  if (!refused) {
    return `${event.eventType ?? 'no'} record ${event.outcome ?? ''} at ${event.outcomeStage ?? 'no stage'}`;
  }
  return event.searchRevisionId === undefined ? undefined : 'a Search revision written by a refused save';
};

const judgeSales = (invocations: readonly Invocation[], expectation: AuditExpectation): ProofCheck => {
  const refusals = invocations.filter(
    ({ first }) => first.idempotencyKey === runKey(expectation.runId, REFUSED_SAVE_STEP),
  );
  const [refusal] = refusals;
  if (refusal === undefined) {
    return check(PHASE, SALES_STEP, 'BLOCKED', {
      expected: `${SALES_EXPECTED}; no refused save of demo-sales reached Core in this run`,
    });
  }
  const fault = refusals.length === 1 ? salesFault(refusal, expectation) : `${String(refusals.length)} invocations`;
  return check(PHASE, SALES_STEP, fault === undefined ? 'PASS' : 'FAIL', {
    expected: SALES_EXPECTED,
    fields: { fault: fault ?? null, records: refusal.events.length },
  });
};

/** The two checks of one run; the inspect rows of other runs are ignored. */
export const judgeSettingsAudit = (
  rows: readonly AuditRow[],
  expectation: AuditExpectation,
): readonly [ProofCheck, ProofCheck] => {
  const invocations = invocationsOf(rows.filter((row) => row.idempotencyKey.startsWith(runKey(expectation.runId, ''))));
  return [judgeOwner(invocations, expectation), judgeSales(invocations, expectation)];
};

const AuditReportSchema = Schema.Struct({
  checks: Schema.Array(ProofCheckSchema),
  counts: Schema.Record(Schema.String, Schema.Int),
  exitCode: Schema.Literals([0, 1]),
  finishedAt: Schema.DateTimeUtcFromString,
  kind: Schema.Literal('ontos.search-settings-audit.report'),
  runId: ProofRunIdSchema,
  schemaVersion: Schema.Literal(1),
  startedAt: Schema.DateTimeUtcFromString,
});
const encodeReport = Schema.encodeEffect(Schema.fromJsonString(AuditReportSchema));
const decodeProofReport = Schema.decodeUnknownOption(Schema.fromJsonString(ProofReportSchema));

class SettingsAuditFailed extends Schema.TaggedError<SettingsAuditFailed>()('SettingsAuditFailed', {
  message: Schema.String,
}) {}

export const requireProof = (text: Option.Option<string>, log: Option.Option<string>) =>
  Effect.gen(function* requireProofReport() {
    const proof = text.pipe(Option.flatMap(decodeProofReport));
    if (Option.isSome(proof)) {
      return proof.value;
    }
    const failures = judgeReadAudit(log).flatMap(({ step, verdict }) =>
      verdict === 'FAIL' ? [`FAIL    ${step}`] : [],
    );
    return yield* new SettingsAuditFailed({
      message: ['FAIL    the DEV proof report (--report) is unreadable.', ...failures].join('\n'),
    });
  });

/** A path under the operator's home directory. */
const home = (relative: string) => Config.String('HOME').pipe(Effect.map((directory) => `${directory}/${relative}`));

/** The flag's path, or the default path under the home directory. */
const orHome = (flag: Option.Option<string>, relative: string) =>
  Option.match(flag, { onNone: () => home(relative), onSome: Effect.succeed });

/** A local file's text; none when it cannot be read. */
const readText = (path: string) =>
  Effect.gen(function* readLocal() {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* Effect.option(fileSystem.readFileString(path));
  });

/** Records the two checks: judged from the inspect rows, or BLOCKED for want of the inputs. */
const judgeRun = (log: Option.Option<string>, expectation: Option.Option<AuditExpectation>) =>
  Effect.gen(function* judge() {
    const rows = log.pipe(Option.flatMap(auditRowsOf));
    if (Option.isNone(expectation) || Option.isNone(rows)) {
      const expected = Option.isNone(rows) ? INSPECT_EXPECTED : 'demo-owner, demo-sales and the proof storefront';
      yield* record(check(PHASE, OWNER_STEP, 'BLOCKED', { expected }));
      yield* record(check(PHASE, SALES_STEP, 'BLOCKED', { expected }));
      return;
    }
    for (const judged of judgeSettingsAudit(rows.value, expectation.value)) {
      yield* record(judged);
    }
  });

const cli = Command.make(
  'settings-audit',
  {
    accounts: Flag.String('accounts').pipe(Flag.optional),
    devConfig: Flag.String('dev-config').pipe(Flag.optional),
    inspectLog: Flag.String('inspect-log').pipe(Flag.optional),
    out: Flag.String('out'),
    report: Flag.String('report'),
    storefrontClient: Flag.String('storefront-client').pipe(Flag.optional),
  },
  (flags) =>
    Effect.gen(function* settingsAudit() {
      const startedAt = yield* DateTime.now;
      const log = Option.isSome(flags.inspectLog) ? yield* readText(flags.inspectLog.value) : Option.none<string>();
      const proof = yield* requireProof(yield* readText(flags.report), log);
      const config = yield* loadConfig({
        accounts: yield* orHome(flags.accounts, '.config/ontos-dev/accounts.json'),
        devConfig: yield* orHome(flags.devConfig, '.config/ontos-zerops/dev-config.json'),
        outPath: flags.out,
        storefrontApi: Option.none(),
        storefrontClient: yield* orHome(flags.storefrontClient, '.config/ontos-dev/storefront-search-client.json'),
      });
      const expectation = config.pipe(
        Option.flatMap(({ accounts, storefrontClient }) =>
          storefrontClient.pipe(
            Option.map(({ storefrontAppId }): AuditExpectation => ({
              ownerPrincipalId: accounts.owner.principalId,
              runId: proof.runId,
              salesPrincipalId: accounts.sales.principalId,
              storefrontAppId,
            })),
          ),
        ),
      );
      yield* judgeRun(log, expectation);
      for (const judged of judgeReadAudit(log, proof)) {
        yield* record(judged);
      }
      const checks = yield* (yield* ProofRecorder).checks;
      const verdicts = checks.map(({ verdict }) => verdict);
      const exitCode = exitCodeOf('run', verdicts);
      const report = yield* encodeReport({
        checks,
        counts: countVerdicts(verdicts),
        exitCode,
        finishedAt: yield* DateTime.now,
        kind: 'ontos.search-settings-audit.report',
        runId: proof.runId,
        schemaVersion: 1,
        startedAt,
      });
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem
        .writeFileString(flags.out, `${report}\n`)
        .pipe(Effect.mapError(() => new SettingsAuditFailed({ message: 'FAIL    the report could not be written.' })));
      if (exitCode !== 0) {
        return yield* new SettingsAuditFailed({ message: 'Some settings audit checks did not pass.' });
      }
      return yield* Console.log(`PASS    summary      settings audit | report ${flags.out}`);
    }),
);

if (Schema.is(Schema.Struct({ main: Schema.Literal(true) }))(import.meta)) {
  NodeRuntime.runMain(
    Command.run(cli, { version: '1.0.0' }).pipe(
      Effect.tapError((issue) =>
        Console.error(Schema.is(SettingsAuditFailed)(issue) ? issue.message : 'Search settings audit failed.'),
      ),
      Effect.provide(Layer.mergeAll(NodeServices.layer, ProofRecorderLive)),
    ),
    {
      disableErrorReporting: true,
      teardown: (exit, onExit) => {
        process.stdout.write('', () => onExit(Exit.isSuccess(exit) ? 0 : 1));
      },
    },
  );
}
