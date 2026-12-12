import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CoreSearchStructuredBinding, OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import {
  admitCoreSearchStaffRegistration,
  coreSearchStaffRegistrationFingerprint,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import type {
  CoreSearchStaffAdoption,
  CoreSearchStaffAuthorization,
  CoreSearchStaffEpochState,
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffEpochCommandInput,
  CoreSearchStaffWritersService,
} from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffNotProvisioned } from '@app/core-runtime/search/foundation/staff-not-provisioned';
import type { CoreSearchStaffWriterService } from '@app/core-runtime/search/foundation/staff-writer';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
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
import { getActionServiceFactory, installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { describe, expect, it } from 'effect-rstest';

import { CreateContentPayloadSchema } from '../../shared/action-contracts.ts';
import { ContentUnavailable } from '../../shared/content-errors.ts';
import { contentRevisionResourceDescriptor } from '../../shared/resources/content-revision.ts';
import { contentVariantResourceDescriptor } from '../../shared/resources/content-variant.ts';
import { contentResourceDescriptor } from '../../shared/resources/content.ts';
import { createContentAction } from '../../src/actions/create-content.action.ts';
import { createVariantAction } from '../../src/actions/create-variant.action.ts';
import { renameContentAction } from '../../src/actions/rename-content.action.ts';
import { saveRevisionAction } from '../../src/actions/save-revision.action.ts';
import { contentManagementListRead } from '../../src/api/content-management-list.read.ts';
import { contentStaffIndexUnit } from '../../src/search/content.staff-index.ts';
import { firstBuildContentStaffIndex } from '../../src/services/content-staff-index.service.ts';
import type { ContentStaffRebuildTransactions } from '../../src/services/content-staff-index.service.ts';
import { contentAuthoringService } from '../../src/services/content-authoring.service.ts';
import { contentManifest } from '../../vertical.manifest.ts';

/*
 * The Content unit of the OntOS Search staff corpus (F-3, F-8), proven on both sides of a commit.
 * The owner database below keeps the Content table and the staff corpus as one committed state: a
 * transaction runs the real authoring service on Drizzle over a scripted connection that reads
 * committed Content plus its own changes, its staff writes run on Core's in-memory staff corpus
 * (the oracle of the Core routines) rebuilt from every committed staff write, and only a
 * successful transaction publishes its Content changes and its staff writes together.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const companyA = '30000000-0000-4000-8000-00000000000a';
const principalId = '40000000-0000-4000-8000-000000000001';
const RUNTIME_ROLE = 'ontos_runtime';
const CONSUMER = 'ontos-search';
const MODULE = contentStaffIndexUnit.writerModuleKey;

const decodePrincipal = Schema.decodeSync(TrustedPrincipalContextSchema);
const principalInput = {
  authBindingId: '40000000-0000-4000-8000-000000000002',
  authContextRef: 'better-auth-session:content-staff-index-test',
  authMethod: 'session',
  principalId,
  tenantId,
} as const;
/** Content Actions and the rebuild run tenant-wide: Content refuses a legal entity. */
const tenantScope: OperationalScope = { ...decodePrincipal(principalInput), correlationId: 'content-staff-index' };
/** A staff read with company A selected. */
const companyScope: OperationalScope = {
  ...decodePrincipal({ ...principalInput, legalEntityId: companyA }),
  correlationId: 'content-staff-index',
};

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
const lexicalScopeInput = {
  actualLanguage: 'cs',
  consumer: CONSUMER,
  consumerScope: 'staff-corpus',
  tenantId,
} as const;
const lexicalScope = Schema.decodeSync(LexicalScopeSchema)(lexicalScopeInput);
const binding: CoreSearchStructuredBinding = {
  fingerprint: profileFingerprint,
  lexicalScope,
  profile,
  slicePin: coreSearchStableJson(lexicalScope),
};
const corpusInput = {
  moduleId: CONSUMER,
  projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: CONSUMER },
  resourceType: 'ontos-search.entry',
  tenantId,
} as const;

/** Content's registrations exactly as the deployment contract publishes them (the installed contract). */
const registrations = projectOntosStaffSearchRegistrations(contentManifest) ?? [];
const contentRegistration = registrations.find(({ unit }) => unit.resourceType === contentStaffIndexUnit.resourceType);
if (contentRegistration === undefined) {
  throw new Error('Content registers no staff search unit for a Content');
}
const makeCorpus = makeInMemoryCoreSearchStaffCorpus({
  binding,
  corpus: Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusInput),
  units: registrations,
});

/** A staff caller whose Content LIST decision admits them tenant-wide (or, `false`, not at all). */
const readerOf = (tenantWide: boolean): CoreSearchStaffAuthorization => ({
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [],
      predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] },
      registrationFingerprint: coreSearchStaffRegistrationFingerprint(contentRegistration, profileFingerprint),
      tenantWide,
      unit: contentStaffIndexUnit,
    },
  ],
});

type Query = { readonly code: string } | { readonly text: string };
const pageRequest = (query: Query): CoreSearchStructuredPageRequestInput => ({
  binding: 'content-staff-index-test',
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint,
  unit: corpusInput,
  ...('code' in query
    ? { codes: { compatibility: 'strict', prefix: false, probes: [query.code] } }
    : {
        lexical: {
          query: query.text,
          request: {
            policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
            rules: [],
            scope: lexicalScopeInput,
            slots: [{ alternatives: [{ kind: 'token', text: query.text }], id: 'slot-0' }],
          },
        },
      }),
});
type AuthoringServices = Effect.Success<ReturnType<typeof contentAuthoringService>>;

const hitIds = (page: CoreSearchStructuredPage): readonly string[] =>
  page.hits.map(({ document }) => document.ref.resourceId);

/* The owner database ---------------------------------------------------------------------------- */

interface ContentRow {
  readonly id: string;
  readonly internal_name: string;
  readonly kind: string;
  readonly tenant_id: string;
  readonly version: number;
}

/**
 * A committed staff step, with every epoch token in its canonical form: the token the corpus first
 * handed out for it. Core hands out each epoch token once from one sequence, so a replay into a fresh
 * corpus receives other tokens; `EpochTokens` translates between the two.
 */
type StaffStep =
  | {
      readonly command: CoreSearchStaffEpochCommandInput;
      readonly kind: 'epoch';
      /** The canonical epoch a `begin` opened. */
      readonly opened?: string | undefined;
      readonly scope: OperationalScope;
    }
  | { readonly input: CoreSearchStaffEntryWriteInput; readonly kind: 'write'; readonly scope: OperationalScope };

/** The canonical epoch tokens of the committed steps and the tokens one replayed corpus gave them. */
interface EpochTokens {
  readonly actual: Map<string, string>;
  readonly canonical: Map<string, string>;
}
const actualToken = (tokens: EpochTokens, token: string): string => tokens.actual.get(token) ?? token;
const canonicalToken = (tokens: EpochTokens, token: string): string => tokens.canonical.get(token) ?? token;
const linkToken = (tokens: EpochTokens, canonical: string, actual: string): void => {
  tokens.actual.set(canonical, actual);
  tokens.canonical.set(actual, canonical);
};
const actualCommand = (tokens: EpochTokens, command: CoreSearchStaffEpochCommandInput) =>
  command.kind === 'flip'
    ? {
        ...command,
        expectedEpoch: actualToken(tokens, command.expectedEpoch),
        nextEpoch: actualToken(tokens, command.nextEpoch),
      }
    : command;
const actualWrite = (tokens: EpochTokens, input: CoreSearchStaffEntryWriteInput): CoreSearchStaffEntryWriteInput =>
  input.kind === 'upsert' && input.rebuildEpoch !== undefined
    ? { ...input, rebuildEpoch: actualToken(tokens, input.rebuildEpoch) }
    : input;
const canonicalState = (tokens: EpochTokens, state: CoreSearchStaffEpochState): CoreSearchStaffEpochState => {
  const servingEpoch = canonicalToken(tokens, state.servingEpoch);
  return state.buildingEpoch === undefined
    ? { servingEpoch }
    : { buildingEpoch: canonicalToken(tokens, state.buildingEpoch), servingEpoch };
};

interface OpenTransaction {
  readonly changes: Map<string, ContentRow>;
  readonly corpus: InMemoryCoreSearchStaffCorpus;
  readonly staff: StaffStep[];
  readonly tokens: EpochTokens;
}

/** Publishes a committed step into a replayed corpus, linking the epoch a `begin` opens to its canonical token. */
const publish = (corpus: InMemoryCoreSearchStaffCorpus, tokens: EpochTokens, step: StaffStep) => {
  const writer = corpus.writer(MODULE);
  if (step.kind === 'write') {
    return Effect.asVoid(writer.write(actualWrite(tokens, step.input), step.scope));
  }
  return writer.changeEpoch(actualCommand(tokens, step.command), step.scope).pipe(
    Effect.tap(({ buildingEpoch }) =>
      Effect.sync(() => {
        if (step.opened !== undefined && buildingEpoch !== undefined) {
          linkToken(tokens, step.opened, buildingEpoch);
        }
      }),
    ),
    Effect.asVoid,
  );
};

/** Keeps a staff step the corpus accepted, to publish with its transaction. */
const recordStep = (state: OpenTransaction, step: StaffStep) =>
  Effect.sync(() => {
    state.staff.push(step);
  });

/** The Core staff writer of one open transaction: the corpus of that transaction, bound to Content. */
const staffWriterOf = (state: OpenTransaction): CoreSearchStaffWriterService => ({
  alias: () => Effect.die('Content writes no staff alias'),
  changeEpoch: (command, scope) =>
    state.corpus
      .writer(MODULE)
      .changeEpoch(actualCommand(state.tokens, command), scope)
      .pipe(
        Effect.map((epochs) => canonicalState(state.tokens, epochs)),
        Effect.tap((epochs) =>
          recordStep(state, {
            command,
            kind: 'epoch',
            opened: command.kind === 'flip' ? undefined : epochs.buildingEpoch,
            scope,
          }),
        ),
      ),
  write: (input, scope) =>
    state.corpus
      .writer(MODULE)
      .write(actualWrite(state.tokens, input), scope)
      .pipe(Effect.tap(() => recordStep(state, { input, kind: 'write', scope }))),
});

/** The column names of one comma-separated SQL list of quoted identifiers, in order. */
const identifiers = (list: string): readonly string[] =>
  list.split(',').map((item) => item.trim().split('.').at(-1)?.replaceAll('"', '') ?? '');
/** The text between `from` and the next `to` of a statement. */
const between = (sql: string, from: string, to: string): string => {
  const start = sql.indexOf(from) + from.length;
  const end = to === '' ? sql.length : sql.indexOf(to, start);
  return sql.slice(start, end);
};

/** The listed columns of rows, as objects in the order the statement lists them. */
const projected = (columns: readonly string[], rows: readonly ContentRow[]): readonly object[] =>
  rows.map((row) => {
    const stored = new Map<string, number | string>(Object.entries(row));
    return Object.fromEntries(columns.map((column) => [column, stored.get(column)]));
  });
/** The text of statement parameter `$n`. */
const parameterText = (params: readonly unknown[], token: string): string =>
  String(params[Number(token.trim().slice(1)) - 1]);

const makeOwnerDatabase = Effect.fn('ContentStaffIndexTest.ownerDatabase')(function* ownerDatabase(options: {
  readonly provisioned: boolean;
}) {
  const committed = new Map<string, ContentRow>();
  const committedStaff: StaffStep[] = [];
  /** The one open transaction, when there is one. */
  const opened: OpenTransaction[] = [];
  const created: string[] = [];
  const visible = (): ReadonlyMap<string, ContentRow> =>
    new Map([...committed, ...opened.flatMap(({ changes }) => [...changes])]);
  const stage = (row: ContentRow) => {
    for (const { changes } of opened) {
      changes.set(row.id, row);
    }
    return row;
  };
  const insert = (sql: string, params: readonly unknown[]): ContentRow => {
    const columns = identifiers(between(sql, '" (', ') values ('));
    const values = between(sql, ') values (', ') returning').split(',');
    const assignedText = (column: string): string => parameterText(params, values[columns.indexOf(column)] ?? '');
    created.push(`00000000-0000-4000-8000-${(created.length + 1).toString().padStart(12, '0')}`);
    return stage({
      id: created.at(-1) ?? '',
      internal_name: assignedText('internal_name'),
      kind: assignedText('kind'),
      tenant_id: assignedText('tenant_id'),
      version: 1,
    });
  };
  const update = (sql: string, params: readonly unknown[]): readonly ContentRow[] => {
    const [nameToken = '', versionToken = '', , idToken = ''] = sql.split(' ').filter((word) => word.startsWith('$'));
    const stored = visible().get(parameterText(params, idToken.replaceAll(')', '')));
    return stored === undefined
      ? []
      : [
          stage({
            ...stored,
            internal_name: parameterText(params, nameToken.replaceAll(',', '')),
            version: Number(parameterText(params, versionToken)),
          }),
        ];
  };
  const select = (sql: string, params: readonly unknown[]): readonly object[] => {
    const after = sql.includes('"content"."id" >') ? parameterText(params, '$2') : '';
    const limit = Number(params.at(-1));
    const rows = [...visible().values()]
      .filter(({ id }) => id > after)
      .toSorted((left, right) => left.id.localeCompare(right.id))
      .slice(0, limit);
    return projected(identifiers(between(sql, 'select ', ' from ')), rows);
  };
  const execute = (sql: string, params: readonly unknown[]): readonly object[] => {
    if (sql === 'select current_user::text as role') {
      return [{ role: RUNTIME_ROLE }];
    }
    if (sql.includes("current_setting('ontos.tenant_id'")) {
      return [{ legal_entity_id: '', role: RUNTIME_ROLE, tenant_id: tenantId }];
    }
    const returned = identifiers(between(sql, ' returning ', ''));
    if (sql.startsWith('insert into "content"."content"')) {
      return projected(returned, [insert(sql, params)]);
    }
    if (sql.startsWith('update "content"."content"')) {
      return projected(returned, update(sql, params));
    }
    return sql.startsWith('select') && sql.includes('from "content"."content"') ? select(sql, params) : [];
  };
  const connection = testSqlConnection((sql, params) => Effect.sync(() => execute(sql, params)));
  const database = yield* makeWithDefaults().pipe(
    Effect.provide(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))),
  );
  const notProvisioned = new CoreSearchStaffNotProvisioned({
    code: 'core_search_staff_not_provisioned',
    reason: 'the tenant has no OntOS Search corpus',
  });
  /** The staff writers of the deployment: the writer of the open transaction, or Core's refusal before provisioning. */
  const writers: CoreSearchStaffWritersService = {
    forTransaction: () =>
      Effect.suspend(() => {
        const [state] = opened;
        if (!options.provisioned) {
          return Effect.fail(notProvisioned);
        }
        return state === undefined
          ? Effect.die('A staff writer was asked for outside an open transaction')
          : Effect.succeed(staffWriterOf(state));
      }),
  };
  /** A fresh corpus holding exactly the committed staff steps, with the tokens its replay gave their epochs. */
  const replayed = Effect.gen(function* replayCommitted() {
    const corpus = yield* makeCorpus;
    const tokens: EpochTokens = { actual: new Map(), canonical: new Map() };
    yield* Effect.forEach(committedStaff, (step) => publish(corpus, tokens, step), { discard: true });
    return { corpus, tokens };
  }).pipe(Effect.orDie);
  const begin = replayed.pipe(
    Effect.flatMap(({ corpus, tokens }) =>
      Effect.sync(() => {
        opened.splice(0, opened.length, { changes: new Map(), corpus, staff: [], tokens });
      }),
    ),
  );
  const close = (commit: boolean) =>
    Effect.sync(() => {
      for (const state of commit ? opened : []) {
        for (const [id, row] of state.changes) {
          committed.set(id, row);
        }
        committedStaff.push(...state.staff);
      }
      opened.splice(0);
    });
  /** One business transaction in the Tenant scope; it commits when `work` succeeds and rolls back otherwise. */
  const transact = <Value, Failure>(
    work: (executor: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
  ): Effect.Effect<Value, Failure> =>
    begin.pipe(
      Effect.andThen(
        database
          .transaction((transaction) =>
            installOperationalScope(transaction, tenantScope).pipe(Effect.orDie, Effect.flatMap(work)),
          )
          .pipe(Effect.catchTag('SqlError', Effect.die)),
      ),
      Effect.tap(() => close(true)),
      Effect.tapError(() => close(false)),
      Effect.provideService(CoreSearchStaffWriters, writers),
    );
  /** The authoring services of one business transaction, as the Content Actions get them. */
  const author = <Value, Failure>(
    work: (services: AuthoringServices) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
  ) => transact((executor) => contentAuthoringService(executor, tenantScope).pipe(Effect.flatMap(work)));
  const rebuildTransactions: ContentStaffRebuildTransactions = (body) => transact(body);
  /** Reads the committed corpus. */
  const search = (query: Query, scope: OperationalScope = tenantScope, tenantWide = true) =>
    replayed.pipe(
      Effect.flatMap(({ corpus }) => corpus.queryPage(pageRequest(query), readerOf(tenantWide), scope)),
      Effect.map(hitIds),
      Effect.orDie,
    );
  return {
    author,
    committed,
    committedStaff,
    /** Rebuilds the unit through `transactions` (the database's own by default) with the deployment's writers. */
    rebuild: (transactions: ContentStaffRebuildTransactions = rebuildTransactions, scope = tenantScope) =>
      firstBuildContentStaffIndex(transactions, scope).pipe(Effect.provideService(CoreSearchStaffWriters, writers)),
    rebuildTransactions,
    search,
  };
});

const isContentUnavailable = Schema.is(ContentUnavailable);

/** A database whose Content unit already serves an (empty) epoch, as after the first rebuild. */
const servingDatabase = makeOwnerDatabase({ provisioned: true }).pipe(Effect.tap((database) => database.rebuild()));

/** The create input of a Content without a subject, as a decoded create payload gives it. */
const create = (internalName: string, kind: 'ARTICLE' | 'PAGE' = 'PAGE') => {
  const payload = Schema.decodeSync(CreateContentPayloadSchema)({ internalName, kind });
  return { internalName, kind, principalId, subject: payload.subject };
};

describe('Content OntOS Search staff index', () => {
  it('registers the three Content resource types: Content and a revision indexed tenant-scoped, a variant nothing to search', () => {
    expect(registrations.map(({ unit }) => unit.resourceType).toSorted()).toEqual(
      [contentResourceDescriptor, contentRevisionResourceDescriptor, contentVariantResourceDescriptor]
        .map(({ key }) => key)
        .toSorted(),
    );
    expect(
      registrations.every(
        ({ declaration, unit }) =>
          declaration.legalEntityScope === 'forbidden' &&
          !new Set<string>(declaration.dimensions).has('legal-entity') &&
          unit.moduleId === MODULE &&
          unit.writerModuleKey === MODULE,
      ),
    ).toBe(true);
    const adoption = new Map<string, CoreSearchStaffAdoption>(
      registrations.map((registration) => [
        registration.unit.resourceType,
        admitCoreSearchStaffRegistration(registration),
      ]),
    );
    expect(adoption.get(contentResourceDescriptor.key)).toStrictEqual({ kind: 'indexed' });
    // A revision is decided under its preview read, whose access target is the revision's variant.
    expect(adoption.get(contentRevisionResourceDescriptor.key)).toStrictEqual({ kind: 'indexed' });
    expect(adoption.get(contentVariantResourceDescriptor.key)?.kind).not.toBe('indexed');
    // The Content unit is bound to the owner's own Content list: that read's declaration, its tenant scope,
    // and no field read group, so every listed field (name, kind, id) is shown to every caller it lists to.
    expect(contentRegistration.listRead).toStrictEqual({
      accessDeclaration: contentManagementListRead.descriptor.accessDeclaration,
      accessFieldGroups: [],
      fieldGates: [
        { field: 'content-id', gates: [] },
        { field: 'internal-name', gates: [] },
        { field: 'kind', gates: [] },
      ],
      readKey: 'commerce.content.api.content-management-list',
    });
    expect(contentManagementListRead.descriptor.legalEntityScope).toBe(
      contentRegistration.declaration.legalEntityScope,
    );
  });

  it('gives every Action that writes Content the authoring services that write its staff entry', () => {
    expect(getActionServiceFactory(createContentAction)).toBe(contentAuthoringService);
    expect(getActionServiceFactory(renameContentAction)).toBe(contentAuthoringService);
    expect(getActionServiceFactory(createVariantAction)).toBe(contentAuthoringService);
    expect(getActionServiceFactory(saveRevisionAction)).toBe(contentAuthoringService);
  });

  it.effect('writes the entry of a created Content in its commit, without a legal entity', () =>
    Effect.gen(function* createdContent() {
      const database = yield* servingDatabase;
      const { contentId } = yield* database.author((services) => services.createContent(create('Obchodni podminky')));
      expect(yield* database.search({ text: 'obchodni' })).toEqual([contentId]);
      expect(yield* database.search({ code: contentId })).toEqual([contentId]);
      expect(yield* database.search({ text: 'page' })).toEqual([contentId]);
      // A tenant-scoped entry is seen under any company selection by a tenant-wide decision, and never without one.
      expect(yield* database.search({ text: 'obchodni' }, companyScope)).toEqual([contentId]);
      expect(yield* database.search({ text: 'obchodni' }, tenantScope, false)).toEqual([]);
      const written = database.committedStaff.flatMap((step) => (step.kind === 'write' ? [step.input] : []));
      expect(written).toHaveLength(1);
      expect(written[0]).toMatchObject({
        columns: { listAccess: { recordKey: contentId }, unit: contentStaffIndexUnit },
      });
      expect(written[0]?.kind === 'upsert' && Object.hasOwn(written[0].columns, 'legalEntityId')).toBe(false);
    }),
  );

  it.effect('replaces the indexed name in the commit of a rename', () =>
    Effect.gen(function* renamedContent() {
      const database = yield* servingDatabase;
      const { contentId, version } = yield* database.author((services) => services.createContent(create('Doprava')));
      yield* database.author((services) => services.renameContent(contentId, 'Platba', version + 1));
      expect(yield* database.search({ text: 'doprava' })).toEqual([]);
      expect(yield* database.search({ text: 'platba' })).toEqual([contentId]);
    }),
  );

  it.effect('commits neither the Content nor its entry when the business transaction rolls back', () =>
    Effect.gen(function* rolledBack() {
      const database = yield* servingDatabase;
      const { contentId, version } = yield* database.author((services) => services.createContent(create('Reklamace')));
      const failed = yield* Effect.flip(
        database.author((services) =>
          services.createContent(create('Vraceni')).pipe(Effect.andThen(Effect.fail('rolled back' as const))),
        ),
      );
      expect(failed).toBe('rolled back');
      const renamed = yield* Effect.flip(
        database.author((services) =>
          services
            .renameContent(contentId, 'Zaruka', version + 1)
            .pipe(Effect.andThen(Effect.fail('rolled back' as const))),
        ),
      );
      expect(renamed).toBe('rolled back');
      expect(database.committed.size).toBe(1);
      expect(yield* database.search({ text: 'vraceni' })).toEqual([]);
      expect(yield* database.search({ text: 'zaruka' })).toEqual([]);
      expect(yield* database.search({ text: 'reklamace' })).toEqual([contentId]);
    }),
  );

  it.effect('refuses a Content change when Core has not provisioned the corpus, and keeps nothing', () =>
    Effect.gen(function* notProvisioned() {
      const database = yield* makeOwnerDatabase({ provisioned: false });
      const failure = yield* Effect.flip(database.author((services) => services.createContent(create('Kontakt'))));
      expect(isContentUnavailable(failure)).toBe(true);
      expect(database.committed.size).toBe(0);
    }),
  );

  it.effect('resumes an interrupted Content first build and serves every record', () =>
    Effect.gen(function* rebuilt() {
      const database = yield* makeOwnerDatabase({ provisioned: true });
      // Created before the unit served any epoch: nothing reached the corpus.
      const created = yield* Effect.all(
        ['Alfa', 'Beta', 'Gama'].map((name) =>
          database.author((services) => services.createContent(create(name, 'ARTICLE'))),
        ),
        { concurrency: 1 },
      );
      expect(yield* database.search({ text: 'alfa' })).toEqual([]);
      // The first backfill transaction (after the one that opens the epoch) fails.
      const calls: string[] = [];
      const failing: ContentStaffRebuildTransactions = (body) =>
        Effect.suspend(() => {
          calls.push('transaction');
          return calls.length === 2
            ? Effect.fail(new ContentUnavailable({ code: 'content_persistence_unavailable' }))
            : database.rebuildTransactions(body);
        });
      const refused = yield* Effect.flip(database.rebuild(failing));
      expect(isContentUnavailable(refused)).toBe(true);
      expect(yield* database.search({ text: 'alfa' })).toEqual([]);
      // A fresh pass reuses the epoch the failed attempt opened and flips it after replaying the backfill.
      const state = yield* database.rebuild();
      expect(state.buildingEpoch).toBeUndefined();
      expect(state.servingEpoch).not.toBe('0');
      expect(yield* database.search({ text: 'article' })).toEqual(created.map(({ contentId }) => contentId));
      expect(yield* database.search({ text: 'beta' })).toEqual([created[1]?.contentId]);
      // Content is a Tenant record: no rebuild runs with a legal entity.
      expect(
        isContentUnavailable(yield* Effect.flip(database.rebuild(database.rebuildTransactions, companyScope))),
      ).toBe(true);
    }),
  );
});
