import {
  defineDatabaseIdentityEnrollment,
  TrustedPrincipalContextSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { defineRelations } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Layer, Option, Schema } from 'effect';
import type { PlatformError } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';
import { describe, expect, it } from 'effect-rstest';
import { ConfigurationTargetSchema } from '../../shared/configuration/policy.ts';
import {
  ConfigurationPersistenceUnavailable,
  InvalidConfigurationWrite,
  InvocationConflict,
  StaleDraft,
  StaleGeneration,
  StaleValidation,
} from '../../src/configuration/lifecycle/errors.ts';
import {
  ConfigurationJsonSchema,
  fingerprintConfigurationSection,
} from '../../src/configuration/lifecycle/fingerprint.ts';
import { makeConfigurationRepository } from '../../src/configuration/persistence/configuration-persistence.ts';
import type {
  ConfigurationStorageCodecs,
  LoadLockedDraft,
  SaveDraftInput,
  WithCurrentAssessment,
} from '../../src/configuration/persistence/configuration-persistence.ts';

import { BUSINESS_DEFAULTS_VERSION } from '../../src/configuration/policy/defaults.ts';

const fixtureEnrollment = defineDatabaseIdentityEnrollment([]);

const tenantId = 'c38052e3-8ef9-47a6-9070-e9c381afa812';
const principalId = 'b7aef147-023e-450e-889b-df0650604500';
const firstInvocation = '5584903d-2331-4832-9070-027242943585';
const secondInvocation = 'eb940d70-c39b-4b6a-aca9-3dc2efdc3791';
const firstRevision = '627aa9e8-44e1-4f82-a31e-295abaf1801d';
const secondRevision = '33cc6b27-d98b-4d15-b7b1-bb668cd2d71a';
const ruleList = Schema.Array(Schema.String).check(
  Schema.isMaxLength(200),
  Schema.makeFilter((rules) => new Set(rules).size === rules.length),
);
const lexiconLayerFields = { definitions: Schema.Array(Schema.String), retirements: Schema.Array(Schema.String) };
const lexicon = Schema.Struct({
  layers: Schema.Array(
    Schema.Union([
      ConfigurationTargetSchema.members[0].mapFields((fields) => ({ ...fields, ...lexiconLayerFields })),
      ConfigurationTargetSchema.members[1].mapFields((fields) => ({ ...fields, ...lexiconLayerFields })),
    ]),
  ),
  schemaVersion: Schema.Literal(1),
});
const basisSchema = Schema.Struct({
  owner: Schema.Struct({ revision: Schema.NumberFromString }),
  scopes: Schema.Array(Schema.String),
});
const codecs: ConfigurationStorageCodecs<
  typeof lexicon.Type,
  typeof ruleList.Type,
  typeof basisSchema.Type,
  string,
  string
> = {
  basis: basisSchema,
  lexicon,
  merchandisingRules: ruleList,
  problem: Schema.Literal('NOT_READY'),
  warning: Schema.Literal('LIMIT'),
};
type Draft = SaveDraftInput<typeof lexicon.Type, typeof ruleList.Type>;
const input: Draft = {
  actionInvocationId: firstInvocation,
  businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
  editedSection: 'OPTIONS',
  editedTarget: { kind: 'TENANT' },
  expectedDraftVersion: 0,
  sections: {
    lexicon: { layers: [], schemaVersion: 1 },
    merchandising: { layers: [], schemaVersion: 1 },
    options: { layers: [{ kind: 'TENANT', options: { membershipMode: 'RANK_ONLY' } }], schemaVersion: 1 },
  },
};

interface RenderedStatement {
  readonly params: readonly unknown[];
  readonly sql: string;
}
const heads = '"configuration_heads"';
const sectionTable = '"configuration_sections"';
const revisionTable = '"configuration_revisions"';
const runtimeRole = 'ontos_runtime';
const scope = trustVerifiedGatewayPrincipalContext(
  {
    ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      authBindingId: firstInvocation,
      authContextRef: 'search-config-test',
      authMethod: 'session',
      principalId,
      tenantId,
    }),
    correlationId: 'search-config-test',
  },
  'a'.repeat(64),
);
const relations = defineRelations({});
const timestamp = '2026-12-04T10:00:00.000Z';

/** Exercise the real scoped executor and SQL renderer against scripted persisted rows. */
interface StoredRevisionFixture {
  readonly actionInvocationId: unknown;
  readonly revisionId: string;
  readonly revisionNumber: unknown;
}
const scopedRepository = (executor: Parameters<typeof makeConfigurationRepository>[0], principal = principalId) =>
  makeConfigurationRepository(executor, { codecs, principalId: principal });
const readStale = <T>(value: T) => {
  if (Schema.is(StaleDraft)(value)) {
    const narrowed: StaleDraft = value;
    return [narrowed._tag, narrowed.current, narrowed.expected];
  }
  return null;
};

const maximumCounter = 2_147_483_647;
const headUpdates = (statements: readonly RenderedStatement[]) =>
  statements.filter(({ sql }) => sql.startsWith('update') && sql.includes(heads));
const validationTable = '"configuration_validations"';
const activationTable = '"configuration_activations"';
const retirementTable = '"lexicon_rule_retirements"';
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
const transportJson = Schema.decodeUnknownSync(Schema.Union([Schema.fromJsonString(Schema.Json), Schema.Json]));
const insertRows = ({ params, sql }: RenderedStatement) => {
  const { columns = '', values = '' } =
    /\((?<columns>[^()]*)\) values (?<values>.*?)(?: on conflict| returning|$)/u.exec(sql)?.groups ?? {};
  return [...values.matchAll(/\((?<tuple>[^()]*)\)/gu)].map(({ groups }) =>
    Object.fromEntries(
      columns.split(',').map((column, i) => {
        const key = column
          .trim()
          .replaceAll('"', '')
          .replaceAll(/_(?<letter>[a-z])/gu, (_, char: string) => char.toUpperCase());
        const position = Number(groups?.['tuple']?.split(',')[i]?.trim().slice(1));
        return [key, Schema.decodeUnknownSync(Schema.Json)(params[position - 1] ?? null)];
      }),
    ),
  );
};
const insertValues = (statement: RenderedStatement) => insertRows(statement)[0] ?? {};
const ValidationIdentitySchema = Schema.Struct({
  recordedAt: Schema.DateTimeUtcFromString,
  validationId: Schema.String.pipe(Schema.brand('ValidationId')),
});
type ValidationIdentity = typeof ValidationIdentitySchema.Encoded;
const validationRows = (
  basisOnRead: (basis: Schema.Json) => Schema.Json,
  identities: readonly ValidationIdentity[],
) => {
  const rows: (Record<string, Schema.Json> & ValidationIdentity)[] = [];
  return ({ params, sql }: RenderedStatement) => {
    if (sql.startsWith('select')) {
      const byInvocation = sql.includes('"action_invocation_id" =');
      const matching = rows.filter(
        (row) =>
          params.includes(row['tenantId']) && params.includes(row[byInvocation ? 'actionInvocationId' : 'revisionId']),
      );
      const selected = byInvocation
        ? matching
        : matching
            .toSorted(
              (left, right) =>
                right.recordedAt.localeCompare(left.recordedAt) || right.validationId.localeCompare(left.validationId),
            )
            .slice(0, 1);
      return selected.map((row) => ({ ...row, basis: basisOnRead(row['basis'] ?? null) }));
    }
    const values = insertValues({ params, sql });
    const row = {
      ...values,
      basis: transportJson(values['basis']),
      problems: transportJson(values['problems']),
      ...(identities[rows.length] ?? {
        recordedAt: DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(timestamp), { milliseconds: rows.length })),
        validationId: crypto.randomUUID(),
      }),
      warnings: transportJson(values['warnings']),
    };
    rows.push(row);
    return [row];
  };
};
const activationRows =
  (rows: (Record<string, Schema.Json> & { activationId: string })[]) =>
  ({ params, sql }: RenderedStatement, generation: number) => {
    if (sql.includes('inner join')) {
      return rows.filter((row) => row['generation'] === generation);
    }
    if (sql.startsWith('select')) {
      return rows.filter((row) => params.includes(row.activationId) || params.includes(row['actionInvocationId']));
    }
    const values = insertValues({ params, sql });
    const row = {
      ...values,
      activationId: crypto.randomUUID(),
      recordedAt: timestamp,
      target: transportJson(values['target']),
    };
    rows.push(row);
    return [row];
  };
const fixture = Effect.fn('CommerceSearch.configurationFixture')(function* configurationFixture({
  basisOnRead = (basis) => basis,
  failContentWrite = false,
  initialDraftVersion = 0,
  initialGeneration = 0,
  validationIdentities = [],
}: {
  readonly basisOnRead?: (basis: Schema.Json) => Schema.Json;
  readonly failContentWrite?: boolean;
  readonly initialDraftVersion?: number;
  readonly initialGeneration?: number;
  readonly validationIdentities?: readonly ValidationIdentity[];
} = {}) {
  const statements: RenderedStatement[] = [];
  const revisions: StoredRevisionFixture[] = [];
  const sections = new Map<string, { body: unknown; kind: unknown }>();
  const activations: Parameters<typeof activationRows>[0] = [];
  const activate = activationRows(activations);
  const validate = validationRows(basisOnRead, validationIdentities);
  let activeGeneration = initialGeneration;
  let draftVersion = initialDraftVersion;
  const seedCounters = (version: number, generation: number) => {
    const revision = revisions.at(-1);
    const activation = activations.at(-1);
    if (revision !== undefined && activation !== undefined) {
      Object.assign(revision, { revisionNumber: version });
      Object.assign(activation, { generation });
      draftVersion = version;
      activeGeneration = generation;
    }
  };
  const handleSections = ({ params, sql }: RenderedStatement) => {
    if (failContentWrite && sql.startsWith('insert')) {
      return Effect.fail(new SqlError({ reason: new ConnectionError({ cause: new Error('test outage') }) }));
    }
    if (sql.startsWith('select')) {
      return Effect.succeed(
        [...sections.entries()].flatMap(([key, row]) =>
          params.some((kind, index) => kind === row.kind && params[index + 1] === key.slice(key.indexOf(':') + 1))
            ? [row]
            : [],
        ),
      );
    }
    for (let index = 0; index < params.length; index += 4) {
      const [body, digest, kind] = params.slice(index, index + 4);
      sections.set(`${String(kind)}:${String(digest)}`, {
        body: Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(body),
        kind,
      });
    }
    return Effect.succeed([]);
  };
  const connection = testSqlConnection((sql, params) => {
    statements.push({ params, sql });
    if (sql === 'select current_user::text as role') {
      return Effect.succeed([{ role: runtimeRole }]);
    }
    if (sql.includes("set_config('ontos.tenant_id'")) {
      return Effect.succeed([{ legal_entity_id: '', role: runtimeRole, tenant_id: tenantId }]);
    }
    if (sql.includes(activationTable)) {
      return Effect.succeed(activate({ params, sql }, activeGeneration));
    }
    if (sql.includes(validationTable)) {
      return Effect.succeed(validate({ params, sql }));
    }
    if (sql.includes(heads)) {
      if (sql.startsWith('select')) {
        return Effect.succeed([
          {
            activeGeneration,
            draftVersion,
            initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
            tenantId,
            updatedAt: timestamp,
          },
        ]);
      }
      if (sql.startsWith('update') && sql.includes('"active_generation"')) {
        activeGeneration = Number(params[0]);
      }
      if (sql.startsWith('update') && sql.includes('"draft_version"')) {
        draftVersion = Number(params[0]);
      }
      return Effect.succeed([]);
    }
    if (sql.includes(sectionTable)) {
      return handleSections({ params, sql });
    }
    if (sql.includes(revisionTable) && sql.startsWith('select')) {
      const row = revisions.find(
        ({ actionInvocationId, revisionId, revisionNumber }) =>
          params.includes(actionInvocationId) || params.includes(revisionId) || params.includes(revisionNumber),
      );
      return Effect.succeed(row === undefined ? [] : [row]);
    }
    if (sql.includes(revisionTable)) {
      const [
        actionInvocationId,
        basedOnRevisionId,
        businessDefaultsVersion,
        editedSection,
        editedTarget,
        fingerprint,
        lexiconFingerprint,
        merchandisingFingerprint,
        optionsFingerprint,
        ,
        revisionNumber,
      ] = revisions.length === 0 ? [params[0], null, ...params.slice(1)] : params;
      const row = {
        actionInvocationId,
        basedOnRevisionId,
        businessDefaultsVersion,
        editedSection,
        editedTarget: Option.getOrUndefined(
          Schema.decodeUnknownOption(Schema.fromJsonString(ConfigurationTargetSchema))(editedTarget),
        ),
        fingerprint,
        lexiconFingerprint,
        lexiconKind: 'LEXICON',
        merchandisingFingerprint,
        merchandisingKind: 'MERCHANDISING',
        optionsFingerprint,
        optionsKind: 'OPTIONS',
        principalId,
        recordedAt: timestamp,
        revisionId: [firstRevision, secondRevision][revisions.length] ?? crypto.randomUUID(),
        revisionNumber,
        tenantId,
      };
      revisions.push(row);
      return Effect.succeed([row]);
    }
    return Effect.succeed([]);
  });
  const context = yield* Layer.build(
    scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provideMerge(Reactivity.layer)),
  );
  const db = yield* makeWithDefaults({ relations }).pipe(Effect.provide(context));
  const run = <A, E, R>(
    use: (repository: ReturnType<typeof scopedRepository>) => Effect.Effect<A, E, R>,
    principal = principalId,
  ) =>
    db.transaction((transaction) =>
      installOperationalScope(transaction, scope, fixtureEnrollment).pipe(
        Effect.flatMap((executor) => use(scopedRepository(executor, principal))),
      ),
    );
  const saveDraft = (draft: Draft) => run((repository) => repository.saveDraft(draft));
  return { run, saveDraft, sections, seedCounters, statements };
});

const storefrontA = Schema.decodeUnknownSync(ConfigurationTargetSchema)({
  kind: 'STOREFRONT',
  storefrontAppId: 'summer-outlet',
});
const storefrontB = Schema.decodeUnknownSync(ConfigurationTargetSchema)({
  kind: 'STOREFRONT',
  storefrontAppId: 'winter-outlet',
});
const ownerBasis = { owner: { revision: 1 }, scopes: [] };
const ready = { basis: ownerBasis, outcome: 'READY', problems: [], warnings: [] } as const;
const inserts = (statements: readonly RenderedStatement[], table: string) =>
  statements.filter(({ sql }) => sql.startsWith('insert') && sql.includes(table));
type Repository = ReturnType<typeof scopedRepository>;
type Activation = Extract<Parameters<Repository['commitActivation']>[0], { readonly revisionId: string }>;
type Assess = WithCurrentAssessment<
  typeof lexicon.Type,
  typeof ruleList.Type,
  typeof basisSchema.Type,
  string,
  string,
  never,
  never
>;
const fenced: Assess = (_revision, _sections, _target, _transition, resume) =>
  resume({ ...ready, targetRetirementIds: [] });

const changed: Assess = (_revision, _sections, _target, _transition, resume) =>
  resume({ ...ready, basis: { ...ownerBasis, owner: { revision: 2 } }, targetRetirementIds: [] });
const targetRules: Assess = (_revision, sections, target, _transition, resume) => {
  const layer = sections.lexicon.layers.find((candidate) =>
    Schema.toEquivalence(ConfigurationTargetSchema)(candidate, target),
  );
  const ids = layer?.retirements ?? [];
  if (ids.some((id) => layer?.definitions.includes(id) !== true)) {
    return resume({ ...ready, outcome: 'BLOCKED', problems: ['NOT_READY'], targetRetirementIds: [] });
  }
  return resume({ ...ready, targetRetirementIds: ids });
};

const deepExtra = () => {
  const root = {};
  let nested = root;
  for (let depth = 0; depth < 10_000; depth += 1) {
    const child = {};
    Object.assign(nested, { child });
    nested = child;
  }
  return root;
};
const readyAssessment = () => Effect.succeed(ready);
const noAssessment = () => Effect.die('assessor should not run on replay');

const resolveLockedReset = Effect.fnUntraced(function* resolveLockedReset(
  repo: Repository,
  loadDraft: LoadLockedDraft,
) {
  const head = yield* loadDraft;
  const validation = head === undefined ? undefined : yield* repo.loadLatestValidation(head.revisionId);
  if (head === undefined || validation === undefined) {
    return yield* new StaleValidation({ reason: 'Current draft is not validated' });
  }
  return { revisionId: head.revisionId, validationId: validation.validationId };
});

describe('configuration repository', () => {
  it.effect('resolves tag-only RESET against the draft under the activation head lock', () =>
    Effect.gen(function* resetHeadInterleaving() {
      const { run, saveDraft, statements } = yield* fixture();
      const target = input.editedTarget;
      const saveEmpty = (expectedDraftVersion: number) =>
        saveDraft({
          ...input,
          actionInvocationId: crypto.randomUUID(),
          expectedDraftVersion,
          sections: { ...input.sections, options: { layers: [], schemaVersion: 1 } },
        });
      const validate = (revisionId: string) =>
        run((repo) =>
          repo.recordValidation(
            {
              actionInvocationId: crypto.randomUUID(),
              expectedGeneration: 0,
              revisionId,
              target,
            },
            readyAssessment,
          ),
        );
      const reset = (assess: Assess) =>
        run((repo) =>
          repo.commitActivation<never, never>(
            {
              actionInvocationId: crypto.randomUUID(),
              expectedGeneration: 0,
              operation: 'RESET',
              resolve: (loadDraft) => resolveLockedReset(repo, loadDraft),
              target,
            },
            assess,
          ),
        );
      const r1 = yield* saveEmpty(0);
      const r2 = yield* saveEmpty(1);
      yield* validate(r1.revisionId);
      const beforeRejected = statements.length;
      expect(yield* Effect.flip(reset(noAssessment))).toBeInstanceOf(StaleValidation);
      const rejected = statements.slice(beforeRejected);
      expect(inserts(rejected, activationTable)).toEqual([]);
      expect(inserts(rejected, retirementTable)).toEqual([]);
      expect(rejected.some(({ sql }) => sql.includes('slice_lanes'))).toBe(false);
      expect((yield* run((repo) => repo.loadHead())).activeGeneration).toBe(0);

      const { validationId } = yield* validate(r2.revisionId);
      const beforeSuccess = statements.length;
      const activated = yield* reset(fenced);
      yield* saveEmpty(2);
      expect(activated).toMatchObject({ generation: 1, revisionId: r2.revisionId, validationId });
      const successful = statements.slice(beforeSuccess);
      const locks = successful.flatMap(({ sql }, index) =>
        sql.includes(heads) && sql.endsWith(' for update') ? [index] : [],
      );
      const [activationLock = -1, saveLock = -1] = locks;
      const draftRead = successful.findIndex(
        ({ sql }) => sql.startsWith('select') && sql.includes('"configuration_revisions"'),
      );
      const activationWrite = successful.findIndex(
        ({ sql }) => sql.startsWith('insert') && sql.includes(activationTable),
      );
      const commit = successful.findIndex(({ sql }) => sql === 'COMMIT');
      expect(locks).toHaveLength(2);
      expect(activationLock).toBeLessThan(draftRead);
      expect(draftRead).toBeLessThan(activationWrite);
      expect(activationWrite).toBeLessThan(commit);
      expect(commit).toBeLessThan(saveLock);
    }),
  );

  it.effect('locks the tenant head before writing and reuses section addresses across revisions', () =>
    Effect.gen(function* verifySectionReuse() {
      const { run, saveDraft, sections, statements } = yield* fixture();
      const first = yield* saveDraft(input);
      const second = yield* saveDraft({
        ...input,
        actionInvocationId: secondInvocation,
        expectedDraftVersion: 1,
      });
      const lockIndex = statements.findIndex(({ sql }) => sql.includes(heads) && sql.endsWith('for update'));
      const insertIndex = statements.findIndex(({ sql }) => sql.startsWith('insert') && sql.includes(sectionTable));
      expect(lockIndex).toBeGreaterThanOrEqual(0);
      expect(insertIndex).toBeGreaterThan(lockIndex);
      expect(statements[lockIndex]?.params).toEqual([tenantId]);
      expect(statements[insertIndex]?.sql).toContain('on conflict ("tenant_id","kind","fingerprint") do nothing');
      expect(statements.filter(({ sql }) => sql.startsWith('insert') && sql.includes(sectionTable))).toHaveLength(1);
      expect(sections.size).toBe(3);
      expect(yield* run((repo) => repo.loadSections(first.revisionId))).toEqual(input.sections);
      expect(second.optionsFingerprint).toBe(first.optionsFingerprint);
      expect(second.revisionId).not.toBe(first.revisionId);
    }),
  );
  it.effect('returns the original row on replay and rejects a different payload even after the head advances', () =>
    Effect.gen(function* verifyInvocation() {
      const { saveDraft } = yield* fixture();
      const row = yield* saveDraft(input);
      const replay = yield* saveDraft(input);
      expect(replay).toEqual(row);
      const conflict = yield* Effect.flip(saveDraft({ ...input, businessDefaultsVersion: 'defaults-v2' }));
      expect(Schema.is(InvocationConflict)(conflict)).toBe(true);
      const stale = yield* Effect.flip(saveDraft({ ...input, actionInvocationId: secondInvocation }));
      expect(readStale(stale)).toEqual(['STALE_DRAFT', 1, 0]);
    }),
  );
  it.effect('persists and replays the neutral Storefront target, but rejects replay for another slug', () =>
    Effect.gen(function* verifyStorefrontInvocation() {
      const { run, saveDraft, statements } = yield* fixture();
      const draft: Draft = {
        ...input,
        editedTarget: storefrontA,
        sections: {
          ...input.sections,
          options: { layers: [{ ...storefrontA, options: { membershipMode: 'RANK_ONLY' } }], schemaVersion: 1 },
        },
      };
      const row = yield* saveDraft(draft);
      expect(row.editedTarget).toEqual(storefrontA);
      expect(yield* run((repo) => repo.loadRevision(row.revisionId))).toEqual(row);
      expect(yield* saveDraft(draft)).toEqual(row);
      const conflict = yield* Effect.flip(saveDraft({ ...draft, editedTarget: storefrontB }));
      expect(Schema.is(InvocationConflict)(conflict)).toBe(true);
      expect(inserts(statements, revisionTable)).toHaveLength(1);
    }),
  );
  it.effect('rejects invalid writes before inserting either sections or revisions', () =>
    Effect.gen(function* invalidDrafts() {
      const { saveDraft, statements } = yield* fixture();
      const tenantLayer = { kind: 'TENANT', rules: ['one'] } as const;
      const merchandising = { layers: [tenantLayer], schemaVersion: 1 } as const;
      const invalidTarget = { ...input.editedTarget, extra: true };
      const deepSection = { ...input.sections.options, extra: deepExtra() };
      const drafts: Draft[] = [
        { ...input, businessDefaultsVersion: 'defaults-v2' },
        { ...input, editedTarget: storefrontA },
        { ...input, editedSection: 'DEFAULTS_ADOPTION' },
        {
          ...input,
          editedSection: 'DEFAULTS_ADOPTION',
          editedTarget: storefrontA,
          sections: { ...input.sections, options: { layers: [], schemaVersion: 1 } },
        },
        { ...input, sections: { ...input.sections, options: deepSection } },
        { ...input, editedTarget: invalidTarget },
        { ...input, sections: { ...input.sections, merchandising } },
        {
          ...input,
          sections: {
            ...input.sections,
            lexicon: { layers: [{ ...input.editedTarget, definitions: [], retirements: [] }], schemaVersion: 1 },
          },
        },
        { ...input, businessDefaultsVersion: String.fromCodePoint(0) },
        { ...input, businessDefaultsVersion: '' },
        {
          ...input,
          editedSection: 'MERCHANDISING',
          sections: {
            ...input.sections,
            merchandising: {
              ...merchandising,
              layers: [{ ...tenantLayer, rules: Array.from({ length: 201 }, (_, index) => String(index)) }],
            },
            options: { layers: [], schemaVersion: 1 },
          },
        },
        {
          ...input,
          editedSection: 'MERCHANDISING',
          sections: {
            ...input.sections,
            merchandising: { ...merchandising, layers: [{ ...tenantLayer, rules: ['same', 'same'] }] },
            options: { layers: [], schemaVersion: 1 },
          },
        },
      ];
      const failures = yield* Effect.all(
        drafts.map((draft) => Effect.flip(saveDraft(draft))),
        { concurrency: 1 },
      );
      expect(failures.filter(Schema.is(InvalidConfigurationWrite))).toHaveLength(failures.length);
      expect(inserts(statements, sectionTable)).toHaveLength(0);
      expect(inserts(statements, revisionTable)).toHaveLength(0);
      expect(statements.some(({ sql }) => sql.startsWith('update'))).toBe(false);
    }),
  );
  it.effect('keeps a database outage distinct from invalid input', () =>
    Effect.gen(function* databaseOutage() {
      const { saveDraft, statements } = yield* fixture({ failContentWrite: true });
      expect(Schema.is(ConfigurationPersistenceUnavailable)(yield* Effect.flip(saveDraft(input)))).toBe(true);
      expect(inserts(statements, sectionTable)).toHaveLength(1);
      expect(inserts(statements, revisionTable)).toHaveLength(0);
    }),
  );
  it.effect('retains immutable merchandising layers and distinguishes inherited from explicitly empty', () =>
    Effect.gen(function* merchandisingHistory() {
      const { run, saveDraft, sections, statements } = yield* fixture();
      yield* saveDraft(input);
      const tenant = { kind: 'TENANT', rules: ['tenant-rule'] } as const;
      const saveLayers = (
        version: number,
        layers: Draft['sections']['merchandising']['layers'],
        editedTarget: Draft['editedTarget'],
      ) =>
        saveDraft({
          ...input,
          actionInvocationId: crypto.randomUUID(),
          editedSection: 'MERCHANDISING',
          editedTarget,
          expectedDraftVersion: version,
          sections: { ...input.sections, merchandising: { layers, schemaVersion: 1 } },
        });
      yield* saveLayers(1, [tenant], input.editedTarget);
      const override = { ...storefrontB, rules: ['override'] };
      const both = yield* saveLayers(2, [tenant, override], storefrontB);
      const empty = yield* saveLayers(3, [tenant, { ...override, rules: [] }], storefrontB);
      const before = statements.length;
      const crossTarget = yield* Effect.flip(saveLayers(4, [tenant], storefrontA));
      expect(Schema.is(InvalidConfigurationWrite)(crossTarget)).toBe(true);
      expect(statements.slice(before).some(({ sql }) => sql.startsWith('update'))).toBe(false);
      const inherited = yield* saveLayers(4, [tenant], storefrontB);
      expect(inherited.merchandisingFingerprint).not.toBe(empty.merchandisingFingerprint);
      const [old, cleared, removed] = yield* run((repo) =>
        Effect.all(
          [
            repo.loadSections(both.revisionId),
            repo.loadSections(empty.revisionId),
            repo.loadSections(inherited.revisionId),
          ],
          { concurrency: 1 },
        ),
      );
      expect(old.merchandising.layers).toEqual([tenant, override]);
      expect(cleared.merchandising.layers).toEqual([tenant, { ...override, rules: [] }]);
      expect(removed.merchandising.layers).toEqual([tenant]);
      const key = `MERCHANDISING:${both.merchandisingFingerprint}`;
      const replacements = [
        removed.merchandising,
        { layers: [{ ...override, rules: ['same', 'same'] }], schemaVersion: 1 },
      ];
      const corruptReads = yield* Effect.all(
        replacements.map((body) =>
          Effect.sync(() => sections.set(key, { body, kind: 'MERCHANDISING' })).pipe(
            Effect.andThen(Effect.flip(run((repo) => repo.loadSections(both.revisionId)))),
          ),
        ),
        { concurrency: 1 },
      );
      expect(corruptReads.every(Schema.is(ConfigurationPersistenceUnavailable))).toBe(true);
    }),
  );
  it.effect('stores the assessed target and replays by request rather than evidence', () =>
    Effect.gen(function* validationReplay() {
      let substitutedRevision: string | number | undefined;
      const { run, saveDraft, statements } = yield* fixture({
        basisOnRead: (basis) =>
          substitutedRevision === undefined
            ? basis
            : { basis: { ...ownerBasis, owner: { revision: substitutedRevision } }, target: storefrontB },
      });
      const revision = yield* saveDraft(input);
      const request = {
        actionInvocationId: secondInvocation,
        expectedGeneration: 0,
        revisionId: revision.revisionId,
        target: storefrontB,
      };
      const blocked = { ...ready, outcome: 'BLOCKED', problems: ['NOT_READY'] } as const;
      const invalidEvidence = [
        { ...blocked, extra: deepExtra() },
        { ...blocked, problems: [] },
        { ...blocked, outcome: 'READY' as const },
        { ...blocked, basis: { ...ownerBasis, owner: { extra: true, revision: 1 } } },
        { ...blocked, problems: ['free text'] },
        { ...blocked, warnings: ['free text'] },
      ];
      const failures = yield* Effect.all(
        invalidEvidence.map((assessment) =>
          Effect.flip(run((repo) => repo.recordValidation(request, () => Effect.succeed(assessment)))),
        ),
        { concurrency: 1 },
      );
      expect(failures.filter(Schema.is(InvalidConfigurationWrite))).toHaveLength(failures.length);
      expect(inserts(statements, validationTable)).toHaveLength(0);
      const row = yield* run((repo) => repo.recordValidation(request, () => Effect.succeed(blocked)));
      const read = yield* run((repo) => repo.loadLatestValidation(revision.revisionId));
      const replay = yield* run((repo) => repo.recordValidation(request, noAssessment));
      expect(read?.target).toEqual(storefrontB);
      expect(read?.basis).toEqual(ownerBasis);
      expect(read?.problems).toEqual(blocked.problems);
      expect(replay).toEqual(row);
      const [statement] = inserts(statements, validationTable);
      const stored = decodeJson(statement === undefined ? undefined : insertValues(statement)['basis']);
      expect(stored).toEqual({ basis: ownerBasis, target: storefrontB });
      expect(yield* fingerprintConfigurationSection(stored)).toBe(row.basisFingerprint);
      const changes = [
        { ...request, target: storefrontA },
        { ...request, revisionId: secondRevision },
        { ...request, expectedGeneration: 1 },
      ];
      const conflicts = yield* Effect.all(
        changes.map((change) => Effect.flip(run((repo) => repo.recordValidation(change, noAssessment)))),
        { concurrency: 1 },
      );
      const principalConflict = yield* Effect.flip(
        run((repo) => repo.recordValidation(request, noAssessment), secondRevision),
      );
      expect([...conflicts, principalConflict].filter(Schema.is(InvocationConflict))).toHaveLength(4);
      expect(inserts(statements, validationTable)).toHaveLength(1);
      expect((yield* run((repo) => repo.loadHead())).activeGeneration).toBe(0);
      substitutedRevision = '1';
      const corruptRead = yield* Effect.flip(run((repo) => repo.loadLatestValidation(revision.revisionId)));
      expect(Schema.is(ConfigurationPersistenceUnavailable)(corruptRead)).toBe(true);
      substitutedRevision = 2;
      const substitutedRead = yield* Effect.flip(run((repo) => repo.loadLatestValidation(revision.revisionId)));
      const substitutedReplay = yield* Effect.flip(run((repo) => repo.recordValidation(request, noAssessment)));
      expect(Schema.is(ConfigurationPersistenceUnavailable)(substitutedRead)).toBe(true);
      expect(Schema.is(ConfigurationPersistenceUnavailable)(substitutedReplay)).toBe(true);
    }),
  );
  it.effect('fences activation and replays without another assessment or retirement', () =>
    Effect.gen(function* activationReplay() {
      const { run, saveDraft, statements } = yield* fixture({
        validationIdentities: [
          { recordedAt: timestamp, validationId: firstRevision },
          { recordedAt: '2026-12-04T10:00:01.000Z', validationId: secondRevision },
        ],
      });
      const revision = yield* saveDraft({
        ...input,
        sections: { ...input.sections, options: { layers: [], schemaVersion: 1 } },
      });
      const request = {
        actionInvocationId: crypto.randomUUID(),
        expectedGeneration: 0,
        revisionId: revision.revisionId,
        target: storefrontB,
      };
      const prior = yield* run((repo) => repo.recordValidation(request, readyAssessment));
      const latestInvocation = crypto.randomUUID();
      const latest = yield* run((repo) =>
        repo.recordValidation({ ...request, actionInvocationId: latestInvocation }, readyAssessment),
      );
      const activation: Activation = {
        ...request,
        actionInvocationId: crypto.randomUUID(),
        operation: 'ACTIVATE',
        validationId: latest.validationId,
      };
      const staleGeneration = yield* Effect.flip(
        run((repo) => repo.commitActivation<never, never>({ ...activation, expectedGeneration: 1 }, noAssessment)),
      );
      expect(Schema.is(StaleGeneration)(staleGeneration)).toBe(true);
      const superseded = yield* Effect.flip(
        run((repo) =>
          repo.commitActivation<never, never>({ ...activation, validationId: prior.validationId }, noAssessment),
        ),
      );
      const staleBasis = yield* Effect.flip(run((repo) => repo.commitActivation<never, never>(activation, changed)));
      expect([superseded, staleBasis].filter(Schema.is(StaleValidation))).toHaveLength(2);
      expect(inserts(statements, activationTable)).toHaveLength(0);
      expect((yield* run((repo) => repo.loadHead())).activeGeneration).toBe(0);
      const row = yield* run((repo) => repo.commitActivation<never, never>(activation, fenced));
      expect(yield* run((repo) => repo.commitActivation<never, never>(activation, noAssessment))).toEqual(row);
      const validated = yield* run((repo) =>
        repo.recordValidation({ ...request, actionInvocationId: latestInvocation }, noAssessment),
      );
      expect(validated).toEqual(latest);
      const conflict = yield* Effect.flip(
        run((repo) =>
          repo.commitActivation<never, never>({ ...activation, validationId: prior.validationId }, noAssessment),
        ),
      );
      expect(Schema.is(InvocationConflict)(conflict)).toBe(true);
      expect(inserts(statements, activationTable)).toHaveLength(1);
      expect(inserts(statements, retirementTable)).toHaveLength(0);
    }),
  );
  it.effect('refuses a matched maximum draft head without writing and preserves stale precedence', () =>
    Effect.gen(function* maximumDraftHead() {
      const { saveDraft, statements } = yield* fixture({ initialDraftVersion: maximumCounter });
      const refused = yield* Effect.flip(saveDraft({ ...input, expectedDraftVersion: maximumCounter }));
      expect(Schema.is(InvalidConfigurationWrite)(refused)).toBe(true);
      expect(readStale(yield* Effect.flip(saveDraft(input)))).toEqual(['STALE_DRAFT', maximumCounter, 0]);
      expect(inserts(statements, sectionTable)).toHaveLength(0);
      expect(inserts(statements, revisionTable)).toHaveLength(0);
      expect(headUpdates(statements)).toHaveLength(0);
    }),
  );
  it.effect('refuses a matched maximum activation head but permits validation there', () =>
    Effect.gen(function* maximumActivationHead() {
      const { run, saveDraft, statements } = yield* fixture({ initialGeneration: maximumCounter });
      const revision = yield* saveDraft(input);
      const request = {
        actionInvocationId: crypto.randomUUID(),
        expectedGeneration: maximumCounter,
        revisionId: revision.revisionId,
        target: input.editedTarget,
      };
      const validation = yield* run((repo) => repo.recordValidation(request, readyAssessment));
      expect(validation.observedGeneration).toBe(maximumCounter);
      const activation: Activation = {
        ...request,
        actionInvocationId: crypto.randomUUID(),
        operation: 'ACTIVATE',
        validationId: validation.validationId,
      };
      const before = statements.length;
      const refused = yield* Effect.flip(run((repo) => repo.commitActivation<never, never>(activation, noAssessment)));
      const stale = yield* Effect.flip(
        run((repo) =>
          repo.commitActivation<never, never>({ ...activation, expectedGeneration: maximumCounter - 1 }, noAssessment),
        ),
      );
      expect(Schema.is(InvalidConfigurationWrite)(refused)).toBe(true);
      expect(Schema.is(StaleGeneration)(stale)).toBe(true);
      const attempted = statements.slice(before);
      expect(attempted.some(({ sql }) => sql.includes(revisionTable) || sql.includes(validationTable))).toBe(false);
      expect(inserts(attempted, sectionTable)).toHaveLength(0);
      expect(inserts(attempted, activationTable)).toHaveLength(0);
      expect(headUpdates(attempted)).toHaveLength(0);
    }),
  );
  it.effect('advances to the last legal draft and activation counters and replays both', () =>
    Effect.gen(function* lastLegalIncrement() {
      const { run, saveDraft, seedCounters, statements } = yield* fixture();
      const revision = yield* saveDraft(input);
      const request = {
        actionInvocationId: crypto.randomUUID(),
        expectedGeneration: 0,
        revisionId: revision.revisionId,
        target: input.editedTarget,
      };
      const validation = yield* run((repo) => repo.recordValidation(request, readyAssessment));
      const activation: Activation = {
        ...request,
        actionInvocationId: crypto.randomUUID(),
        operation: 'ACTIVATE',
        validationId: validation.validationId,
      };
      yield* run((repo) => repo.commitActivation<never, never>(activation, fenced));
      const penultimate = maximumCounter - 1;
      seedCounters(penultimate, penultimate);
      const draft = { ...input, actionInvocationId: secondInvocation, expectedDraftVersion: penultimate };
      const saved = yield* saveDraft(draft);
      const nextRequest = {
        ...request,
        actionInvocationId: crypto.randomUUID(),
        expectedGeneration: penultimate,
        revisionId: saved.revisionId,
      };
      const nextValidation = yield* run((repo) => repo.recordValidation(nextRequest, readyAssessment));
      const nextActivation = {
        ...activation,
        ...nextRequest,
        actionInvocationId: crypto.randomUUID(),
        validationId: nextValidation.validationId,
      };
      const activated = yield* run((repo) => repo.commitActivation<never, never>(nextActivation, fenced));
      expect(saved.revisionNumber).toBe(maximumCounter);
      expect(activated.generation).toBe(maximumCounter);
      const beforeReplay = statements.length;
      expect(yield* saveDraft(draft)).toEqual(saved);
      expect(yield* run((repo) => repo.commitActivation<never, never>(nextActivation, noAssessment))).toEqual(
        activated,
      );
      expect(headUpdates(statements.slice(beforeReplay))).toHaveLength(0);
    }),
  );
  it.effect('selects the greater validation UUID when recorded instants tie', () =>
    Effect.gen(function* latestValidationTie() {
      const { run, saveDraft, statements } = yield* fixture({
        validationIdentities: [
          { recordedAt: timestamp, validationId: firstRevision },
          { recordedAt: timestamp, validationId: secondRevision },
        ],
      });
      const revision = yield* saveDraft(input);
      const request = {
        actionInvocationId: crypto.randomUUID(),
        expectedGeneration: 0,
        revisionId: revision.revisionId,
        target: input.editedTarget,
      };
      const greater = yield* run((repo) => repo.recordValidation(request, readyAssessment));
      const secondRequest = { ...request, actionInvocationId: crypto.randomUUID() };
      const lesser = yield* run((repo) => repo.recordValidation(secondRequest, readyAssessment));
      const before = statements.length;
      expect(yield* run((repo) => repo.loadLatestValidation(revision.revisionId))).toEqual(greater);
      const latest = statements.slice(before).find(({ sql }) => sql.includes(validationTable));
      expect(latest?.sql).toMatch(
        /where .*"tenant_id" = \$1\) and .*"revision_id" = \$2.*order by .*"recorded_at" desc, .*"validation_id" desc limit \$3$/u,
      );
      expect(latest?.params).toEqual([tenantId, revision.revisionId, 1]);
      expect(yield* run((repo) => repo.recordValidation(secondRequest, noAssessment))).toEqual(lesser);
      const activation: Activation = {
        ...request,
        actionInvocationId: crypto.randomUUID(),
        operation: 'ACTIVATE',
        validationId: lesser.validationId,
      };
      const stale = yield* Effect.flip(run((repo) => repo.commitActivation<never, never>(activation, noAssessment)));
      expect(Schema.is(StaleValidation)(stale)).toBe(true);
      expect(inserts(statements, activationTable)).toHaveLength(0);
      const row = yield* run((repo) =>
        repo.commitActivation<never, never>({ ...activation, validationId: greater.validationId }, fenced),
      );
      expect(row.validationId).toBe(greater.validationId);
    }),
  );
  it.effect('only changes the effective defaults pin through Tenant adoption', () =>
    Effect.gen(function* defaultsPin() {
      const { run, saveDraft, statements } = yield* fixture();
      const nextVersion = 'defaults-v2';
      const sections = { ...input.sections, options: { layers: [], schemaVersion: 1 } } as const;
      const wrong = yield* saveDraft({
        ...input,
        businessDefaultsVersion: nextVersion,
        editedSection: 'DEFAULTS_ADOPTION',
        sections,
      });
      const prepare = (revisionId: string, expectedGeneration: number, target: Activation['target']) =>
        Effect.gen(function* validateDefaults() {
          const request = { actionInvocationId: crypto.randomUUID(), expectedGeneration, revisionId, target };
          const validation = yield* run((repo) => repo.recordValidation(request, readyAssessment));
          return { ...request, operation: 'ACTIVATE', validationId: validation.validationId } as const;
        });
      const storefront = yield* prepare(wrong.revisionId, 0, storefrontB);
      const firstRefusal = yield* Effect.flip(
        run((repo) => repo.commitActivation<never, never>(storefront, noAssessment)),
      );
      expect(Schema.is(InvalidConfigurationWrite)(firstRefusal)).toBe(true);
      expect((yield* run((repo) => repo.loadHead())).activeGeneration).toBe(0);
      expect(inserts(statements, activationTable)).toHaveLength(0);
      const savePin = (expectedDraftVersion: number, businessDefaultsVersion: string, content: Draft['sections']) =>
        saveDraft({
          ...input,
          actionInvocationId: crypto.randomUUID(),
          businessDefaultsVersion,
          editedSection: 'DEFAULTS_ADOPTION',
          expectedDraftVersion,
          sections: content,
        });
      yield* savePin(1, BUSINESS_DEFAULTS_VERSION, sections);
      const original = yield* saveDraft({ ...input, actionInvocationId: crypto.randomUUID(), expectedDraftVersion: 2 });
      const base = yield* prepare(original.revisionId, 0, input.editedTarget);
      yield* run((repo) => repo.commitActivation<never, never>(base, fenced));
      const unchanged = yield* prepare(original.revisionId, 1, storefrontB);
      const next = yield* savePin(3, nextVersion, input.sections);
      const changedRule = yield* saveDraft({
        ...input,
        actionInvocationId: crypto.randomUUID(),
        businessDefaultsVersion: nextVersion,
        editedSection: 'MERCHANDISING',
        expectedDraftVersion: 4,
        sections: {
          ...input.sections,
          merchandising: { layers: [{ kind: 'TENANT', rules: ['new-rule'] }], schemaVersion: 1 },
        },
      });
      const pinAndRule = yield* prepare(changedRule.revisionId, 1, input.editedTarget);
      const candidate = yield* prepare(next.revisionId, 1, input.editedTarget);
      const refusals = yield* Effect.all(
        (
          [
            candidate,
            { ...candidate, operation: 'RESET' },
            { ...unchanged, operation: 'ADOPT_DEFAULTS' },
            { ...pinAndRule, operation: 'ADOPT_DEFAULTS' },
          ] as const
        ).map((request) => Effect.flip(run((repo) => repo.commitActivation<never, never>(request, noAssessment)))),
        { concurrency: 1 },
      );
      expect(refusals.filter(Schema.is(InvalidConfigurationWrite))).toHaveLength(4);
      expect((yield* run((repo) => repo.loadHead())).activeGeneration).toBe(1);
      expect(inserts(statements, activationTable)).toHaveLength(1);
      expect(
        yield* Effect.flip(
          run((repo) =>
            repo.commitActivation<never, never>({ ...candidate, operation: 'ADOPT_DEFAULTS' }, noAssessment),
          ),
        ),
      ).toBeInstanceOf(StaleValidation);
      yield* saveDraft({
        ...input,
        actionInvocationId: crypto.randomUUID(),
        businessDefaultsVersion: nextVersion,
        editedSection: 'MERCHANDISING',
        expectedDraftVersion: 5,
      });
      const head = yield* savePin(6, nextVersion, input.sections);
      const validatedHead = yield* prepare(head.revisionId, 1, input.editedTarget);
      const adopted = yield* run((repo) =>
        repo.commitActivation<never, never>({ ...validatedHead, operation: 'ADOPT_DEFAULTS' }, fenced),
      );
      expect(adopted.revisionId).toBe(head.revisionId);
      expect((yield* run((repo) => repo.loadHead())).activeGeneration).toBe(2);
    }),
  );
  it.effect('records only retirements validated for the storefront transition', () =>
    Effect.gen(function* retirementTransition() {
      const { run, saveDraft, statements } = yield* fixture();
      const tenant = { ...input.editedTarget, definitions: ['tenant-rule'], retirements: ['tenant-rule'] };
      const other = { ...storefrontA, definitions: ['a-rule'], retirements: ['a-rule'] };
      const sections = { ...input.sections, options: { layers: [], schemaVersion: 1 } } as const;
      const b = { ...storefrontB, definitions: ['b-rule'], retirements: [] };
      const saveLexicon = (version: number, target: Activation['target'], layers: (typeof lexicon.Type)['layers']) =>
        saveDraft({
          ...input,
          actionInvocationId: crypto.randomUUID(),
          editedSection: 'LEXICON',
          editedTarget: target,
          expectedDraftVersion: version,
          sections: { ...sections, lexicon: { layers, schemaVersion: 1 } },
        });
      const publish = (revisionId: string, generation: number, target: Activation['target']) =>
        Effect.gen(function* prepareRetirement() {
          const validation = yield* run((repo) =>
            repo.recordValidation(
              { actionInvocationId: crypto.randomUUID(), expectedGeneration: generation, revisionId, target },
              readyAssessment,
            ),
          );
          const request: Activation = {
            actionInvocationId: crypto.randomUUID(),
            expectedGeneration: generation,
            operation: 'ACTIVATE',
            revisionId,
            target,
            validationId: validation.validationId,
          };
          return request;
        });
      const initial = yield* saveLexicon(0, input.editedTarget, [tenant]);
      const base = yield* publish(initial.revisionId, 0, input.editedTarget);
      yield* run((repo) => repo.commitActivation<never, never>(base, targetRules));
      const aDraft = yield* saveLexicon(1, storefrontA, [tenant, other]);
      const a = yield* publish(aDraft.revisionId, 1, storefrontA);
      yield* run((repo) => repo.commitActivation<never, never>(a, targetRules));
      const bDraft = yield* saveLexicon(2, storefrontB, [tenant, other, b]);
      const bDefinition = yield* publish(bDraft.revisionId, 2, storefrontB);
      yield* run((repo) => repo.commitActivation<never, never>(bDefinition, targetRules));
      const before = statements.length;
      const invalid = yield* saveLexicon(3, storefrontB, [tenant, other, { ...b, retirements: ['tenant-rule'] }]);
      const rejected = yield* publish(invalid.revisionId, 3, storefrontB);
      expect(
        Schema.is(StaleValidation)(
          yield* Effect.flip(run((repo) => repo.commitActivation<never, never>(rejected, targetRules))),
        ),
      ).toBe(true);
      const valid = yield* saveLexicon(4, storefrontB, [tenant, other, { ...b, retirements: ['b-rule'] }]);
      const wrongTarget = yield* publish(valid.revisionId, 3, input.editedTarget);
      expect(
        Schema.is(InvalidConfigurationWrite)(
          yield* Effect.flip(run((repo) => repo.commitActivation<never, never>(wrongTarget, noAssessment))),
        ),
      ).toBe(true);
      expect((yield* run((repo) => repo.loadHead())).activeGeneration).toBe(3);
      expect(inserts(statements, activationTable)).toHaveLength(3);
      expect(inserts(statements.slice(before), retirementTable).flatMap(insertRows)).toEqual([]);
      const accepted = yield* publish(valid.revisionId, 3, storefrontB);
      const row = yield* run((repo) => repo.commitActivation<never, never>(accepted, targetRules));
      expect(yield* run((repo) => repo.commitActivation<never, never>(accepted, noAssessment))).toEqual(row);
      const ledger = inserts(statements.slice(before), retirementTable).flatMap(insertRows);
      expect(ledger.map((entry) => [entry['ruleId'], entry['retiredInActivationId']])).toEqual([
        ['b-rule', row.activationId],
      ]);
      const explicitEmpty = yield* saveLexicon(5, storefrontB, [tenant, other, { ...b, definitions: [] }]);
      const retained = yield* publish(explicitEmpty.revisionId, 4, storefrontB);
      const reset = (request: Activation, assess: Assess) =>
        run((repo) => repo.commitActivation<never, never>({ ...request, operation: 'RESET' }, assess));
      const resetBefore = statements.length;
      expect(Schema.is(InvalidConfigurationWrite)(yield* Effect.flip(reset(retained, noAssessment)))).toBe(true);
      expect(inserts(statements.slice(resetBefore), activationTable)).toHaveLength(0);
      expect(inserts(statements.slice(resetBefore), retirementTable)).toHaveLength(0);
      expect((yield* run((repo) => repo.loadHead())).activeGeneration).toBe(4);
      const removed = yield* saveLexicon(6, storefrontB, [tenant, other]);
      const removal = yield* publish(removed.revisionId, 4, storefrontB);
      const resetRow = yield* reset(removal, fenced);
      const resetSections = yield* run((repo) => repo.loadSections(resetRow.revisionId));
      expect(resetSections.lexicon.layers).toEqual([tenant, other]);
      expect(removed.businessDefaultsVersion).toBe(BUSINESS_DEFAULTS_VERSION);
      expect((yield* run((repo) => repo.loadHead())).activeGeneration).toBe(5);
    }),
  );
  it.effect('rolls A back to a validated candidate that retains later B values', () =>
    Effect.gen(function* scopedRollback() {
      const { run, saveDraft, statements } = yield* fixture();
      const save = (version: number, a: boolean, b: boolean, editedTarget = storefrontA) =>
        saveDraft({
          ...input,
          actionInvocationId: crypto.randomUUID(),
          editedTarget,
          expectedDraftVersion: version,
          sections: {
            ...input.sections,
            options: {
              layers: [
                ...(a
                  ? [
                      {
                        ...storefrontA,
                        options: { membershipMode: version === 1 || version === 4 ? 'EXPAND' : 'RANK_ONLY' },
                      } as const,
                    ]
                  : []),
                ...(b ? [{ ...storefrontB, options: { membershipMode: 'RANK_ONLY' } } as const] : []),
              ],
              schemaVersion: 1,
            },
          },
        });
      const prepare = (
        revisionId: string,
        generation: number,
        target: Activation['target'],
        sourceActivationId?: string,
      ) =>
        Effect.gen(function* validateCandidate() {
          const validation = yield* run((repo) =>
            repo.recordValidation(
              { actionInvocationId: crypto.randomUUID(), expectedGeneration: generation, revisionId, target },
              readyAssessment,
            ),
          );
          const request: Activation = {
            actionInvocationId: crypto.randomUUID(),
            expectedGeneration: generation,
            operation: sourceActivationId === undefined ? 'ACTIVATE' : 'ROLLBACK',
            revisionId,
            target,
            validationId: validation.validationId,
          };
          return sourceActivationId === undefined ? request : { ...request, sourceActivationId };
        });
      const first = yield* save(0, true, false);
      const firstRequest = yield* prepare(first.revisionId, 0, storefrontA);
      const source = yield* run((repo) => repo.commitActivation<never, never>(firstRequest, fenced));
      const second = yield* save(1, true, false);
      const secondRequest = yield* prepare(second.revisionId, 1, storefrontA);
      yield* run((repo) => repo.commitActivation<never, never>(secondRequest, fenced));
      // A pending A edit is part of the latest draft, but not the active content.
      yield* save(2, true, false);
      const pendingB = yield* save(3, true, true, storefrontB);
      const badPublish = yield* prepare(pendingB.revisionId, 2, storefrontB);
      expect(
        Schema.is(InvalidConfigurationWrite)(
          yield* Effect.flip(run((repo) => repo.commitActivation<never, never>(badPublish, noAssessment))),
        ),
      ).toBe(true);
      yield* save(4, true, true);
      const bUpdate = yield* saveDraft({
        ...input,
        actionInvocationId: crypto.randomUUID(),
        editedTarget: storefrontB,
        expectedDraftVersion: 5,
        sections: {
          ...input.sections,
          options: {
            layers: [
              { ...storefrontA, options: { membershipMode: 'EXPAND' } },
              { ...storefrontB, options: { membershipMode: 'RANK_ONLY' } },
            ],
            schemaVersion: 1,
          },
        },
      });
      const bRequest = yield* prepare(bUpdate.revisionId, 2, storefrontB);
      yield* run((repo) => repo.commitActivation<never, never>(bRequest, fenced));
      const historical = yield* prepare(first.revisionId, 3, storefrontA, source.activationId);
      const wrongA = yield* prepare(bUpdate.revisionId, 3, storefrontA, source.activationId);
      const refusals = yield* Effect.all(
        [historical, wrongA].map((request) =>
          Effect.flip(run((repo) => repo.commitActivation<never, never>(request, noAssessment))),
        ),
        { concurrency: 1 },
      );
      expect(refusals.filter(Schema.is(InvalidConfigurationWrite))).toHaveLength(2);
      expect((yield* run((repo) => repo.loadHead())).activeGeneration).toBe(3);
      const candidate = yield* save(6, true, true);
      const rollback = yield* prepare(candidate.revisionId, 3, storefrontA, source.activationId);
      const row = yield* run((repo) => repo.commitActivation<never, never>(rollback, fenced));
      expect(row.revisionId).toBe(candidate.revisionId);
      expect(row.sourceActivationId).toBe(source.activationId);
      expect((yield* run((repo) => repo.loadSections(row.revisionId))).options.layers).toContainEqual({
        ...storefrontB,
        options: { membershipMode: 'RANK_ONLY' },
      });
      expect(inserts(statements, activationTable)).toHaveLength(4);
    }),
  );
  it('refuses non-JSON, unsafe text, and cycles before encoding', () => {
    const cycle = {};
    Object.assign(cycle, { cycle });
    const loneSurrogate = String.fromCodePoint(0xd8_00);
    const nul = String.fromCodePoint(0);
    const decodeStorageJson = Schema.decodeUnknownOption(ConfigurationJsonSchema);
    for (const value of [
      cycle,
      deepExtra(),
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      nul,
      loneSurrogate,
      { [loneSurrogate]: true },
      { [nul]: true },
      Array.from({ length: 1 }),
    ]) {
      expect(Option.isNone(decodeStorageJson(value))).toBe(true);
    }
    expect(Option.isSome(decodeStorageJson({ '🛒': ['kůň', 3, true, null] }))).toBe(true);
  });
  it.effect('canonicalizes nested object order without changing array order', () =>
    Effect.gen(function* verifyFingerprint() {
      const firstDigest: Effect.Effect<string, PlatformError.PlatformError> = fingerprintConfigurationSection({
        a: { x: 1, y: 2 },
        b: ['kůň', '🛒'],
      });
      const first = yield* firstDigest;
      const second = yield* fingerprintConfigurationSection(
        Object.fromEntries([
          ['b', ['kůň', '🛒']],
          [
            'a',
            Object.fromEntries([
              ['y', 2],
              ['x', 1],
            ]),
          ],
        ]),
      );
      const third = yield* fingerprintConfigurationSection({ a: { x: 1, y: 2 }, b: ['🛒', 'kůň'] });
      expect(first).toHaveLength(64);
      expect(second).toBe(first);
      expect(third).not.toBe(first);
    }),
  );
});
