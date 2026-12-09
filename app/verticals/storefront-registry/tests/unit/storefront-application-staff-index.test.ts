import type { OperationContextUnavailable, OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import {
  CoreSearchStaffLegalEntityScopeSchema,
  CoreSearchStaffUnitSchema,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffEpochCommandInput,
  CoreSearchStaffWritersService,
  CoreSearchStaffWriterTransaction,
} from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriterService } from '@app/core-runtime/search/foundation/staff-writer';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import type { LexicalRequestInput } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
} from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import type { InMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import {
  createActionCollector,
  getActionHandler,
  getActionServiceFactory,
  installOperationalScope,
} from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { NodeCrypto } from '@effect/platform-node';
import { defineRelations } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';
import { describe, expect, it } from 'effect-rstest';

import {
  RegisterStorefrontApplicationPayloadSchema,
  RegisterStorefrontApplicationResultSchema,
  ReviseStorefrontApplicationPayloadSchema,
} from '../../shared/action-contracts.ts';
import { StorefrontApplicationRefSchema } from '../../shared/resources/storefront-application.ts';
import { registerStorefrontApplicationAction } from '../../src/actions/register-storefront-application.action.ts';
import { reviseStorefrontApplicationAction } from '../../src/actions/revise-storefront-application.action.ts';
import { StorefrontAdministrationPersistenceUnavailable } from '../../src/actions/storefront-action-support.ts';
import {
  rebuildStorefrontApplicationStaffIndex,
  STOREFRONT_APPLICATION_STAFF_INDEX_PAGE_SIZE,
  StorefrontApplicationStaffIndexUnavailable,
} from '../../src/persistence/storefront-application-staff-index.ts';
import { storefrontApplicationStaffIndexUnit } from '../../src/search/storefront-application.staff-index.ts';
import { storefrontRegistryManifest } from '../../vertical.manifest.ts';

/*
 * The Storefront application unit of the OntOS staff corpus (F-8), written by the registered
 * Register and Revise Actions through their canonical service factory inside the owner's business
 * transaction. The owner's routines run against a scripted owner database whose transactions
 * commit or roll back as one; the Core staff writer of each transaction writes the in-memory staff
 * corpus (the oracle of the Core routines), and its writes commit or roll back with the owner's.
 * Every assertion reads the owner and the corpus afterwards, as a fresh transaction sees them.
 */

const MODULE = storefrontApplicationStaffIndexUnit.writerModuleKey;
const tenantId = '11111111-1111-4111-8111-111111111111';
const companyA = '33333333-3333-4333-8333-33333333333a';
const principalId = '55555555-5555-4555-8555-555555555555';
const compositionRevision = 'a'.repeat(64);
const STAFF_CONSUMER = 'ontos-search';
const RUNTIME_ROLE = 'ontos_runtime';
const HEADS_ROUTINE = 'read_storefront_application_staff_index_heads';
const REGISTER_ROUTINE = 'register_storefront_application';
const REVISE_ROUTINE = 'revise_storefront_application';
const STARTS_AT = '2026-09-22T10:00:00.000Z';
const SHOP_CZ = 'shop-cz';

const tenantScope: OperationalScope = {
  authMethod: 'system',
  correlationId: 'storefront-application-staff-index',
  principalId,
  tenantId,
};
/** A Storefront administration Action run with company A selected (`legalEntityScope: 'optional'`). */
const companyScope: OperationalScope = { ...tenantScope, legalEntityId: companyA };

/* The owner's database ----------------------------------------------------------------------- */

interface StoredRevision {
  readonly actionInvocationId: string;
  readonly allowedChannels: readonly string[];
  readonly lifecycle: string;
  readonly revision: number;
}
interface StoredApplication {
  readonly applicationId: string;
  readonly revisions: readonly StoredRevision[];
  readonly storefrontAppId: string;
}
type OwnerState = ReadonlyMap<string, StoredApplication>;

const IdSchema = StorefrontApplicationRefSchema.fields.resourceId;
const CommandContextSchema = Schema.Struct({
  actionInvocationId: Schema.String.pipe(Schema.brand('StorefrontActionInvocationId')),
});
/** The `jsonb` input of each owner routine: the bound parameter carries the owner's input as its value. */
const decodeRegister = Schema.decodeUnknownSync(
  Schema.Struct({
    value: Schema.Struct({
      ...CommandContextSchema.fields,
      allowedChannels: Schema.Array(Schema.String),
      lifecycle: Schema.String,
      storefrontAppId: RegisterStorefrontApplicationPayloadSchema.fields.storefrontAppId,
    }),
  }),
);
const decodeRevise = Schema.decodeUnknownSync(
  Schema.Struct({
    value: Schema.Struct({
      ...CommandContextSchema.fields,
      allowedChannels: Schema.Array(Schema.String),
      expectedRevision: Schema.Number,
      lifecycle: Schema.String,
      storefrontApplicationRef: StorefrontApplicationRefSchema,
    }),
  }),
);
const decodeHeadsRead = Schema.decodeUnknownSync(
  Schema.Struct({
    value: Schema.Struct({
      afterStorefrontApplicationId: Schema.optionalKey(IdSchema),
      limit: Schema.Number,
      storefrontApplicationId: Schema.optionalKey(IdSchema),
    }),
  }),
);
/** One outcome row of an owner command routine. */
type RoutineOutcome = Readonly<Record<string, boolean | number | string>>;
const outcome = (payload: RoutineOutcome) => Effect.succeed([{ payload }]);
const routineFailure = (reason: string) => new SqlError({ reason: new ConnectionError({ cause: reason }) });
const headOf = (application: StoredApplication): StoredRevision | undefined => application.revisions.at(-1);
/** An application persisted before the unit is rebuilt: one DRAFT revision. */
const seededApplication = (storefrontAppId: string, index: number): StoredApplication => ({
  applicationId: `22222222-2222-4222-8222-${String(index + 1000).padStart(12, '0')}`,
  revisions: [
    {
      actionInvocationId: `77777777-7777-4777-8777-${String(index + 1000).padStart(12, '0')}`,
      allowedChannels: ['B2C'],
      lifecycle: 'DRAFT',
      revision: 1,
    },
  ],
  storefrontAppId,
});
/** The Register result as its contract declares it. */
const decodeRegistered = Schema.decodeUnknownEffect(RegisterStorefrontApplicationResultSchema);
const decodeRegisterPayload = Schema.decodeUnknownEffect(RegisterStorefrontApplicationPayloadSchema);
const decodeRevisePayload = Schema.decodeUnknownEffect(ReviseStorefrontApplicationPayloadSchema);

/* The staff corpus ---------------------------------------------------------------------------- */

const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: [],
  roles: [
    { key: 'title', typo: true, weightClass: 'A' },
    { key: 'secondary', typo: true, weightClass: 'B' },
    { key: 'body', typo: false, weightClass: 'C' },
  ],
});
const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
const lexicalScope = {
  actualLanguage: 'cs',
  consumer: STAFF_CONSUMER,
  consumerScope: 'staff-corpus',
  tenantId,
} as const;
const decodedLexicalScope = Schema.decodeSync(LexicalScopeSchema)(lexicalScope);
const corpusUnit = {
  moduleId: STAFF_CONSUMER,
  projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: STAFF_CONSUMER },
  resourceType: 'ontos-search.entry',
  tenantId,
};
const decodedCorpusUnit = Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusUnit);
/** The staff search registrations the module manifest publishes, as Core provisions them. */
const StaffSearchSurfaceSchema = Schema.Struct({
  publicSurface: Schema.Struct({
    staffSearch: Schema.Array(
      Schema.Struct({
        declaration: Schema.Struct({
          dimensions: Schema.Array(Schema.String),
          exactLookup: Schema.Boolean,
          fieldGrantsInexpressible: Schema.Boolean,
          legalEntityScope: CoreSearchStaffLegalEntityScopeSchema,
          searchable: Schema.Boolean,
        }),
        fields: Schema.Struct({
          body: Schema.Array(Schema.String),
          identifiers: Schema.Array(Schema.String),
          secondary: Schema.Array(Schema.String),
          title: Schema.String,
        }),
        unit: CoreSearchStaffUnitSchema,
      }),
    ),
  }),
});
const registrations = Schema.decodeUnknownSync(StaffSearchSurfaceSchema)(
  storefrontRegistryManifest,
).publicSurface.staffSearch.map(({ declaration, unit }) => ({ declaration, unit }));

/** A staff caller whose Storefront application read is decided tenant-wide, or only for `legalEntityIds`. */
const authorized = (tenantWide: boolean, legalEntityIds: readonly string[] = []): CoreSearchStaffAuthorization => ({
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds,
      predicate: { groups: [] },
      tenantWide,
      unit: storefrontApplicationStaffIndexUnit,
    },
  ],
});
const request = (overrides: Partial<CoreSearchStructuredPageRequestInput>): CoreSearchStructuredPageRequestInput => ({
  binding: 'storefront-application-staff-index',
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint,
  unit: corpusUnit,
  ...overrides,
});
const titles = (page: CoreSearchStructuredPage): readonly string[] => page.hits.map(({ document }) => document.title);

type StaffOperation =
  | { readonly command: CoreSearchStaffEpochCommandInput; readonly kind: 'epoch'; readonly scope: OperationalScope }
  | { readonly input: CoreSearchStaffEntryWriteInput; readonly kind: 'write'; readonly scope: OperationalScope };

/**
 * A fresh staff corpus holding exactly the committed operations, as a new transaction reads it.
 * Unprovisioned, Core registered no unit of this module for the Tenant.
 */
const corpusOf = (operations: readonly StaffOperation[], provisioned: boolean) =>
  Effect.gen(function* replayCorpus() {
    const corpus = yield* makeInMemoryCoreSearchStaffCorpus({
      binding: {
        fingerprint: profileFingerprint,
        lexicalScope: decodedLexicalScope,
        profile,
        slicePin: coreSearchStableJson(decodedLexicalScope),
      },
      corpus: decodedCorpusUnit,
      units: provisioned ? registrations : [],
    });
    const writer = corpus.writer(MODULE);
    yield* Effect.forEach(
      operations,
      (operation) =>
        operation.kind === 'epoch'
          ? Effect.asVoid(writer.changeEpoch(operation.command, operation.scope))
          : Effect.asVoid(writer.write(operation.input, operation.scope)),
      { concurrency: 1, discard: true },
    );
    return corpus;
  });

/* The world: one owner database and one staff corpus, both transactional ----------------------- */

interface WorldOptions {
  /** The heads routine answers a row of another Tenant. */
  foreignRow: boolean;
  /** Core provisioned the Tenant's corpus and this module's unit (module activation). */
  provisioned: boolean;
}

const makeWorld = Effect.gen(function* makeWorld() {
  const options: WorldOptions = { foreignRow: false, provisioned: true };
  let committed: OwnerState = new Map();
  let working: OwnerState = committed;
  let installed = { legalEntityId: '', tenantId: '' };
  let staffCommitted: readonly StaffOperation[] = [];
  let staffPending: StaffOperation[] = [];
  let openCorpus: InMemoryCoreSearchStaffCorpus | null = null;
  let applications = 0;
  let invocations = 0;
  const writerTransactions: CoreSearchStaffWriterTransaction[] = [];
  const executors: ScopedTransactionExecutor[] = [];

  const nextInvocationId = () => {
    invocations += 1;
    return `66666666-6666-4666-8666-${String(invocations).padStart(12, '0')}`;
  };
  const put = (application: StoredApplication) => {
    working = new Map([...working, [application.applicationId, application]]);
  };
  const replayOf = (actionInvocationId: string) =>
    [...working.values()].find(({ revisions }) =>
      revisions.some((revision) => revision.actionInvocationId === actionInvocationId),
    );

  const register = (input: ReturnType<typeof decodeRegister>['value']) => {
    const replay = replayOf(input.actionInvocationId);
    if (replay !== undefined) {
      return outcome({
        _tag: 'reused',
        changed: false,
        generation: invocations,
        revision: 1,
        storefrontApplicationId: replay.applicationId,
      });
    }
    if ([...working.values()].some(({ storefrontAppId }) => storefrontAppId === input.storefrontAppId)) {
      return outcome({ _tag: 'application_already_registered' });
    }
    applications += 1;
    const applicationId = `22222222-2222-4222-8222-${String(applications).padStart(12, '0')}`;
    put({
      applicationId,
      revisions: [
        {
          actionInvocationId: input.actionInvocationId,
          allowedChannels: input.allowedChannels,
          lifecycle: input.lifecycle,
          revision: 1,
        },
      ],
      storefrontAppId: input.storefrontAppId,
    });
    return outcome({
      _tag: 'created',
      changed: true,
      generation: invocations,
      revision: 1,
      storefrontApplicationId: applicationId,
    });
  };
  const revise = (input: ReturnType<typeof decodeRevise>['value']) => {
    const application = working.get(input.storefrontApplicationRef.resourceId);
    const head = application === undefined ? undefined : headOf(application);
    if (application === undefined || head === undefined) {
      return outcome({ _tag: 'application_not_found' });
    }
    if (head.revision !== input.expectedRevision) {
      return outcome({ _tag: 'revision_conflict', actualRevision: head.revision });
    }
    const revision = head.revision + 1;
    put({
      ...application,
      revisions: [
        ...application.revisions,
        {
          actionInvocationId: input.actionInvocationId,
          allowedChannels: input.allowedChannels,
          lifecycle: input.lifecycle,
          revision,
        },
      ],
    });
    return outcome({
      _tag: 'revised',
      changed: true,
      generation: invocations,
      previousRevision: head.revision,
      revision,
      storefrontApplicationId: application.applicationId,
    });
  };
  const readHeads = (input: ReturnType<typeof decodeHeadsRead>['value']) => {
    const rows = [...working.values()]
      .filter(
        ({ applicationId }) =>
          (input.storefrontApplicationId === undefined || applicationId === input.storefrontApplicationId) &&
          applicationId > (input.afterStorefrontApplicationId ?? ''),
      )
      .toSorted((left, right) => (left.applicationId < right.applicationId ? -1 : 1))
      .slice(0, input.limit)
      .flatMap((application) => {
        const head = headOf(application);
        return head === undefined
          ? []
          : [
              {
                allowedChannels: head.allowedChannels,
                lifecycle: head.lifecycle,
                revision: head.revision,
                storefrontAppId: application.storefrontAppId,
                storefrontApplicationId: application.applicationId,
                tenantId: options.foreignRow ? '11111111-1111-4111-8111-111111111112' : installed.tenantId,
              },
            ];
      });
    return Effect.succeed(rows.map((payload) => ({ payload })));
  };

  const routine = (name: string, params: readonly unknown[]) => {
    const [tenant, input] = params;
    if (tenant !== installed.tenantId) {
      return Effect.fail(routineFailure('Tenant scope mismatch'));
    }
    const handlers = new Map<string, () => Effect.Effect<readonly object[], SqlError>>([
      [HEADS_ROUTINE, () => readHeads(decodeHeadsRead(input).value)],
      [REGISTER_ROUTINE, () => register(decodeRegister(input).value)],
      [REVISE_ROUTINE, () => revise(decodeRevise(input).value)],
    ]);
    return handlers.get(name)?.() ?? Effect.die(`unexpected routine ${name}`);
  };

  const connection = testSqlConnection((sql, params) => {
    const called = /^select \* from "storefront_registry"\."(?<routine>[a-z_]+)"\(/u.exec(sql)?.groups?.['routine'];
    if (called !== undefined) {
      return routine(called, params);
    }
    if (sql === 'BEGIN') {
      working = committed;
      staffPending = [];
      openCorpus = null;
    } else if (sql === 'COMMIT') {
      committed = working;
      staffCommitted = [...staffCommitted, ...staffPending];
      openCorpus = null;
    } else if (sql === 'ROLLBACK') {
      working = committed;
      openCorpus = null;
    } else if (sql === 'select current_user::text as role') {
      return Effect.succeed([{ role: RUNTIME_ROLE }]);
    } else if (sql.startsWith("select set_config('ontos.tenant_id'")) {
      installed = { legalEntityId: String(params[1]), tenantId: String(params[0]) };
    } else if (sql.includes("current_setting('ontos.tenant_id'")) {
      return Effect.succeed([
        { legal_entity_id: installed.legalEntityId, role: RUNTIME_ROLE, tenant_id: installed.tenantId },
      ]);
    } else {
      return Effect.die(`unexpected statement ${sql}`);
    }
    return Effect.succeed([]);
  });
  const context = yield* Layer.build(
    scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provideMerge(Reactivity.layer)),
  );
  const db = yield* makeWithDefaults({ relations: defineRelations({}) }).pipe(Effect.provideContext(context));
  const crypto = yield* Layer.build(NodeCrypto.layer);

  /** The staff corpus as the open transaction sees it: the committed writes and its own, built once per transaction. */
  const staged = Effect.fn('TestStaffWriter.staged')(function* staged() {
    openCorpus ??= yield* corpusOf(staffCommitted, options.provisioned).pipe(Effect.orDie);
    return openCorpus;
  });
  /** The writer of one owner transaction: its writes commit and roll back with it. */
  const writer: CoreSearchStaffWriterService = {
    changeEpoch: Effect.fn('TestStaffWriter.changeEpoch')(function* changeEpoch(command, scope) {
      const corpus = yield* staged();
      const state = yield* corpus.writer(MODULE).changeEpoch(command, scope);
      staffPending.push({ command, kind: 'epoch', scope });
      return state;
    }),
    write: Effect.fn('TestStaffWriter.write')(function* write(input, scope) {
      const corpus = yield* staged();
      const result = yield* corpus.writer(MODULE).write(input, scope);
      staffPending.push({ input, kind: 'write', scope });
      return result;
    }),
  };
  const staffWriters: CoreSearchStaffWritersService = {
    forTransaction: (transaction) =>
      Effect.sync(() => {
        writerTransactions.push(transaction);
        return writer;
      }),
  };

  const recordExecutor = (executor: ScopedTransactionExecutor) =>
    Effect.sync(() => {
      executors.push(executor);
    });
  /** One owner transaction installed for `scope`; a failure rolls back the owner and the corpus. */
  const inTransaction = <Value, Failure>(
    scope: OperationalScope,
    use: (executor: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
  ) =>
    db.transaction((transaction) =>
      installOperationalScope(transaction, scope).pipe(
        Effect.tap(recordExecutor),
        Effect.flatMap(use),
        Effect.provideService(CoreSearchStaffWriters, staffWriters),
      ),
    );

  /** The registered Register Action with its canonical service factory, inside one owner transaction. */
  const registerApplication = (
    scope: OperationalScope,
    input: typeof RegisterStorefrontApplicationPayloadSchema.Encoded,
    actionInvocationId: string = nextInvocationId(),
  ) =>
    inTransaction(scope, (executor) =>
      Effect.gen(function* runRegisterAction() {
        const services = yield* getActionServiceFactory(registerStorefrontApplicationAction)(
          executor,
          scope,
          compositionRevision,
        );
        const { descriptor } = registerStorefrontApplicationAction;
        const collector = createActionCollector(
          descriptor.domainEvents,
          MODULE,
          descriptor.accessEvidencePolicy,
          descriptor.auditEvidenceSchema,
        );
        const result = yield* getActionHandler(registerStorefrontApplicationAction)(
          yield* decodeRegisterPayload(input).pipe(Effect.orDie),
          {
            actionInvocationId,
            addDomainEvent: collector.addDomainEvent,
            addOutboxMessage: collector.addOutboxMessage,
            compositionRevision,
            recordAuditEvidence: collector.recordAuditEvidence,
            recordDataAccess: collector.recordDataAccess,
            scope,
            services,
          },
        );
        return yield* decodeRegistered(result).pipe(Effect.orDie);
      }),
    ).pipe(Effect.provideContext(crypto));
  /** The registered Revise Action with its canonical service factory, inside one owner transaction. */
  const reviseApplication = (scope: OperationalScope, input: typeof ReviseStorefrontApplicationPayloadSchema.Encoded) =>
    inTransaction(scope, (executor) =>
      Effect.gen(function* runReviseAction() {
        const services = yield* getActionServiceFactory(reviseStorefrontApplicationAction)(
          executor,
          scope,
          compositionRevision,
        );
        const { descriptor } = reviseStorefrontApplicationAction;
        const collector = createActionCollector(
          descriptor.domainEvents,
          MODULE,
          descriptor.accessEvidencePolicy,
          descriptor.auditEvidenceSchema,
        );
        return yield* getActionHandler(reviseStorefrontApplicationAction)(
          yield* decodeRevisePayload(input).pipe(Effect.orDie),
          {
            actionInvocationId: nextInvocationId(),
            addDomainEvent: collector.addDomainEvent,
            addOutboxMessage: collector.addOutboxMessage,
            compositionRevision,
            recordAuditEvidence: collector.recordAuditEvidence,
            recordDataAccess: collector.recordDataAccess,
            scope,
            services,
          },
        );
      }),
    ).pipe(Effect.provideContext(crypto));

  /** The governed rebuild entry point: short owner transactions of the trusted tenant-wide scope. */
  const rebuild = () =>
    rebuildStorefrontApplicationStaffIndex<OperationContextUnavailable | SqlError, never>({
      scope: tenantScope,
      transaction: <Value, Failure>(
        scope: OperationalScope,
        use: (transaction: CoreSearchStaffWriterTransaction) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
      ) => inTransaction(scope, use),
    });

  /** What a staff caller sees in a fresh read of the committed corpus. */
  const search = (
    authorization: CoreSearchStaffAuthorization,
    scope: OperationalScope = tenantScope,
    overrides: Partial<CoreSearchStructuredPageRequestInput> = {},
  ) =>
    corpusOf(staffCommitted, options.provisioned).pipe(
      Effect.flatMap((corpus) => corpus.queryPage(request(overrides), authorization, scope)),
      Effect.orDie,
    );

  /** Applications already persisted before the unit is rebuilt, as the owner keeps them. */
  const seed = (slugs: readonly string[]) => {
    committed = new Map([
      ...committed,
      ...slugs
        .map(seededApplication)
        .map((application): [string, StoredApplication] => [application.applicationId, application]),
    ]);
  };

  return {
    committedApplications: () => [...committed.values()],
    executors,
    options,
    rebuild,
    registerApplication,
    reviseApplication,
    search,
    seed,
    writerTransactions,
  };
}).pipe(Effect.scoped);

const registerInput = (storefrontAppId: string, lifecycle: 'ACTIVE' | 'DRAFT' = 'ACTIVE') => ({
  allowedChannels: ['B2C', 'B2B'] as const,
  effectiveInterval: { effectiveFrom: STARTS_AT },
  lifecycle,
  reason: 'Approve the Storefront application.',
  storefrontAppId,
});
const reviseInput = (applicationId: string, expectedRevision: number) => ({
  allowedChannels: ['B2B'] as const,
  effectiveInterval: { effectiveFrom: STARTS_AT },
  expectedRevision,
  lifecycle: 'SUSPENDED' as const,
  reason: 'Suspend while the B2C channel is reconfigured.',
  storefrontApplicationRef: {
    moduleId: storefrontApplicationStaffIndexUnit.moduleId,
    resourceId: applicationId,
    resourceType: storefrontApplicationStaffIndexUnit.resourceType,
    tenantId,
  },
});
const lexical = (text: string) => ({
  lexical: {
    query: text,
    request: {
      policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
      rules: [],
      scope: lexicalScope,
      slots: [{ alternatives: [{ kind: 'token', text }], id: 'slot-0' }],
    } satisfies LexicalRequestInput,
  },
});

describe('Storefront application staff index', () => {
  it.effect('writes the entry of a registered application in the Register transaction, without a legal entity', () =>
    Effect.gen(function* registerIndexes() {
      const world = yield* makeWorld;
      yield* world.rebuild();
      const created = yield* world.registerApplication(tenantScope, registerInput(SHOP_CZ));
      expect(created).toMatchObject({ created: true, revision: 1 });
      // The writer is the one of the very executor the Register Action ran on.
      expect(world.writerTransactions.at(-1)).toBe(world.executors.at(-1));

      const page = yield* world.search(authorized(true));
      expect(titles(page)).toEqual([SHOP_CZ]);
      const [hit] = page.hits;
      expect(hit?.document.ref).toMatchObject({
        moduleId: storefrontApplicationStaffIndexUnit.moduleId,
        resourceId: created.storefrontApplicationRef.resourceId,
        resourceType: storefrontApplicationStaffIndexUnit.resourceType,
      });
      expect(hit?.document.sourceRevision).toBe('1');
    }),
  );

  it.effect('writes from a company-selected Action and shows the entry only to tenant-wide decisions', () =>
    Effect.gen(function* tenantScopedVisibility() {
      const world = yield* makeWorld;
      yield* world.rebuild();
      yield* world.registerApplication(companyScope, registerInput(SHOP_CZ));

      expect(titles(yield* world.search(authorized(true)))).toEqual([SHOP_CZ]);
      // A company-selected read still sees the Tenant's applications when its decision is tenant-wide.
      expect(titles(yield* world.search(authorized(true, [companyA]), companyScope))).toEqual([SHOP_CZ]);
      // A decision that admits only company A never admits an entry without a legal entity.
      expect(titles(yield* world.search(authorized(false, [companyA])))).toEqual([]);
      expect(titles(yield* world.search({ units: [] }))).toEqual([]);
    }),
  );

  it.effect('replaces the entry with the revised facts in the Revise transaction', () =>
    Effect.gen(function* reviseIndexes() {
      const world = yield* makeWorld;
      yield* world.rebuild();
      const created = yield* world.registerApplication(tenantScope, registerInput(SHOP_CZ));
      const revised = yield* world.reviseApplication(
        tenantScope,
        reviseInput(created.storefrontApplicationRef.resourceId, 1),
      );
      expect(revised).toMatchObject({ changed: true, revision: 2 });

      const page = yield* world.search(authorized(true));
      expect(titles(page)).toEqual([SHOP_CZ]);
      expect(page.hits[0]?.document.sourceRevision).toBe('2');
      expect(titles(yield* world.search(authorized(true), tenantScope, lexical('suspended')))).toEqual([SHOP_CZ]);
      expect(titles(yield* world.search(authorized(true), tenantScope, lexical('active')))).toEqual([]);
    }),
  );

  it.effect('writes nothing for a refused command or an idempotent replay', () =>
    Effect.gen(function* quietCommands() {
      const world = yield* makeWorld;
      yield* world.rebuild();
      const invocation = '77777777-7777-4777-8777-000000000001';
      const created = yield* world.registerApplication(tenantScope, registerInput(SHOP_CZ), invocation);
      const replay = yield* world.registerApplication(tenantScope, registerInput(SHOP_CZ), invocation);
      expect(replay).toMatchObject({ created: false });
      const conflict = yield* world
        .reviseApplication(tenantScope, reviseInput(created.storefrontApplicationRef.resourceId, 7))
        .pipe(Effect.flip);
      expect(conflict).toMatchObject({ code: 'revision_conflict' });

      const page = yield* world.search(authorized(true));
      expect(titles(page)).toEqual([SHOP_CZ]);
      expect(page.hits[0]?.document.sourceRevision).toBe('1');
    }),
  );

  it.effect('refuses the change before provisioning, and neither the application nor an entry commits', () =>
    Effect.gen(function* notProvisioned() {
      const world = yield* makeWorld;
      world.options.provisioned = false;
      const failure = yield* world.registerApplication(tenantScope, registerInput(SHOP_CZ)).pipe(Effect.flip);
      expect(Schema.is(StorefrontAdministrationPersistenceUnavailable)(failure)).toBe(true);
      expect(failure).toMatchObject({
        reason:
          'OntOS Search is not provisioned for this Tenant: activate Storefront Registry for the Tenant before changing Storefront applications',
      });
      expect(world.committedApplications()).toEqual([]);
    }),
  );

  it.effect('rolls the application back when its entry cannot be written', () =>
    Effect.gen(function* rollback() {
      const world = yield* makeWorld;
      yield* world.rebuild();
      world.options.foreignRow = true;
      const failure = yield* world.registerApplication(tenantScope, registerInput(SHOP_CZ)).pipe(Effect.flip);
      expect(Schema.is(StorefrontAdministrationPersistenceUnavailable)(failure)).toBe(true);
      expect(world.committedApplications()).toEqual([]);
      world.options.foreignRow = false;
      expect(titles(yield* world.search(authorized(true)))).toEqual([]);
    }),
  );

  it.effect('rebuilds every application into a new serving epoch over more than one page', () =>
    Effect.gen(function* rebuildPages() {
      const world = yield* makeWorld;
      yield* world.rebuild();
      const slugs = Array.from(
        { length: STOREFRONT_APPLICATION_STAFF_INDEX_PAGE_SIZE + 1 },
        (_, index) => `shop-${String(index).padStart(3, '0')}`,
      );
      world.seed(slugs);
      expect(titles(yield* world.search(authorized(true)))).toEqual([]);
      const state = yield* world.rebuild();
      expect(state).toMatchObject({ servingEpoch: '2' });
      const page = yield* world.search(authorized(true), tenantScope, { pageSize: 5 });
      expect(page.total).toBe(slugs.length);
      expect(titles(page)).toEqual(slugs.slice(0, 5));
    }),
  );

  it.effect('refuses a rebuild outside the tenant-wide scope', () =>
    Effect.gen(function* companyRebuild() {
      const world = yield* makeWorld;
      const failure = yield* rebuildStorefrontApplicationStaffIndex<never, never>({
        scope: companyScope,
        transaction: <Value, Failure>(): Effect.Effect<Value, Failure> =>
          Effect.die('a company-scoped rebuild opens no transaction'),
      }).pipe(Effect.flip);
      expect(Schema.is(StorefrontApplicationStaffIndexUnavailable)(failure)).toBe(true);
      expect(world.executors).toEqual([]);
    }),
  );
});
