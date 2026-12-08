import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import { OntosStaffSearchRegistrationSchema } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffUnit, CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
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
import { Effect, Exit, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';
import { describe, expect, it } from 'effect-rstest';

import { CreateMarketPayloadSchema, createMarketAction } from '../../src/actions/create-market.action.ts';
import {
  ReviseMarketDefinitionPayloadSchema,
  reviseMarketDefinitionAction,
} from '../../src/actions/revise-market-definition.action.ts';
import { SellingLegalEntityRefSchema } from '../../shared/market-contracts.ts';
import { MarketDefinitionRevisionRefSchema } from '../../shared/resources/market-definition-revision.ts';
import { MarketRefSchema } from '../../shared/resources/market.ts';
import { marketsStaffIndexUnit } from '../../src/search/markets.staff-index.ts';
import { MarketAdministrationPersistenceUnavailable } from '../../src/services/market-administration.service.ts';
import { rebuildMarketStaffIndex } from '../../src/services/market-staff-index.service.ts';
import { commerceMarketCatalogManifest } from '../../vertical.manifest.ts';

/*
 * The Market unit of the OntOS staff corpus, written by the registered create and revise-definition
 * Actions through their canonical service factory inside the owner's business transaction. The
 * owner's routines run against a scripted owner database whose transactions commit or roll back
 * as one; the Core staff writer of each transaction writes the in-memory staff corpus (the oracle
 * of the Core routine) and its writes commit or roll back with the owner's. Every assertion reads
 * the owner and the corpus afterwards, as a fresh transaction sees them.
 */

const MODULE = 'commerce.market-catalog' as const;
const tenantId = '11111111-1111-4111-8111-111111111111';
const foreignTenantId = '11111111-1111-4111-8111-111111111112';
const sellerId = '33333333-3333-4333-8333-333333333333';
const otherSellerId = '33333333-3333-4333-8333-333333333334';
const marketId = '22222222-2222-4222-8222-222222222221';
const otherMarketId = '22222222-2222-4222-8222-222222222222';
const principalId = '55555555-5555-4555-8555-555555555555';
const compositionRevision = 'a'.repeat(64);
const STAFF_CONSUMER = 'ontos-search';
const DEFINITION_TYPE = 'commerce.market-catalog.market-definition-revision' as const;
const RUNTIME_ROLE = 'ontos_runtime';
const MARKET_CODE = 'CZ_MAIN';
const OTHER_CODE = 'SK_WHOLESALE';
const STARTS_AT = '2026-01-01T00:00:00.000Z';
const FEBRUARY = '2026-02-01T00:00:00.000Z';
const HISTORY_ROUTINE = 'read_market_history';
const HEADS_ROUTINE = 'read_market_staff_index_heads';

const tenantScope: OperationalScope = {
  authMethod: 'system',
  correlationId: 'market-staff-index',
  principalId,
  tenantId,
};
const scopeOf = (legalEntityId: string): OperationalScope => ({ ...tenantScope, legalEntityId });
const sellerRef = (legalEntityId: string, tenant = tenantId) =>
  ({
    moduleId: 'core.identity',
    resourceId: legalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId: tenant,
  }) as const;
const marketRefOf = (resourceId: string, tenant = tenantId) =>
  ({
    moduleId: MODULE,
    resourceId,
    resourceType: 'commerce.market-catalog.market',
    tenantId: tenant,
  }) as const;
const definitionRefOf = (resourceId: string, tenant = tenantId) =>
  ({
    moduleId: MODULE,
    resourceId,
    resourceType: DEFINITION_TYPE,
    tenantId: tenant,
  }) as const;

type CreateInput = typeof CreateMarketPayloadSchema.Encoded;
type ReviseInput = typeof ReviseMarketDefinitionPayloadSchema.Encoded;

/* The owner's database ----------------------------------------------------------------------- */

interface StoredRevision {
  readonly channels: readonly string[];
  readonly definitionRevisionId: string;
  readonly jurisdictions: readonly { readonly code: string; readonly kind: string }[];
  readonly marketId: string;
  readonly purpose: string;
  readonly revision: number;
  readonly supportedLocales: readonly string[];
}
interface StoredMarket {
  readonly code: string;
  readonly headRevisionId: string;
  readonly marketId: string;
  readonly sellerId: string;
}
interface OwnerState {
  readonly markets: ReadonlyMap<string, StoredMarket>;
  readonly revisions: ReadonlyMap<string, StoredRevision>;
}

const DefinitionInputSchema = Schema.Struct({
  channels: Schema.Array(Schema.String),
  jurisdictions: Schema.Array(Schema.Struct({ code: Schema.String, kind: Schema.String })),
  purpose: Schema.String,
  supportedLocales: Schema.Array(Schema.String),
});
const MarketIdSchema = MarketRefSchema.fields.resourceId;
/** The `jsonb` input of each owner routine: the bound parameter carries the owner's input as its value. */
const decodeCreate = Schema.decodeUnknownSync(
  Schema.Struct({
    value: Schema.Struct({
      ...DefinitionInputSchema.fields,
      marketCode: Schema.String,
      marketId: MarketIdSchema,
      sellingLegalEntityRef: SellingLegalEntityRefSchema,
    }),
  }),
);
type CreateRoutineInput = ReturnType<typeof decodeCreate>['value'];
const decodeRevise = Schema.decodeUnknownSync(
  Schema.Struct({
    value: Schema.Struct({
      ...DefinitionInputSchema.fields,
      expectedRevision: Schema.Number,
      marketRef: MarketRefSchema,
    }),
  }),
);
type ReviseRoutineInput = ReturnType<typeof decodeRevise>['value'];
const decodeDefinitionRead = Schema.decodeUnknownSync(
  Schema.Struct({
    value: Schema.Struct({
      definitionRevisionId: MarketDefinitionRevisionRefSchema.fields.resourceId,
      marketId: MarketIdSchema,
    }),
  }),
);
type DefinitionRoutineInput = ReturnType<typeof decodeDefinitionRead>['value'];
const decodeHeadsRead = Schema.decodeUnknownSync(
  Schema.Struct({ value: Schema.Struct({ afterMarketId: Schema.optionalKey(MarketIdSchema), limit: Schema.Number }) }),
);
type HeadsRoutineInput = ReturnType<typeof decodeHeadsRead>['value'];
const decodeSellersRead = Schema.decodeUnknownSync(
  Schema.Struct({
    value: Schema.Struct({
      afterSellerId: Schema.optionalKey(SellingLegalEntityRefSchema.fields.resourceId),
      limit: Schema.Number,
    }),
  }),
);
type SellersRoutineInput = ReturnType<typeof decodeSellersRead>['value'];
/** One outcome row of an owner command routine. */
interface CommandOutcome {
  readonly _tag: string;
  readonly actualRevision?: number;
  readonly changed?: boolean;
  readonly definitionRevisionId?: string | undefined;
  readonly generation?: number;
  readonly previousDefinitionRevisionId?: string;
  readonly revision?: number;
}
const outcome = (payload: CommandOutcome) => Effect.succeed([{ payload }]);
/** Ordinal order of two identifiers, as PostgreSQL orders canonical lowercase UUIDs. */
const ordinal = (left: string, right: string) => (left < right ? -1 : 1);
const routineFailure = (reason: string) => new SqlError({ reason: new ConnectionError({ cause: reason }) });
const sameDefinition = (left: StoredRevision, right: typeof DefinitionInputSchema.Type): boolean =>
  coreSearchStableJson([left.purpose, left.channels, left.jurisdictions, left.supportedLocales]) ===
  coreSearchStableJson([right.purpose, right.channels, right.jurisdictions, right.supportedLocales]);

/** The source row the owner's staff index routines answer for one revision of a Market. */
const sourceRow = (market: StoredMarket, revision: StoredRevision) => ({
  channels: revision.channels,
  currentDefinitionRevisionId: market.headRevisionId,
  definitionMarketId: revision.marketId,
  definitionRevisionRef: definitionRefOf(revision.definitionRevisionId),
  jurisdictions: revision.jurisdictions,
  marketCode: market.code,
  marketRef: marketRefOf(market.marketId),
  purpose: revision.purpose,
  revision: revision.revision,
  sellingLegalEntityRef: sellerRef(market.sellerId),
  supportedLocales: revision.supportedLocales,
});
type SourceRow = ReturnType<typeof sourceRow>;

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
/** The staff search registrations the module manifest publishes, as Core admits and indexes them. */
const { staffSearch } = Schema.decodeUnknownSync(
  Schema.Struct({ staffSearch: Schema.Array(OntosStaffSearchRegistrationSchema) }),
  { onExcessProperty: 'ignore' },
)(commerceMarketCatalogManifest.publicSurface);
/** The registrations the module manifest publishes; the corpus admits exactly the indexed ones. */
const registrations = staffSearch.map(({ declaration, unit }) => ({ declaration, unit }));
const authorizedFor = (legalEntityId: string): CoreSearchStaffAuthorization => ({
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [legalEntityId],
      predicate: { groups: [] },
      tenantWide: false,
      unit: marketsStaffIndexUnit,
    },
  ],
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
const byCode = (code: string) => ({ codes: { compatibility: 'strict', probes: [code] } }) as const;
const request = (overrides: Partial<CoreSearchStructuredPageRequestInput>): CoreSearchStructuredPageRequestInput => ({
  binding: 'market-staff-index',
  counts: [],
  filters: [],
  include: { matchedMembers: 50, total: true },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint,
  unit: corpusUnit,
  ...overrides,
});
const resources = (page: CoreSearchStructuredPage): readonly string[] =>
  page.hits.map(({ document }) => document.ref.resourceId);

type StaffOperation =
  | { readonly command: CoreSearchStaffEpochCommandInput; readonly kind: 'epoch'; readonly scope: OperationalScope }
  | { readonly input: CoreSearchStaffEntryWriteInput; readonly kind: 'write'; readonly scope: OperationalScope };

/** A fresh staff corpus holding exactly the committed operations, as a new transaction reads it. */
const corpusOf = (operations: readonly StaffOperation[]) =>
  Effect.gen(function* replayCorpus() {
    const corpus = yield* makeInMemoryCoreSearchStaffCorpus({
      binding: {
        fingerprint: profileFingerprint,
        lexicalScope: decodedLexicalScope,
        profile,
        slicePin: coreSearchStableJson(decodedLexicalScope),
      },
      corpus: Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusUnit),
      units: registrations,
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
  /** Runs before a seller-scoped rebuild transaction opens. */
  beforeSellerTransaction?: ((legalEntityId: string) => Effect.Effect<void, unknown>) | undefined;
  /** The staff writers refuse the writer of a transaction. */
  refuseWriter?: boolean | undefined;
  /** Rewrites the rows of one owner routine call before they are answered. */
  tamper?: ((routine: string, rows: readonly SourceRow[]) => readonly SourceRow[] | 'fail') | null;
}

const makeWorld = Effect.gen(function* makeWorld() {
  const options: WorldOptions = {};
  let committed: OwnerState = { markets: new Map(), revisions: new Map() };
  let working: OwnerState = committed;
  let installed = { legalEntityId: '', tenantId: '' };
  let staffCommitted: readonly StaffOperation[] = [];
  let staffPending: StaffOperation[] = [];
  let generation = 0;
  let revisionIds = 0;
  let invocations = 0;
  const routines: string[] = [];
  const writerTransactions: CoreSearchStaffWriterTransaction[] = [];
  const executors: ScopedTransactionExecutor[] = [];
  const staffCalls: string[] = [];

  const nextRevisionId = () => {
    revisionIds += 1;
    return `44444444-4444-4444-8444-${String(revisionIds).padStart(12, '0')}`;
  };
  const nextInvocationId = () => {
    invocations += 1;
    return `66666666-6666-4666-8666-${String(invocations).padStart(12, '0')}`;
  };
  const put = (market: StoredMarket, revision: StoredRevision) => {
    working = {
      markets: new Map([...working.markets, [market.marketId, market]]),
      revisions: new Map([...working.revisions, [revision.definitionRevisionId, revision]]),
    };
  };
  const answer = (routine: string, rows: readonly SourceRow[]) => {
    const tampered = options.tamper?.(routine, rows) ?? rows;
    return tampered === 'fail'
      ? Effect.fail(routineFailure(`${routine} failed`))
      : Effect.succeed(tampered.map((payload) => ({ payload })));
  };

  const createMarket = (legalEntityId: string, input: CreateRoutineInput) => {
    if (input.sellingLegalEntityRef.resourceId !== legalEntityId) {
      return outcome({ _tag: 'cross_tenant_reference' });
    }
    const existing = working.markets.get(input.marketId);
    if (existing !== undefined) {
      return existing.sellerId === legalEntityId
        ? outcome({
            _tag: 'reused',
            changed: false,
            definitionRevisionId: [...working.revisions.values()].find(
              (revision) => revision.marketId === input.marketId && revision.revision === 1,
            )?.definitionRevisionId,
            generation,
            revision: 1,
          })
        : outcome({ _tag: 'seller_identity_immutable' });
    }
    const definitionRevisionId = nextRevisionId();
    generation += 1;
    put(
      {
        code: input.marketCode,
        headRevisionId: definitionRevisionId,
        marketId: input.marketId,
        sellerId: legalEntityId,
      },
      { ...input, definitionRevisionId, marketId: input.marketId, revision: 1 },
    );
    return outcome({ _tag: 'created', changed: true, definitionRevisionId, generation, revision: 1 });
  };
  const reviseMarket = (legalEntityId: string, input: ReviseRoutineInput) => {
    const market = working.markets.get(input.marketRef.resourceId);
    const head = market === undefined ? undefined : working.revisions.get(market.headRevisionId);
    if (market === undefined || head === undefined || market.sellerId !== legalEntityId) {
      return outcome({ _tag: 'not_found' });
    }
    if (input.expectedRevision !== head.revision) {
      return outcome({ _tag: 'revision_conflict', actualRevision: head.revision });
    }
    if (sameDefinition(head, input)) {
      return outcome({
        _tag: 'revised',
        changed: false,
        definitionRevisionId: head.definitionRevisionId,
        generation,
        previousDefinitionRevisionId: head.definitionRevisionId,
        revision: head.revision,
      });
    }
    const definitionRevisionId = nextRevisionId();
    generation += 1;
    put(
      { ...market, headRevisionId: definitionRevisionId },
      {
        channels: input.channels,
        definitionRevisionId,
        jurisdictions: input.jurisdictions,
        marketId: market.marketId,
        purpose: input.purpose,
        revision: head.revision + 1,
        supportedLocales: input.supportedLocales,
      },
    );
    return outcome({
      _tag: 'revised',
      changed: true,
      definitionRevisionId,
      generation,
      previousDefinitionRevisionId: head.definitionRevisionId,
      revision: head.revision + 1,
    });
  };
  const readDefinition = (legalEntityId: string, input: DefinitionRoutineInput) => {
    const market = working.markets.get(input.marketId);
    const revision = working.revisions.get(input.definitionRevisionId);
    return answer(
      'read_market_staff_index_definition',
      market === undefined || revision === undefined || market.sellerId !== legalEntityId
        ? []
        : [sourceRow(market, revision)],
    );
  };
  const readHeads = (legalEntityId: string, input: HeadsRoutineInput) => {
    const rows = [...working.markets.values()]
      .filter((market) => market.sellerId === legalEntityId && market.marketId > (input.afterMarketId ?? ''))
      .toSorted((left, right) => ordinal(left.marketId, right.marketId))
      .slice(0, input.limit)
      .flatMap((market) => {
        const head = working.revisions.get(market.headRevisionId);
        return head === undefined ? [] : [sourceRow(market, head)];
      });
    return answer(HEADS_ROUTINE, rows);
  };
  const readSellers = (input: SellersRoutineInput) => {
    const sellers = [...new Set([...working.markets.values()].map((market) => market.sellerId))]
      .filter((seller) => seller > (input.afterSellerId ?? ''))
      .toSorted(ordinal)
      .slice(0, input.limit);
    return Effect.succeed(sellers.map((seller) => ({ payload: { sellingLegalEntityRef: sellerRef(seller) } })));
  };

  const routine = (name: string, params: readonly unknown[]) => {
    routines.push(name);
    const [tenant, second, third] = params;
    if (tenant !== installed.tenantId) {
      return Effect.fail(routineFailure('market catalog operation scope mismatch'));
    }
    const legalEntityId = String(second);
    if (name === 'read_market_staff_index_sellers') {
      return installed.legalEntityId === ''
        ? readSellers(decodeSellersRead(second).value)
        : Effect.fail(routineFailure('tenant-wide only'));
    }
    if (legalEntityId !== installed.legalEntityId) {
      return Effect.fail(routineFailure('market catalog operation scope mismatch'));
    }
    const handlers = new Map<string, () => Effect.Effect<readonly object[], SqlError>>([
      ['create_market', () => createMarket(legalEntityId, decodeCreate(third).value)],
      [HEADS_ROUTINE, () => readHeads(legalEntityId, decodeHeadsRead(third).value)],
      // The full history read cannot resolve a lifecycle that ended before the latest revision.
      [HISTORY_ROUTINE, () => Effect.fail(routineFailure('Market lifecycle history is incomplete'))],
      ['read_market_staff_index_definition', () => readDefinition(legalEntityId, decodeDefinitionRead(third).value)],
      ['revise_market_definition', () => reviseMarket(legalEntityId, decodeRevise(third).value)],
    ]);
    return handlers.get(name)?.() ?? Effect.die(`unexpected routine ${name}`);
  };

  const connection = testSqlConnection((sql, params) => {
    const called = /^select \* from "commerce_market_catalog"\."(?<routine>[a-z_]+)"\(/u.exec(sql)?.groups?.['routine'];
    if (called !== undefined) {
      return routine(called, params);
    }
    if (sql === 'BEGIN') {
      working = committed;
      staffPending = [];
    } else if (sql === 'COMMIT') {
      committed = working;
      staffCommitted = [...staffCommitted, ...staffPending];
    } else if (sql === 'ROLLBACK') {
      working = committed;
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
  const db = yield* makeWithDefaults({ relations: defineRelations({}) }).pipe(Effect.provide(context));

  /** The staff corpus as the open transaction sees it: the committed writes and its own. */
  const staged = () => corpusOf([...staffCommitted, ...staffPending]).pipe(Effect.orDie);
  /** The writer of one owner transaction: its writes commit and roll back with it. */
  const writer: CoreSearchStaffWriterService = {
    changeEpoch: Effect.fn('TestStaffWriter.changeEpoch')(function* changeEpoch(command, scope) {
      const corpus = yield* staged();
      const state = yield* corpus.writer(MODULE).changeEpoch(command, scope);
      staffCalls.push(command.kind);
      staffPending.push({ command, kind: 'epoch', scope });
      return state;
    }),
    write: Effect.fn('TestStaffWriter.write')(function* write(input, scope) {
      const corpus = yield* staged();
      const result = yield* corpus.writer(MODULE).write(input, scope);
      staffCalls.push(input.kind);
      staffPending.push({ input, kind: 'write', scope });
      return result;
    }),
  };
  const refusal = new CoreSearchProjectionUnavailable({
    code: 'core_search_projection_unavailable',
    reason: 'The staff writer is unavailable',
  });
  const staffWriters: CoreSearchStaffWritersService = {
    forTransaction: (transaction) =>
      Effect.suspend(() => {
        writerTransactions.push(transaction);
        return options.refuseWriter === true ? Effect.fail(refusal) : Effect.succeed(writer);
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

  /** The context of one handler run beside its services and evidence collector. */
  const runContext = (scope: OperationalScope) => ({
    actionInvocationId: nextInvocationId(),
    compositionRevision,
    scope,
  });
  /** The registered create Action with its canonical service factory, inside `executor`'s transaction. */
  const createIn = (executor: ScopedTransactionExecutor, scope: OperationalScope, input: CreateInput) =>
    Effect.gen(function* runCreateAction() {
      const services = yield* getActionServiceFactory(createMarketAction)(executor, scope, compositionRevision);
      const payload = Schema.decodeUnknownSync(CreateMarketPayloadSchema)(input);
      const { descriptor } = createMarketAction;
      const collector = createActionCollector(
        descriptor.domainEvents,
        MODULE,
        descriptor.accessEvidencePolicy,
        descriptor.auditEvidenceSchema,
      );
      return yield* getActionHandler(createMarketAction)(payload, {
        ...runContext(scope),
        addDomainEvent: collector.addDomainEvent,
        addOutboxMessage: collector.addOutboxMessage,
        recordAuditEvidence: collector.recordAuditEvidence,
        recordDataAccess: collector.recordDataAccess,
        services,
      });
    }).pipe(Effect.provide(NodeCrypto.layer));
  /** The registered revise-definition Action with its canonical service factory. */
  const reviseIn = (executor: ScopedTransactionExecutor, scope: OperationalScope, input: ReviseInput) =>
    Effect.gen(function* runReviseAction() {
      const services = yield* getActionServiceFactory(reviseMarketDefinitionAction)(
        executor,
        scope,
        compositionRevision,
      );
      const payload = Schema.decodeUnknownSync(ReviseMarketDefinitionPayloadSchema)(input);
      const { descriptor } = reviseMarketDefinitionAction;
      const collector = createActionCollector(
        descriptor.domainEvents,
        MODULE,
        descriptor.accessEvidencePolicy,
        descriptor.auditEvidenceSchema,
      );
      return yield* getActionHandler(reviseMarketDefinitionAction)(payload, {
        ...runContext(scope),
        addDomainEvent: collector.addDomainEvent,
        addOutboxMessage: collector.addOutboxMessage,
        recordAuditEvidence: collector.recordAuditEvidence,
        recordDataAccess: collector.recordDataAccess,
        services,
      });
    }).pipe(Effect.provide(NodeCrypto.layer));
  const create = (scope: OperationalScope, input: CreateInput) =>
    inTransaction(scope, (executor) => createIn(executor, scope, input));
  const revise = (scope: OperationalScope, input: ReviseInput) =>
    inTransaction(scope, (executor) => reviseIn(executor, scope, input));

  /** The governed rebuild entry point: short owner transactions of the trusted scope. */
  const rebuild = () =>
    rebuildMarketStaffIndex({
      scope: tenantScope,
      transaction: <Value, Failure>(
        scope: OperationalScope,
        use: (transaction: CoreSearchStaffWriterTransaction) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
      ) =>
        (scope.legalEntityId === undefined || options.beforeSellerTransaction === undefined
          ? Effect.void
          : options.beforeSellerTransaction(scope.legalEntityId)
        ).pipe(Effect.andThen(inTransaction(scope, use))),
    });

  /** What a fresh staff transaction of `legalEntityId` finds. */
  const search = (overrides: Partial<CoreSearchStructuredPageRequestInput>, legalEntityId = sellerId) =>
    corpusOf(staffCommitted).pipe(
      Effect.flatMap((corpus) => corpus.queryPage(request(overrides), authorizedFor(legalEntityId), tenantScope)),
    );
  /** The committed Market heads, as a fresh owner transaction reads them. */
  const owner = () =>
    [...committed.markets.values()].map((market) => ({
      code: market.code,
      marketId: market.marketId,
      revision: committed.revisions.get(market.headRevisionId)?.revision,
    }));
  return {
    create,
    createIn,
    executors,
    inTransaction,
    options,
    owner,
    rebuild,
    revise,
    reviseIn,
    routines,
    search,
    staffCalls,
    writerTransactions,
  };
}).pipe(Effect.scoped);

const createInput = (id = marketId, legalEntityId = sellerId, code = MARKET_CODE): CreateInput => ({
  channels: ['B2C'],
  effectivePeriod: { startsAt: STARTS_AT },
  jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
  lifecycle: 'ACTIVE',
  marketCode: code,
  marketId: id,
  purpose: 'Czech direct commerce',
  reason: 'Initial approved Market definition.',
  sellingLegalEntityRef: sellerRef(legalEntityId),
  supportedLocales: ['cs-CZ'],
});
const reviseInput = (expectedRevisionId: string, expectedRevision = 1, id = marketId): ReviseInput => ({
  channels: ['B2B'],
  effectivePeriod: { startsAt: FEBRUARY },
  expectedCurrentDefinitionRevisionRef: definitionRefOf(expectedRevisionId),
  expectedRevision,
  jurisdictions: [{ code: 'SK', kind: 'COUNTRY' }],
  marketRef: marketRefOf(id),
  purpose: 'Slovak wholesale commerce',
  reason: 'Serve Slovak wholesale.',
  supportedLocales: ['sk-SK'],
});
const unchangedInput = (expectedRevisionId: string): ReviseInput => {
  const { channels, effectivePeriod, jurisdictions, purpose, supportedLocales } = createInput();
  return {
    channels,
    effectivePeriod,
    expectedCurrentDefinitionRevisionRef: definitionRefOf(expectedRevisionId),
    expectedRevision: 1,
    jurisdictions,
    marketRef: marketRefOf(marketId),
    purpose,
    reason: 'Confirm the Market definition.',
    supportedLocales,
  };
};
const FIRST_REVISION = '44444444-4444-4444-8444-000000000001';
const SECOND_REVISION = '44444444-4444-4444-8444-000000000002';

describe('Market staff search registration', () => {
  it('publishes the Market as indexed and every other resource type as nothing to search', () => {
    const byType = new Map(registrations.map((registration) => [registration.unit.resourceType, registration]));
    expect([...byType.keys()].toSorted(ordinal)).toStrictEqual(
      commerceMarketCatalogManifest.publicSurface.resourceTypes.map(({ key }) => key).toSorted(ordinal),
    );
    expect(registrations).toHaveLength(byType.size);
    expect(
      registrations.every(
        ({ unit }) => unit.moduleId === MODULE && unit.writerModuleKey === commerceMarketCatalogManifest.module.id,
      ),
    ).toBe(true);
    expect(staffSearch.find(({ unit }) => unit.resourceType === marketsStaffIndexUnit.resourceType)).toStrictEqual({
      declaration: {
        dimensions: ['legal-entity', 'record-key'],
        exactLookup: true,
        fieldGrantsInexpressible: false,
        legalEntityScope: 'required',
        searchable: true,
      },
      fields: {
        body: [],
        identifiers: ['market-code'],
        secondary: ['jurisdictions', 'channels', 'supported-locales'],
        title: 'purpose',
      },
      unit: marketsStaffIndexUnit,
    });
    const adoption = Object.fromEntries(
      registrations.map(({ declaration, unit }) => [unit.resourceType, admitCoreSearchStaffUnit(declaration)]),
    );
    expect(adoption).toStrictEqual({
      'commerce.market-catalog.market': { kind: 'indexed' },
      'commerce.market-catalog.market-catalog-root': { kind: 'nothing-to-search' },
      'commerce.market-catalog.market-definition-revision': { kind: 'nothing-to-search' },
      'commerce.market-catalog.storefront-association': { kind: 'nothing-to-search' },
    });
  });
});

describe('Market staff search index', () => {
  it.effect('indexes a created Market in the commit of the registered create Action, for its seller only', () =>
    Effect.gen(function* createdMarket() {
      const world = yield* makeWorld;
      expect(yield* world.rebuild()).toStrictEqual({ servingEpoch: '1' });

      const result = yield* world.create(scopeOf(sellerId), createInput());
      expect(result).toMatchObject({ created: true, revision: 1 });
      // The staff writer is the writer of exactly the owner transaction the Action ran in.
      expect(world.writerTransactions.at(-1)).toBe(world.executors.at(-1));
      expect(world.owner()).toStrictEqual([{ code: MARKET_CODE, marketId, revision: 1 }]);
      const pages = yield* Effect.forEach(
        [byCode(MARKET_CODE), lexical('direct'), lexical('b2c'), lexical('cz'), lexical('cs-cz')],
        (overrides) => world.search(overrides),
        { concurrency: 1 },
      );
      expect(pages.map(resources)).toStrictEqual([[marketId], [marketId], [marketId], [marketId], [marketId]]);
      expect(pages[0]?.hits[0]?.document.title).toBe(MARKET_CODE);
      // The staff of another selling Legal Entity sees nothing of it.
      expect(resources(yield* world.search(byCode(MARKET_CODE), otherSellerId))).toStrictEqual([]);
      expect(resources(yield* world.search({}, otherSellerId))).toStrictEqual([]);

      // A Market of the other seller is written in that seller's transaction and seen by its staff only.
      yield* world.create(scopeOf(otherSellerId), createInput(otherMarketId, otherSellerId, OTHER_CODE));
      expect(resources(yield* world.search({}, otherSellerId))).toStrictEqual([otherMarketId]);
      expect(resources(yield* world.search({}))).toStrictEqual([marketId]);
      // A seller cannot create a Market of another seller: the owner refuses before anything is written.
      const foreign = yield* Effect.exit(world.create(scopeOf(sellerId), createInput(otherMarketId, otherSellerId)));
      expect(Exit.isFailure(foreign)).toBe(true);
    }),
  );

  it.effect('indexes a changed revision once and writes nothing for a replayed create or an unchanged revision', () =>
    Effect.gen(function* revisedMarket() {
      const world = yield* makeWorld;
      yield* world.rebuild();
      yield* world.create(scopeOf(sellerId), createInput());
      const written = world.staffCalls.length;
      const writers = world.writerTransactions.length;

      const replay = yield* world.create(scopeOf(sellerId), createInput());
      expect(replay).toMatchObject({ created: false });
      yield* world.revise(scopeOf(sellerId), unchangedInput(FIRST_REVISION));
      // Neither command commits a new revision: no staff writer is asked for and nothing is written.
      expect(world.staffCalls).toHaveLength(written);
      expect(world.writerTransactions).toHaveLength(writers);

      const revised = yield* world.revise(scopeOf(sellerId), reviseInput(FIRST_REVISION));
      expect(revised).toMatchObject({ revision: 2 });
      expect(world.staffCalls.slice(written)).toStrictEqual(['upsert']);
      expect(world.owner()).toStrictEqual([{ code: MARKET_CODE, marketId, revision: 2 }]);
      expect(resources(yield* world.search(lexical('wholesale')))).toStrictEqual([marketId]);
      expect(resources(yield* world.search(lexical('sk-sk')))).toStrictEqual([marketId]);
      // The superseded definition's text left the corpus in the same commit.
      expect(resources(yield* world.search(lexical('direct')))).toStrictEqual([]);
      expect(resources(yield* world.search(lexical('b2c')))).toStrictEqual([]);
      expect(resources(yield* world.search(byCode(MARKET_CODE)))).toStrictEqual([marketId]);
    }),
  );

  it.effect('indexes a February revision from that revision alone, never from the full history read', () =>
    Effect.gen(function* februaryRevision() {
      const world = yield* makeWorld;
      yield* world.rebuild();
      yield* world.create(scopeOf(sellerId), createInput());
      // The owner's history read fails for this Market (its January lifecycle ended before February).
      const revised = yield* world.revise(scopeOf(sellerId), reviseInput(FIRST_REVISION));
      expect(revised).toMatchObject({ revision: 2 });
      expect(world.routines).not.toContain(HISTORY_ROUTINE);
      const [hit] = (yield* world.search(lexical('wholesale'))).hits;
      expect(hit?.document.ref.resourceId).toBe(marketId);
    }),
  );

  it.effect(
    'commits neither the Market nor its entry when the staff writer refuses or the transaction fails later',
    () =>
      Effect.gen(function* rolledBack() {
        const world = yield* makeWorld;
        yield* world.rebuild();

        // The staff writer refuses after the owner wrote the Market: the command fails as a whole.
        world.options.refuseWriter = true;
        const refused = yield* Effect.flip(world.create(scopeOf(sellerId), createInput()));
        expect(Schema.is(MarketAdministrationPersistenceUnavailable)(refused)).toBe(true);
        world.options.refuseWriter = false;
        expect(world.owner()).toStrictEqual([]);
        expect(resources(yield* world.search({}))).toStrictEqual([]);

        // Both writes succeed, then the transaction fails before commit: neither is visible.
        const later = yield* Effect.exit(
          world.inTransaction(scopeOf(sellerId), (executor) =>
            world
              .createIn(executor, scopeOf(sellerId), createInput())
              .pipe(Effect.andThen(Effect.fail('later failure'))),
          ),
        );
        expect(Exit.isFailure(later)).toBe(true);
        expect(world.owner()).toStrictEqual([]);
        expect(resources(yield* world.search({}))).toStrictEqual([]);

        // A revision whose entry is refused leaves the committed revision and its entry as they were.
        yield* world.create(scopeOf(sellerId), createInput());
        world.options.refuseWriter = true;
        expect(Exit.isFailure(yield* Effect.exit(world.revise(scopeOf(sellerId), reviseInput(FIRST_REVISION))))).toBe(
          true,
        );
        world.options.refuseWriter = false;
        expect(world.owner()).toStrictEqual([{ code: MARKET_CODE, marketId, revision: 1 }]);
        expect(resources(yield* world.search(lexical('direct')))).toStrictEqual([marketId]);
        expect(resources(yield* world.search(lexical('wholesale')))).toStrictEqual([]);
      }),
  );

  it.effect('fails a command whose written definition comes back outside its transaction scope', () =>
    Effect.gen(function* restamped() {
      const world = yield* makeWorld;
      yield* world.rebuild();
      world.options.tamper = (routine, rows) =>
        routine === 'read_market_staff_index_definition'
          ? rows.map((row) => ({ ...row, sellingLegalEntityRef: sellerRef(otherSellerId) }))
          : rows;
      expect(Exit.isFailure(yield* Effect.exit(world.create(scopeOf(sellerId), createInput())))).toBe(true);
      expect(world.owner()).toStrictEqual([]);
      expect(resources(yield* world.search({}))).toStrictEqual([]);
      expect(resources(yield* world.search({}, otherSellerId))).toStrictEqual([]);
    }),
  );

  it.effect('rebuilds every persisted Market head of every seller into a new epoch, flipped after the scan', () =>
    Effect.gen(function* rebuiltUnit() {
      const world = yield* makeWorld;
      // Before the first rebuild the unit has no epoch: the live writes commit and store nothing.
      yield* world.create(scopeOf(sellerId), createInput());
      yield* world.create(scopeOf(otherSellerId), createInput(otherMarketId, otherSellerId, OTHER_CODE));
      yield* world.revise(scopeOf(otherSellerId), reviseInput(SECOND_REVISION, 1, otherMarketId));
      expect(resources(yield* world.search({}))).toStrictEqual([]);
      const before = world.staffCalls.length;

      expect(yield* world.rebuild()).toStrictEqual({ servingEpoch: '1' });
      expect(world.staffCalls.slice(before)).toStrictEqual(['begin', 'upsert', 'upsert', 'flip']);
      // The never-edited Market and the revised one, each in its seller's corpus view.
      expect(resources(yield* world.search(byCode(MARKET_CODE)))).toStrictEqual([marketId]);
      expect(resources(yield* world.search(lexical('wholesale'), otherSellerId))).toStrictEqual([otherMarketId]);
      expect(resources(yield* world.search(lexical('direct'), otherSellerId))).toStrictEqual([]);
      // Every seller page ran in a transaction of that seller.
      expect(world.writerTransactions.slice(-4).map(({ scope }) => scope.legalEntityId)).toStrictEqual([
        undefined,
        sellerId,
        otherSellerId,
        undefined,
      ]);
    }),
  );

  it.effect('keeps a live revision committed during the rebuild over the stale head the scan read', () =>
    Effect.gen(function* concurrentRevision() {
      const world = yield* makeWorld;
      yield* world.rebuild();
      yield* world.create(scopeOf(sellerId), createInput());
      let stale: readonly SourceRow[] = [];
      world.options.tamper = (routine, rows) => {
        if (routine === HEADS_ROUTINE && stale.length === 0) {
          stale = rows;
        }
        return rows;
      };
      // Capture the head the scan would read, then revise it live after the rebuild began.
      yield* world.rebuild();
      world.options.tamper = (routine, rows) => (routine === HEADS_ROUTINE ? stale : rows);
      world.options.beforeSellerTransaction = () =>
        world.revise(scopeOf(sellerId), reviseInput(FIRST_REVISION)).pipe(Effect.asVoid);

      expect(yield* world.rebuild()).toStrictEqual({ servingEpoch: '3' });
      expect(world.owner()).toStrictEqual([{ code: MARKET_CODE, marketId, revision: 2 }]);
      expect(resources(yield* world.search(lexical('wholesale')))).toStrictEqual([marketId]);
      expect(resources(yield* world.search(lexical('direct')))).toStrictEqual([]);
    }),
  );

  it.effect('leaves the serving epoch when the scan fails, is incomplete or meets a foreign row', () =>
    Effect.gen(function* failedRebuild() {
      const world = yield* makeWorld;
      yield* world.create(scopeOf(sellerId), createInput());
      yield* world.create(scopeOf(otherSellerId), createInput(otherMarketId, otherSellerId, OTHER_CODE));
      expect(yield* world.rebuild()).toStrictEqual({ servingEpoch: '1' });
      yield* world.revise(scopeOf(sellerId), reviseInput(FIRST_REVISION));
      const tampers: readonly ((rows: readonly SourceRow[]) => readonly SourceRow[] | 'fail')[] = [
        () => 'fail',
        // A mixed-tenant page.
        (rows) => rows.map((row) => ({ ...row, marketRef: marketRefOf(row.marketRef.resourceId, foreignTenantId) })),
        (rows) =>
          rows.map((row) => ({
            ...row,
            definitionRevisionRef: definitionRefOf(row.definitionRevisionRef.resourceId, foreignTenantId),
          })),
        // A row of the wrong seller.
        (rows) => rows.map((row) => ({ ...row, sellingLegalEntityRef: sellerRef(otherSellerId) })),
        // A revision of another Market, and a revision that is not the Market's head.
        (rows) => rows.map((row) => ({ ...row, definitionMarketId: otherMarketId })),
        (rows) => rows.map((row) => ({ ...row, currentDefinitionRevisionId: FIRST_REVISION })),
        // A page that repeats a row is not a keyset page.
        (rows) => [...rows, ...rows],
      ];
      const outcomes = yield* Effect.forEach(
        tampers,
        (tamper) => {
          world.options.tamper = (routine, rows) => (routine === HEADS_ROUTINE ? tamper(rows) : rows);
          return Effect.exit(world.rebuild());
        },
        { concurrency: 1 },
      );
      world.options.tamper = null;
      expect(outcomes.map(Exit.isFailure)).toStrictEqual([true, true, true, true, true, true, true]);
      // The epoch served before still serves both sellers, with the live revision.
      expect(resources(yield* world.search(lexical('wholesale')))).toStrictEqual([marketId]);
      expect(resources(yield* world.search(byCode(OTHER_CODE), otherSellerId))).toStrictEqual([otherMarketId]);
      expect(yield* world.rebuild()).toStrictEqual({ servingEpoch: '9' });
    }),
  );
});
