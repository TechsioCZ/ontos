import { getReadOwnerFactsResolver, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CoreSearchStructuredBinding, OperationalScope, OwnerAuthorizationInput } from '@app/core-runtime';
import { ListAccessConditionSchema } from '@app/core-runtime/access/decision/list-access';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import {
  admitCoreSearchStaffUnit,
  coreSearchStaffRegistrationFingerprint,
} from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffUnitInput,
} from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffNotProvisioned } from '@app/core-runtime/search/foundation/staff-not-provisioned';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { ConfigurationRequestSchema } from '../../shared/apis/configuration.ts';
import { applicabilityBindingResourceDescriptor } from '../../shared/resources/applicability-binding.ts';
import { closedAssortmentBoundaryResourceDescriptor } from '../../shared/resources/closed-assortment-boundary.ts';
import { ruleRevisionResourceDescriptor } from '../../shared/resources/rule-revision.ts';
import { stableRuleResourceDescriptor } from '../../shared/resources/stable-rule.ts';
import { configurationRead } from '../../src/api/configuration.read.ts';
import {
  applicabilityBindings,
  ASSORTMENT_SCHEMA_NAME,
  closedBoundaries,
  ruleRevisions,
  stableRules,
} from '../../src/database/schema.ts';
import {
  assortmentAuthorizationCurrentForTransaction,
  assortmentOwnerAuthorizationOverlay,
} from '../../src/services/assortment-currentness.ts';
import { assortmentCurrentnessTargetFromFacts } from '../../src/services/assortment-currentness-target.ts';
import { assortmentManifest } from '../../vertical.manifest.ts';

/*
 * Assortment in the OntOS Search staff corpus (F-3, F-8). Every unit takes the company scope of the
 * one governed staff read of its records, the `required` configuration read. No Assortment record
 * has a staff visibility Core Access can express under that scope: Stable Rules and Rule Revisions
 * are Tenant records without a Legal Entity served under every selected company, a Rule stops being
 * readable when its retirement becomes effective, and Bindings, Boundaries and non-ALL Revisions are
 * readable only while their referenced owners attest currentness. No unit is indexed, Core
 * provisions none and no Assortment write reaches the corpus. Stable Rules and Rule Revisions are
 * exact-lookup only: the governed configuration read returns a live Rule or an ALL-selector Revision
 * to an authorized caller. Bindings and Boundaries are blocked: that read answers foreign currentness
 * unavailable for every live one, and the proposed-owner evidence of an action is not a read.
 */

const MODULE_ID = 'commerce.assortment';
const TENANT_ID = '10000000-0000-4000-8000-000000000001';
const LEGAL_ENTITY_ID = '30000000-0000-4000-8000-000000000001';
const STABLE_CODE = 'sezonni-vyprodej';
const notEvaluated = (dimension: string): string =>
  `Core Access does not evaluate the visibility dimension ${dimension}`;
const reason = (...dimensions: readonly string[]): string => dimensions.map(notEvaluated).join('; ');
const EFFECTIVE_PERIOD = 'effective-period';
const EVERY_LEGAL_ENTITY = 'every-legal-entity';
const FOREIGN_OWNER_CURRENTNESS = 'foreign-owner-currentness';

/** The Assortment registrations exactly as the deployment contract publishes them. */
const registrations = projectOntosStaffSearchRegistrations(assortmentManifest) ?? [];
const declaredResourceTypes = new Set<string>(assortmentManifest.publicSurface.resourceTypes.map(({ key }) => key));
const unitOf = (resourceType: string): CoreSearchStaffUnitInput => ({
  moduleId: MODULE_ID,
  resourceType,
  writerModuleKey: MODULE_ID,
});

it('registers Stable Rules and Rule Revisions exact-lookup only and Bindings and Boundaries blocked', () => {
  const adoptions = registrations.map(({ declaration, unit }) => [unit, admitCoreSearchStaffUnit(declaration)]);
  expect(adoptions).toStrictEqual([
    [
      unitOf(stableRuleResourceDescriptor.key),
      { kind: 'exact-lookup-only', reason: reason(EFFECTIVE_PERIOD, EVERY_LEGAL_ENTITY) },
    ],
    [
      unitOf(applicabilityBindingResourceDescriptor.key),
      { kind: 'blocked', reason: reason(EFFECTIVE_PERIOD, FOREIGN_OWNER_CURRENTNESS) },
    ],
    [
      unitOf(closedAssortmentBoundaryResourceDescriptor.key),
      { kind: 'blocked', reason: reason(EFFECTIVE_PERIOD, FOREIGN_OWNER_CURRENTNESS) },
    ],
    [
      unitOf(ruleRevisionResourceDescriptor.key),
      { kind: 'exact-lookup-only', reason: reason(EVERY_LEGAL_ENTITY, FOREIGN_OWNER_CURRENTNESS) },
    ],
  ]);
  // Every unit has the company scope of the configuration read, the only governed staff read of
  // Assortment records, and that read is an exact (detail) read, not a list.
  expect(configurationRead.descriptor.legalEntityScope).toBe('required');
  expect(configurationRead.descriptor.accessKind).toBe('detail');
  expect(registrations.map(({ declaration }) => declaration.legalEntityScope)).toStrictEqual(
    registrations.map(() => configurationRead.descriptor.legalEntityScope),
  );
  // Every unit is a record type the module declares, written by the module itself; the derived
  // proofs and Guest contexts are not staff records and are not offered to the corpus.
  expect(registrations.every(({ unit }) => declaredResourceTypes.has(unit.resourceType))).toBe(true);
  expect(registrations.map(({ unit }) => unit.resourceType)).not.toContain(`${MODULE_ID}.decision-set-proof`);
  expect(registrations.map(({ unit }) => unit.resourceType)).not.toContain(`${MODULE_ID}.guest-browse-context`);
});

/* The governed exact lookup behind each disposition ------------------------------------------ */

const at = '2026-09-28T09:00:00.000Z';
const operationAt = DateTime.makeUnsafe(at);
const readerScope: OperationalScope = {
  authContextRef: 'assortment-staff-search-lookup',
  authMethod: 'session',
  correlationId: 'assortment-staff-search-lookup',
  legalEntityId: LEGAL_ENTITY_ID,
  principalId: '20000000-0000-4000-8000-000000000001',
  tenantId: TENANT_ID,
};
const ruleRevisionId = 'rule-revision-1';
const stableRuleRow = { createdAt: at, stableCode: STABLE_CODE, stableRuleId: 'stable-rule-1', tenantId: TENANT_ID };
const revisionRow = {
  effect: 'ALLOW',
  purpose: 'PURCHASE',
  recordedAt: at,
  revisionNumber: 1,
  ruleRevisionId,
  selectorKind: 'ALL',
  semanticFingerprint: 'a'.repeat(64),
  tenantId: TENANT_ID,
};
const bindingRow = {
  applicabilityBindingId: 'binding-1',
  bindingKind: 'SHARED',
  channelResourceId: 'channel-1',
  customerGroupResourceId: null,
  effectiveFrom: at,
  legalEntityId: LEGAL_ENTITY_ID,
  marketResourceId: null,
  ruleRevisionId,
  storefrontResourceId: null,
  subjectKind: null,
  subjectResourceId: null,
  tenantId: TENANT_ID,
};
const boundaryRow = {
  channelResourceId: 'channel-1',
  closedBoundaryId: 'boundary-1',
  effectiveFrom: at,
  legalEntityId: LEGAL_ENTITY_ID,
  marketResourceId: null,
  purpose: 'PURCHASE',
  semanticFingerprint: 'b'.repeat(64),
  storefrontResourceId: null,
  subjectKind: 'COUNTERPARTY',
  subjectResourceId: 'counterparty-1',
  tenantId: TENANT_ID,
};

/** The owner table each statement of the configuration read names, with the stored row it finds. */
type OwnerTable = typeof applicabilityBindings | typeof closedBoundaries | typeof ruleRevisions | typeof stableRules;
type OwnerRow = typeof bindingRow | typeof boundaryRow | typeof revisionRow | typeof stableRuleRow;
const storedRow = (table: OwnerTable, values: OwnerRow) => {
  const stored = new Map(Object.entries(values));
  return Object.fromEntries(Object.keys(getTableColumns(table)).map((key) => [key, stored.get(key) ?? null]));
};
const tableName = (table: OwnerTable): string => `"${ASSORTMENT_SCHEMA_NAME}"."${getTableName(table)}"`;
const STORED_ROWS = [
  [tableName(stableRules), storedRow(stableRules, stableRuleRow)],
  [tableName(ruleRevisions), storedRow(ruleRevisions, revisionRow)],
  [tableName(applicabilityBindings), storedRow(applicabilityBindings, bindingRow)],
  [tableName(closedBoundaries), storedRow(closedBoundaries, boundaryRow)],
] as const;
const RUNTIME_ROLE = 'ontos_runtime';

/**
 * The owner decision on one exact configuration read, from the facts the shipped read declares, in a
 * real scoped transaction whose owner tables hold one live record of each kind and no end or
 * retirement fact.
 */
const configurationLookup = Effect.fn('AssortmentStaffSearch.configurationLookup')(function* configurationLookup(
  resourceType: string,
  resourceId: string,
) {
  const connection = testSqlConnection((sql) => {
    if (sql === 'select current_user::text as role') {
      return Effect.succeed([{ role: RUNTIME_ROLE }]);
    }
    if (sql.includes("current_setting('ontos.tenant_id'")) {
      return Effect.succeed([{ legal_entity_id: LEGAL_ENTITY_ID, role: RUNTIME_ROLE, tenant_id: TENANT_ID }]);
    }
    const stored = STORED_ROWS.find(([name]) => sql.includes(` from ${name} `));
    return Effect.succeed(stored === undefined ? [] : [stored[1]]);
  });
  const database = yield* makeWithDefaults().pipe(
    Effect.provide(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))),
  );
  const request = Schema.decodeUnknownSync(ConfigurationRequestSchema)({
    resource: { moduleId: MODULE_ID, resourceId, resourceType, tenantId: TENANT_ID },
  });
  // A read that declared no owner facts would ask no Current question: the target expectation below fails.
  const ownerFacts = getReadOwnerFactsResolver(configurationRead)?.(request, readerScope) ?? {};
  const input: OwnerAuthorizationInput = {
    capabilityKey: 'commerce.assortment.configuration.read',
    operation: 'read',
    operationAt,
    operationKey: 'commerce.assortment.api.configuration',
    ownerFacts,
    owningModuleKey: MODULE_ID,
    scope: readerScope,
    targets: [],
  };
  const target = assortmentCurrentnessTargetFromFacts(ownerFacts);
  expect(target).toBeDefined();
  return yield* database.transaction((transaction) =>
    installOperationalScope(transaction, readerScope).pipe(
      Effect.flatMap((executor) =>
        Effect.all(
          [
            assortmentOwnerAuthorizationOverlay.authorize(executor, input),
            target === undefined
              ? Effect.succeed(null)
              : assortmentAuthorizationCurrentForTransaction(executor).assess({
                  operationAt,
                  scope: readerScope,
                  target,
                }),
          ],
          { concurrency: 1 },
        ),
      ),
      Effect.map(([decision, currentness]) => [decision, currentness?.status === 'CURRENT' ? 'CURRENT' : currentness]),
    ),
  );
});

it.effect('returns a live Rule and ALL Revision by exact lookup and refuses every live Binding and Boundary', () =>
  Effect.gen(function* exactLookups() {
    const lookups = yield* Effect.all(
      [
        configurationLookup(stableRuleResourceDescriptor.key, stableRuleRow.stableRuleId),
        configurationLookup(applicabilityBindingResourceDescriptor.key, bindingRow.applicabilityBindingId),
        configurationLookup(closedAssortmentBoundaryResourceDescriptor.key, boundaryRow.closedBoundaryId),
        configurationLookup(ruleRevisionResourceDescriptor.key, ruleRevisionId),
      ],
      { concurrency: 1 },
    );
    const foreignCurrentnessUnavailable = { reason: 'foreign_currentness_unavailable', status: 'UNAVAILABLE' };
    expect(lookups).toStrictEqual([
      ['allowed', 'CURRENT'],
      ['unavailable', foreignCurrentnessUnavailable],
      ['unavailable', foreignCurrentnessUnavailable],
      ['allowed', 'CURRENT'],
    ]);
  }),
);

/* The staff corpus offered the Assortment registrations ------------------------------------- */

/** The tenant-wide scope a rebuild of a unit runs under. */
const tenantScope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000001',
    authContextRef: 'better-auth-session:assortment-staff-search-test',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId: TENANT_ID,
  }),
  correlationId: 'assortment-staff-search-test',
};
/** The Legal Entity scope of the owner's business transactions and of the caller's read. */
const scope: OperationalScope = { ...tenantScope, legalEntityId: LEGAL_ENTITY_ID };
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
  consumer: 'ontos-search',
  consumerScope: 'staff-corpus',
  tenantId: TENANT_ID,
} as const;
const decodedLexicalScope = Schema.decodeSync(LexicalScopeSchema)(lexicalScope);
const binding: CoreSearchStructuredBinding = {
  fingerprint: profileFingerprint,
  lexicalScope: decodedLexicalScope,
  profile,
  slicePin: coreSearchStableJson(decodedLexicalScope),
};
const corpusUnit = {
  moduleId: 'ontos-search',
  projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: 'ontos-search' },
  resourceType: 'ontos-search.entry',
  tenantId: TENANT_ID,
};
/** A caller who may list every record of every Assortment unit, in the Legal Entity and tenant-wide. */
const authorization: CoreSearchStaffAuthorization = {
  units: registrations.map((registration) => ({
    hiddenTitle: false,
    hiddenWeightClasses: [],
    legalEntityIds: [LEGAL_ENTITY_ID],
    predicate: {
      groups: [{ clauses: [{ conditions: [Schema.decodeSync(ListAccessConditionSchema)({ _tag: 'AllInScope' })] }] }],
    },
    registrationFingerprint: coreSearchStaffRegistrationFingerprint(registration, profileFingerprint),
    tenantWide: true,
    unit: registration.unit,
  })),
};

/** The entry an Assortment record would be written as, were its unit indexed. */
const upsert = (unit: CoreSearchStaffUnitInput, resourceId: string): CoreSearchStaffEntryWriteInput => ({
  columns: { legalEntityId: LEGAL_ENTITY_ID, listAccess: { recordKey: resourceId, teamIds: [] }, unit },
  kind: 'upsert',
  resourceId,
  structured: {
    codes: [],
    facets: [],
    fields: [
      {
        role: 'title',
        source: { fact: 'stable-code', grants: { display: true, match: true }, revision: '1' },
        text: STABLE_CODE,
      },
    ],
    members: [],
    metrics: [],
  },
  title: STABLE_CODE,
  version: '1',
});
const request: CoreSearchStructuredPageRequestInput = {
  binding: 'assortment-staff-search',
  counts: [],
  filters: [],
  include: { matchedMembers: 50, total: true },
  lexical: {
    query: STABLE_CODE,
    request: {
      policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
      rules: [],
      scope: lexicalScope,
      slots: [{ alternatives: [{ kind: 'token', text: STABLE_CODE }], id: 'slot-0' }],
    },
  },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint,
  unit: corpusUnit,
};

/** The refusal of one write or epoch change, or `applied` when Core took it. */
const isNotProvisioned = Schema.is(CoreSearchStaffNotProvisioned);
const refusal = <Value, Failure>(effect: Effect.Effect<Value, Failure>) =>
  Effect.match(effect, {
    onFailure: (failure) => (isNotProvisioned(failure) ? failure.unit : 'other refusal'),
    onSuccess: () => 'applied',
  });

it.effect('never lets an Assortment record into the staff corpus: Core provisions no Assortment unit', () =>
  Effect.gen(function* refusesAssortmentWrites() {
    const corpus = yield* makeInMemoryCoreSearchStaffCorpus({
      binding,
      corpus: Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusUnit),
      units: registrations,
    });
    const writer = corpus.writer(MODULE_ID);
    const units = registrations.map(({ unit }) => unit);
    const outcomes = yield* Effect.forEach(
      units,
      (unit, index) => {
        const resourceId = `70000000-0000-4000-8000-00000000000${String(index)}`;
        return Effect.all([
          refusal(writer.changeEpoch({ kind: 'begin', unit }, tenantScope)),
          refusal(writer.write(upsert(unit, resourceId), scope)),
          refusal(writer.write({ kind: 'tombstone', resourceId, unit, version: '2' }, scope)),
        ]);
      },
      { concurrency: 1 },
    );
    expect(outcomes).toStrictEqual(units.map((unit) => [unit, unit, unit]));
    // A caller authorized for every Assortment unit finds nothing: no unit is served.
    const page = yield* corpus.queryPage(request, authorization, scope);
    expect(page.hits).toStrictEqual([]);
    expect(page.total).toBe(0);
  }),
);
