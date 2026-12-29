import { createHash } from 'node:crypto';

import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { Effect, Option, Result, Schema } from 'effect';
import { Base64Url } from 'effect/encoding';
import { describe, expect, it } from 'effect-rstest';

import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import type { SymmyExecutionEffectPhase } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyJobCursorSchema } from '../../shared/apis/symmy-job-status.ts';
import type { SymmyJobCursor } from '../../shared/apis/symmy-job-status.ts';
import { SYMMY_REQUEST_PAGE_PARTS, symmyRequestPhase } from '../../src/persistence/symmy-job-execution-store.ts';
import { SymmyJobCursorRefused } from '../../src/persistence/symmy-job-cursor-refused.ts';
import { symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';

const id = (suffix: number) => `00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const tenantId = id(1);
const principalId = id(2);
const routeId = id(3);
const requestKey = 'caller-key';
const bodyDigest = digest('caller-body');

const scopeOf = (principal: string): OperationalScope => ({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: id(9),
    authContextRef: 'api-key:request-parts-unit',
    authMethod: 'api_key',
    principalId: principal,
    tenantId,
  }),
  correlationId: 'request-parts-unit',
});

/** One row of `import_jobs` with the states of its effects, one effect per item. No states is a job without a plan. */
interface JobRow {
  readonly idempotency_digest: string;
  readonly intent_digest: string;
  readonly job_id: string;
  readonly principal_id: string;
  /** The rows of a part recorded as refused. Such a part has no states. */
  readonly refused_items?: number;
  readonly request_body_digest: string | null;
  readonly request_digest: string | null;
  readonly request_part: number | null;
  readonly request_parts: number | null;
  readonly states?: readonly SymmyExecutionEffectPhase[];
}

const factsOf = ({ job_id, states = [] }: JobRow) => {
  const seed = Number(job_id.slice(-3)) * 100;
  const effects = states.map((state, index) => {
    const effectId = id(500_000 + seed + index);
    const blocked = { effectId, owner: 'integration.symmy', status: 'denied' };
    const settled = { effectId, owner: 'integration.symmy', status: 'accepted_change' };
    const outcomes = { blocked, settled };
    return {
      effect: {
        effectKey: 'write',
        itemId: id(900_000 + seed + index),
        ref: {
          effectId,
          mappingVersion: 'mapping-1',
          occurrence: {
            occurrenceId: `occurrence-${index}`,
            record: {
              entityKind: 'CUSTOMER',
              issuerId: 'erp',
              route: { integrationRouteId: routeId, tenantId },
              sourceNamespace: 'customers',
              sourceRecordId: `record-${index}`,
            },
          },
          operation: { entrypointKey: 'integration.symmy.write', moduleId: 'integration.symmy', schemaVersion: '1' },
          routeRevision: 'route-1',
        },
      },
      outcome: state === 'blocked' || state === 'settled' ? outcomes[state] : null,
      state,
      version: 1,
    };
  });
  return {
    effects,
    jobId: job_id,
    legalEntityId: null,
    mappingVersion: 'mapping-1',
    originalPrincipalId: principalId,
    plan: {
      items: effects.map(({ effect }, index) => ({
        effects: [effect],
        itemId: effect.itemId,
        itemKey: `customer-${index}`,
      })),
    },
    routeId,
    routeRevision: 'route-1',
  };
};

/** The statements the store sends, by the fact they read or write; anything unscripted is a defect. */
const statementKinds = [
  ['scope', "set_config('ontos.tenant_id'"],
  ['route-lock', 'lock_symmy_enrollment_snapshot'],
  ['insert', 'insert into "symmy_integration"."import_jobs"'],
  ['status', 'jsonb_path_exists(import_jobs.execution_plan'],
  ['progress', 'import_jobs.execution_plan is null or not exists'],
  ['facts', 'jsonb_build_object('],
  ['poll', '"request_digest", "request_part", "request_parts"'],
  ['accepted', '"intent_digest", "refusal", "request_body_digest"'],
  ['request-key', 'from "symmy_integration"."import_jobs"'],
  ['route', 'from "symmy_integration"."job_routes"'],
] as const;
type StatementKind = (typeof statementKinds)[number][0];
type JobStore = Effect.Success<ReturnType<typeof symmyJobStoreFactory>>;

const routeRow = {
  active: true,
  changeToken: 1,
  fixtureIds: ['fixture'],
  fixturePlan: null,
  legalEntityId: null,
  lifecyclePolicy: null,
  mappingVersion: 'mapping-1',
  principalId,
  routeCode: null,
  routeId,
  routeKey: 'customersBatch',
  routeRevision: 'route-1',
  tenantId,
};

/** The columns every job of these tests shares, as the statement predicates name them. */
const sharedColumns = { route_id: routeId, route_key: 'customersBatch', tenant_id: tenantId };
/** Whether the row meets every equality the statement itself states, so a predicate it drops is not made up for here. */
const selects = (sql: string, params: readonly unknown[], row: JobRow): boolean => {
  const columns = new Map<string, unknown>(Object.entries({ ...sharedColumns, ...row }));
  return [...sql.matchAll(/"import_jobs"\."(?<column>\w+)" (?:=|in) \(?(?<bound>\$\d+(?:, \$\d+)*)/gu)].every(
    ({ groups }) =>
      (groups?.['bound'] ?? '')
        .split(', ')
        .some((bound) => columns.get(groups?.['column'] ?? '') === params[Number(bound.slice(1)) - 1]),
  );
};
/** What the store asks PostgreSQL of one part: whether it ended, and otherwise whether any effect of it started. */
const progressOf = ({ states = [] }: JobRow) => {
  if (
    states.every((state) => state === 'settled') ||
    states.some((state) => state === 'blocked' || state === 'indeterminate')
  ) {
    return 'ended';
  }
  return states.every((state) => state === 'planned') ? 'admitted' : 'running';
};
const refusal = { reason: 'route_not_enrolled', status: 'denied' };
/** The phase PostgreSQL answers for one part, whose settled effects are all accepted here. */
const phaseOf = (row: JobRow) => {
  if (row.refused_items !== undefined) {
    return 'completed_none';
  }
  if (row.states?.includes('indeterminate') === true) {
    return 'indeterminate';
  }
  return row.states?.includes('blocked') === true ? 'blocked' : 'completed_all';
};
const refusalColumns = ({ refused_items }: JobRow) => ({
  refusal: refused_items === undefined ? null : refusal,
  refusedItems: refused_items ?? null,
});
const decodeInserted = Schema.decodeUnknownSync(
  Schema.Struct({
    idempotency_digest: Schema.String,
    intent_digest: Schema.String,
    request_body_digest: Schema.OptionFromNullOr(Schema.String),
    request_digest: Schema.OptionFromNullOr(Schema.String),
    request_part: Schema.OptionFromNullOr(Schema.Int),
    request_parts: Schema.OptionFromNullOr(Schema.Int),
  }),
);
const listed = (sql: string, from: number) => sql.slice(sql.indexOf('(', from) + 1, sql.indexOf(')', from)).split(', ');
/** The row an insert writes; a column written as `default` binds no value. */
const insertedRow = (sql: string, params: readonly unknown[], jobId: string): JobRow => {
  const values = listed(sql, sql.indexOf(' values '));
  const row = decodeInserted(
    Object.fromEntries(
      listed(sql, 0).map((column, index) => [
        column.replaceAll('"', ''),
        params[Number(values[index]?.replace('$', '')) - 1],
      ]),
    ),
  );
  return {
    idempotency_digest: row.idempotency_digest,
    intent_digest: row.intent_digest,
    job_id: jobId,
    principal_id: principalId,
    request_body_digest: Option.getOrNull(row.request_body_digest),
    request_digest: Option.getOrNull(row.request_digest),
    request_part: Option.getOrNull(row.request_part),
    request_parts: Option.getOrNull(row.request_parts),
  };
};

const receipt = ({ job_id, states }: JobRow) => ({ jobId: job_id, phase: 'admitted', ready: states !== undefined });

interface TableState {
  /** The request a saved admission already holds the caller's key for, when there is one. */
  readonly holder?: { readonly body: string | null; readonly key: string | null; readonly parts: number | null };
  readonly jobs?: readonly JobRow[];
}
// The scripted client reads rows by position, so each answer lists its values in the select order of the store.
const makeTable = ({ holder, jobs = [] }: TableState = {}) => {
  const table = [...jobs];
  let company = '';
  const statements: { readonly kind: StatementKind; readonly params: readonly unknown[] }[] = [];
  const respond = (kind: StatementKind, sql: string, params: readonly unknown[]): readonly object[] => {
    const selected = () => table.filter((row) => selects(sql, params, row));
    const answers = {
      accepted: () =>
        selected().map((row) => ({
          ...receipt(row),
          intentDigest: row.intent_digest,
          refusal: null,
          requestBodyDigest: row.request_body_digest,
          requestDigest: row.request_digest,
          requestParts: row.request_parts,
        })),
      facts: () =>
        sql.startsWith('select jsonb_build_object(')
          ? selected().map((row) => ({ facts: factsOf(row) }))
          : selected()
              .toSorted((left, right) => (left.request_part ?? 0) - (right.request_part ?? 0))
              .map((row) => ({
                executionReady: row.states !== undefined,
                facts: factsOf(row),
                jobId: row.job_id,
                ...refusalColumns(row),
              })),
      insert: () => {
        const row = insertedRow(sql, params, id(100 + table.length));
        table.push(row);
        return [{ jobId: row.job_id, phase: 'admitted', plan: null }];
      },
      poll: () =>
        selected().map((row) => ({
          ...receipt(row),
          intentDigest: row.intent_digest,
          ...refusalColumns(row),
          requestDigest: row.request_digest,
          requestPart: row.request_part,
          requestParts: row.request_parts,
          routeId,
          routeKey: 'customersBatch',
        })),
      progress: () => {
        const progress = selected().map(progressOf);
        return [
          {
            ended: progress.filter((part) => part === 'ended').length,
            started: progress.some((part) => part !== 'admitted'),
          },
        ];
      },
      'request-key': () =>
        holder === undefined
          ? []
          : [{ requestBodyDigest: holder.body, requestDigest: holder.key, requestParts: holder.parts }],
      route: () => [routeRow],
      'route-lock': () => [{ allowed: true }],
      scope: () => [{ legal_entity_id: company, role: 'ontos_runtime', tenant_id: tenantId }],
      status: () => [...new Set(selected().map(phaseOf))].map((phase) => ({ phase })),
    } satisfies Record<StatementKind, () => readonly object[]>;
    return answers[kind]();
  };
  const execute = (sql: string, params: readonly unknown[]) => {
    if (/^(?:BEGIN|COMMIT|ROLLBACK)$/u.test(sql)) {
      return Effect.succeed([]);
    }
    const kind = statementKinds.find(([, fragment]) => sql.includes(fragment))?.[0];
    if (kind === undefined) {
      return Effect.die(`Unscripted statement: ${sql}`);
    }
    statements.push({ kind, params });
    return Effect.sync(() => respond(kind, sql, params));
  };
  const run = Effect.fnUntraced(function* runStore<A, E>(
    use: (store: JobStore) => Effect.Effect<A, E>,
    scope = scopeOf(principalId),
  ) {
    company = scope.legalEntityId ?? '';
    const database = yield* makeTestDatabase(execute);
    return yield* database.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => symmyJobStoreFactory(executor, scope)),
        Effect.flatMap(use),
      ),
    );
  });
  return {
    count: (kind: StatementKind) => statements.filter((statement) => statement.kind === kind).length,
    /** Every statement after the scope is installed. */
    kinds: () => statements.flatMap(({ kind }) => (kind === 'scope' ? [] : [kind])),
    reset: () => {
      statements.length = 0;
    },
    run,
    statements,
    table,
  };
};

const partOf = (
  index: number,
  parts: number,
  states: readonly SymmyExecutionEffectPhase[],
  owner = principalId,
): JobRow & { readonly states: readonly SymmyExecutionEffectPhase[] } => ({
  idempotency_digest: digest(`unit-${owner}-${index}`),
  intent_digest: digest(`intent-${index}`),
  job_id: id(10 + index + (owner === principalId ? 0 : 50)),
  principal_id: owner,
  request_body_digest: bodyDigest,
  request_digest: digest(requestKey),
  request_part: index,
  request_parts: parts,
  states,
});
const itemIdsOf = (row: JobRow) => factsOf(row).plan.items.map(({ itemId }) => itemId);

type Phase = Parameters<typeof symmyRequestPhase>[0][number];

describe('the one phase of a request cut into jobs', () => {
  const endedPhases = ['completed_all', 'completed_none', 'completed_partial', 'blocked', 'indeterminate'] as const;

  it('is open while a part is missing, whatever the others are', () => {
    expect(symmyRequestPhase([], 2)).toBe('admitted');
    expect(symmyRequestPhase(['admitted'], 2)).toBe('admitted');
    for (const phase of [...endedPhases, 'running' as const]) {
      expect(symmyRequestPhase([phase], 2), phase).toBe('running');
    }
  });

  it('is admitted until the first part starts and running until the last one ends', () => {
    expect(symmyRequestPhase(['admitted', 'admitted'], 2)).toBe('admitted');
    expect(symmyRequestPhase(['admitted', 'running'], 2)).toBe('running');
    expect(symmyRequestPhase(['running', 'running'], 2)).toBe('running');
    for (const phase of endedPhases) {
      expect(symmyRequestPhase([phase, 'admitted'], 2), phase).toBe('running');
      expect(symmyRequestPhase(['running', phase], 2), phase).toBe('running');
    }
  });

  it('reads every pair of ended parts as one job holding the effects of both would', () => {
    const expected: readonly (readonly [Phase, Phase, Phase])[] = [
      ['completed_all', 'completed_all', 'completed_all'],
      ['completed_all', 'completed_none', 'completed_partial'],
      ['completed_all', 'completed_partial', 'completed_partial'],
      ['completed_none', 'completed_none', 'completed_none'],
      ['completed_none', 'completed_partial', 'completed_partial'],
      ['completed_partial', 'completed_partial', 'completed_partial'],
      ['blocked', 'completed_all', 'blocked'],
      ['blocked', 'completed_none', 'blocked'],
      ['blocked', 'completed_partial', 'blocked'],
      ['blocked', 'blocked', 'blocked'],
      ['indeterminate', 'completed_all', 'indeterminate'],
      ['indeterminate', 'completed_none', 'indeterminate'],
      ['indeterminate', 'completed_partial', 'indeterminate'],
      ['indeterminate', 'blocked', 'indeterminate'],
      ['indeterminate', 'indeterminate', 'indeterminate'],
    ];
    for (const [left, right, phase] of expected) {
      expect(symmyRequestPhase([left, right], 2), `${left} + ${right}`).toBe(phase);
      expect(symmyRequestPhase([right, left], 2), `${right} + ${left}`).toBe(phase);
    }
  });

  it.effect('has the precedence one job gives the same effects', () =>
    Effect.gen(function* samePrecedence() {
      const states: readonly SymmyExecutionEffectPhase[] = ['blocked', 'indeterminate', 'settled'];
      const whole = {
        ...partOf(0, 2, states),
        request_body_digest: null,
        request_digest: null,
        request_part: null,
        request_parts: null,
      };
      const alone = makeTable({ jobs: [whole] });
      const cut = makeTable({ jobs: states.map((state, index) => partOf(index, states.length, [state])) });
      const poll = (store: JobStore) => store.poll(whole.job_id);
      expect(Option.getOrThrow(yield* cut.run(poll)).phase).toBe(Option.getOrThrow(yield* alone.run(poll)).phase);
    }),
  );
});

describe('admission of one part of a request', () => {
  const request = { fixtureId: 'fixture', idempotencyKey: 'unit-key', routeKey: 'customersBatch' as const };

  it.effect('writes which part of which request the job is, and a replay answers the same job', () =>
    Effect.gen(function* writesPart() {
      const jobs = makeTable();
      const admit = (store: JobStore) =>
        store.admit({ ...request, requestPart: { bodyDigest, index: 1, of: 3, requestKey } });
      const first = yield* jobs.run(admit);
      expect(first.inserted).toBe(true);
      expect(jobs.table).toEqual([
        expect.objectContaining({
          idempotency_digest: digest('unit-key'),
          request_body_digest: bodyDigest,
          request_digest: digest(requestKey),
          request_part: 1,
          request_parts: 3,
        }),
      ]);
      expect(yield* jobs.run(admit)).toEqual({ ...first, inserted: false });
      expect(jobs.count('insert')).toBe(1);
    }),
  );

  it.effect('writes no part for a request that is one job', () =>
    Effect.gen(function* writesWhole() {
      const jobs = makeTable();
      yield* jobs.run((store) => store.admit(request));
      expect(jobs.table).toEqual([
        expect.objectContaining({
          request_body_digest: null,
          request_digest: null,
          request_part: null,
          request_parts: null,
        }),
      ]);
    }),
  );

  it.effect('refuses a request key that already names another request, and writes nothing', () =>
    Effect.gen(function* refusesReuse() {
      const key = digest(requestKey);
      const part = { ...request, requestPart: { bodyDigest, index: 0, of: 2, requestKey } };
      for (const [holder, admission] of [
        [{ body: null, key: null, parts: null }, part],
        [{ body: bodyDigest, key, parts: 3 }, part],
        [{ body: digest('another-body'), key, parts: 2 }, part],
        [{ body: bodyDigest, key: digest(request.idempotencyKey), parts: 2 }, request],
      ] as const) {
        const jobs = makeTable({ holder });
        const reused = yield* jobs.run((store) => store.admit(admission)).pipe(Effect.flip);
        expect(reused, JSON.stringify(holder)).toMatchObject({ code: 'idempotency_conflict' });
        expect(jobs.count('insert')).toBe(0);
      }
    }),
  );

  it.effect('waits for another request only while no saved part holds the key', () =>
    Effect.gen(function* locksKey() {
      const admit = (store: JobStore) =>
        store.admit({ ...request, requestPart: { bodyDigest, index: 1, of: 3, requestKey } });
      const free = makeTable();
      yield* free.run(admit);
      // The key is looked up, locked and looked up again; the lock is a statement on the route.
      expect(free.kinds()).toEqual([
        'route',
        'route-lock',
        'accepted',
        'request-key',
        'route',
        'request-key',
        'insert',
      ]);
      const held = makeTable({ holder: { body: bodyDigest, key: digest(requestKey), parts: 3 } });
      yield* held.run(admit);
      expect(held.kinds()).toEqual(['route', 'route-lock', 'accepted', 'request-key', 'insert']);
    }),
  );
});

describe('the status of a request cut into jobs', () => {
  it.effect('answers a running request of any size in two statements, and loads no plan', () =>
    Effect.gen(function* pollsRunning() {
      for (const count of [2, 300]) {
        const running = Array.from({ length: count }, (_, index) =>
          partOf(index, count, index === count - 1 ? ['planned'] : ['settled']),
        );
        const jobs = makeTable({ jobs: running });
        expect(yield* jobs.run((store) => store.poll(id(10)))).toEqual(
          Option.some({ items: [], jobId: id(10), phase: 'running' }),
        );
        expect(jobs.kinds()).toEqual(['poll', 'progress']);
      }
    }),
  );

  it.effect('answers a request of one page whole, in the statements of one page', () =>
    Effect.gen(function* pollsOnePage() {
      const count = SYMMY_REQUEST_PAGE_PARTS;
      const finished = Array.from({ length: count }, (_, index) => partOf(index, count, ['settled']));
      const jobs = makeTable({ jobs: finished.toReversed() });
      const answer = Option.getOrThrow(yield* jobs.run((store) => store.poll(id(10))));
      expect(answer).toMatchObject({ jobId: id(10), phase: 'completed_all' });
      expect(answer).not.toHaveProperty('nextCursor');
      expect(answer.items.map(({ itemId }) => itemId)).toEqual(finished.flatMap(itemIdsOf));
      expect(jobs.kinds()).toEqual(['poll', 'progress', 'facts']);
    }),
  );

  it.effect('pages through 300 finished parts: every item once, in order, in the same few statements per page', () =>
    Effect.gen(function* pagesFinished() {
      const count = 300;
      const refusedPart = 150;
      const finished = Array.from({ length: count }, (_, index): JobRow => {
        const { states, ...part } = partOf(index, count, ['settled', 'settled']);
        return index === refusedPart ? { ...part, refused_items: 3 } : { ...part, states };
      });
      const jobs = makeTable({ jobs: finished.toReversed() });
      const readPage = Effect.fnUntraced(function* readPage(cursor?: SymmyJobCursor) {
        jobs.reset();
        const page = Option.getOrThrow(yield* jobs.run((store) => store.poll(id(10), cursor)));
        // The status is found with the first page only, and every page answers it.
        expect(jobs.kinds()).toEqual(
          cursor === undefined ? ['poll', 'progress', 'status', 'facts'] : ['poll', 'facts'],
        );
        expect(page).toMatchObject({ jobId: id(10), phase: 'completed_partial' });
        return page;
      });
      const answers = [yield* readPage()];
      for (let next = answers[0]?.nextCursor; next !== undefined; next = answers.at(-1)?.nextCursor) {
        answers.push(yield* readPage(next));
      }
      const pages = answers.length;
      const items: readonly string[] = answers.flatMap((page) => page.items.map(({ itemId }) => itemId));
      expect(pages).toBe(Math.ceil(count / SYMMY_REQUEST_PAGE_PARTS));
      expect(items).toHaveLength((count - 1) * 2 + 3);
      expect(new Set(items).size).toBe(items.length);
      const listed300 = finished.flatMap((row) => (row.refused_items === undefined ? itemIdsOf(row) : ['', '', '']));
      expect(items.map((itemId, index) => (listed300[index] === '' ? '' : itemId))).toEqual(listed300);
    }),
  );

  it.effect('answers the same page for the same cursor, and refuses it for anything it was not given for', () =>
    Effect.gen(function* refusesCursors() {
      const count = 40;
      const stranger = id(7);
      const finished = (owner?: string) =>
        Array.from({ length: count }, (_, index) => partOf(index, count, ['settled'], owner));
      const other = finished().map((row, index) => ({
        ...row,
        intent_digest: digest(`other-intent-${index}`),
        job_id: id(200 + index),
        request_digest: digest('other-key'),
      }));
      const whole = { ...partOf(0, 2, ['settled']), job_id: id(300), request_digest: null, request_part: null };
      const jobs = makeTable({ jobs: [...finished(), ...finished(stranger), ...other, whole] });
      const poll = (jobId: string, cursor?: SymmyJobCursor, scope = scopeOf(principalId)) =>
        jobs.run((store) => store.poll(jobId, cursor), scope);
      const cursorOf = (jobId: string, principal = principalId) =>
        poll(jobId, undefined, scopeOf(principal)).pipe(
          Effect.map((page) => Option.getOrThrow(page).nextCursor),
          Effect.flatMap(Effect.fromNullishOr),
        );
      const cursor = yield* cursorOf(id(10));
      expect(yield* cursorOf(id(10))).toBe(cursor);
      expect(yield* poll(id(10), cursor)).toEqual(yield* poll(id(10), cursor));

      const refused = (jobId: string, foreign: SymmyJobCursor, scope?: OperationalScope) =>
        poll(jobId, foreign, scope).pipe(
          Effect.flip,
          Effect.map((error) => expect(error).toBeInstanceOf(SymmyJobCursorRefused)),
        );
      // Another request of the caller, a later part, a request that is one job, and another principal's own request.
      yield* refused(id(200), cursor);
      yield* refused(id(10), yield* cursorOf(id(200)));
      yield* refused(id(11), cursor);
      yield* refused(id(300), cursor);
      yield* refused(id(60), cursor, scopeOf(stranger));
      yield* refused(id(10), yield* cursorOf(id(60), stranger));
      // A position or a status changed by hand, and text that never was a cursor.
      const page = Base64Url.decodeString(cursor).pipe(Result.getOrThrow);
      for (const forged of [page.replace('16', '32'), page.replace('completed_all', 'completed_none'), '[]', 'x']) {
        expect(forged).not.toBe(page);
        yield* refused(id(10), SymmyJobCursorSchema.make(Base64Url.encode(forged)));
      }
      // The handle itself is not found for another principal or company, whatever cursor comes with it.
      expect(yield* poll(id(10), cursor, scopeOf(stranger))).toEqual(Option.none());
      const company = yield* Schema.decodeUnknownEffect(LegalEntityIdSchema)(id(8));
      expect(yield* poll(id(10), cursor, { ...scopeOf(principalId), legalEntityId: company })).toEqual(Option.none());
    }),
  );

  it.effect('answers part 0 with the items of every part in request order', () =>
    Effect.gen(function* pollsRequest() {
      const parts = [
        partOf(0, 3, ['settled', 'settled']),
        partOf(1, 3, ['settled']),
        partOf(2, 3, ['blocked']),
      ] as const;
      // Stored in another order than requested, as parts admitted side by side are.
      const jobs = makeTable({ jobs: [parts[2], parts[0], parts[1]] });
      const answer = Option.getOrThrow(yield* jobs.run((store) => store.poll(parts[0].job_id)));
      expect(answer.jobId).toBe(parts[0].job_id);
      expect(answer.phase).toBe('blocked');
      expect(answer.items.map(({ itemId }) => itemId)).toEqual(parts.flatMap(itemIdsOf));
    }),
  );

  it.effect('answers any other part, and a job that is no part, for itself alone', () =>
    Effect.gen(function* pollsAlone() {
      const parts = [partOf(0, 2, ['settled']), partOf(1, 2, ['planned'])] as const;
      const whole = {
        ...partOf(5, 6, ['settled']),
        request_body_digest: null,
        request_digest: null,
        request_part: null,
        request_parts: null,
      };
      const jobs = makeTable({ jobs: [...parts, whole] });
      const second = Option.getOrThrow(yield* jobs.run((store) => store.poll(parts[1].job_id)));
      expect(second).toMatchObject({ jobId: parts[1].job_id, phase: 'admitted' });
      expect(second.items.map(({ itemId }) => itemId)).toEqual(itemIdsOf(parts[1]));
      const alone = Option.getOrThrow(yield* jobs.run((store) => store.poll(whole.job_id)));
      expect(alone).toMatchObject({ jobId: whole.job_id, phase: 'completed_all' });
      expect(jobs.count('progress')).toBe(0);
    }),
  );

  it.effect('answers an open phase and no items while a part is missing', () =>
    Effect.gen(function* pollsIncomplete() {
      for (const [states, phase] of [
        [['settled'], 'running'],
        [['planned'], 'admitted'],
      ] as const) {
        const jobs = makeTable({ jobs: [partOf(0, 3, states), partOf(2, 3, states)] });
        expect(yield* jobs.run((store) => store.poll(id(10)))).toEqual(
          Option.some({ items: [], jobId: id(10), phase }),
        );
      }
    }),
  );

  it.effect('never reads the parts of another principal', () =>
    Effect.gen(function* isolatesPrincipals() {
      const stranger = id(7);
      // The same request key of two principals on one route: each owns one of the two parts.
      const jobs = makeTable({ jobs: [partOf(0, 2, ['settled']), partOf(1, 2, ['settled'], stranger)] });
      const own = Option.getOrThrow(yield* jobs.run((store) => store.poll(id(10))));
      expect(own).toEqual({ items: [], jobId: id(10), phase: 'running' });
      expect(yield* jobs.run((store) => store.poll(id(10)), scopeOf(stranger))).toEqual(Option.none());
      expect(yield* jobs.run((store) => store.poll(id(61)))).toEqual(Option.none());
    }),
  );
});
