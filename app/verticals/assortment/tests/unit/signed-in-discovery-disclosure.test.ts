import {
  DiscoveryDisclosureRequestSchema,
  DiscoveryDisclosureResponseSchema,
  MAX_DISCOVERY_DISCLOSURE_PRODUCTS,
  SignedInDiscoveryDisclosureResponseSchema,
  SignedInDiscoveryDisclosureRequestSchema,
  partitionsSignedInDiscoveryRequest,
} from '@app/assortment-contracts/discovery-disclosure';
import { guestProductClassificationOperation } from '@app/catalog-selection-contracts/guest-product-classification';
import { guestStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import type { SignedInStorefrontDiscoveryContextSchema } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { signedInStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { callOkSchema } from '@app/core-runtime/sdk';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Layer, Option, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import {
  OperationalScopeTransaction,
  installOperationalScopeFromTransactionService,
} from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { getReadCalls, getReadRun } from '../../../../packages/core-runtime/src/reads/definition.ts';
import { canonicalAssortmentOwnerIdPattern } from '../../shared/domain/canonical-references.ts';
import { discoveryDisclosureRead } from '../../src/api/discovery-disclosure.read.ts';
import { assortmentMeaningFingerprint } from '../../src/services/policy-administration.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const id = (n: number) => `018f8b4e-35a2-7b51-8d56-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const legalEntityId = id(2);
const storefrontAppId = 'shop';
const storefrontApplicationId = id(3);
const profileId = id(4);
const instant = '2026-09-22T10:00:00.000Z';
const at = DateTime.makeUnsafe(instant);
const expires = DateTime.add(at, { hours: 1 });
const revision = 'c'.repeat(64);
const storefront: OperationalScope = {
  authBindingId: id(5),
  authContextRef: 'storefront-key',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: id(82),
  legalEntityId,
  principalId: id(6),
  tenantId,
  trustedStorefrontId: storefrontAppId,
};
const relay = (scope: OperationalScope, appId = 'commerce-search') =>
  trustVerifiedGatewayPrincipalContext(scope, revision, undefined, {
    appId,
    buildMarker: 'test-build',
    principalId: id(7),
  });
const product = (n: number) => ({
  moduleId: 'commerce.catalog',
  resourceId: id(n),
  resourceType: 'commerce.catalog.product',
  tenantId,
});
const visible = product(11);
const denied = product(12);
const privateProduct = product(13);
const tuple = { channel: 'B2C', languageTag: 'cs-CZ', marketId: id(8) } as const;
const evidenceRef = `v1:${'a'.repeat(64)}`;
const discoveryProof = `ccc:discovery:v1:${'a'.repeat(16)}.${'b'.repeat(48)}`;
const selection = { ...tuple, discoveryProof, evidenceRef, productRefs: [visible, denied] };
const request = Schema.decodeUnknownSync(DiscoveryDisclosureRequestSchema)(selection);
const admission: typeof SignedInStorefrontDiscoveryContextSchema.Encoded = {
  ...tuple,
  evaluatedAt: instant,
  evidenceRef,
  nextApplicabilityBoundary: DateTime.formatIso(expires),
  principalId: id(9),
  retailProfileId: profileId,
  sellingLegalEntityId: legalEntityId,
  storefrontAppId,
  storefrontApplicationId,
  subject: { bindingId: id(10), kind: 'RETAIL', profileId },
  tenantId,
  visibility: 'PUBLIC',
};
const admitted = { context: admission, outcome: 'ADMITTED' };
const guestRequest = Schema.decodeUnknownSync(DiscoveryDisclosureRequestSchema)({ ...tuple, productRefs: [visible] });
const guestOwner = 'commerce.customer-context';
const guestScope = { ...tuple, sellingLegalEntityId: legalEntityId, storefrontAppId, tenantId };
const guestAdmission = {
  ...guestScope,
  evaluatedAt: instant,
  guestEvidence: {
    evidenceRef: {
      moduleId: guestOwner,
      resourceId: evidenceRef,
      resourceType: 'commerce.customer-context.guest-storefront-discovery-admission',
      tenantId,
    },
    ownerModuleId: guestOwner,
  },
  materialBasis: {
    basisKey: evidenceRef,
    interval: {},
    revisions: {
      marketAssociationId: 'association',
      marketAssociationRevision: 1,
      marketDefinitionRevisionId: 'definition',
      registryOwnerRevision: 'registry',
    },
    storefrontApplicationId,
    tuple: guestScope,
  },
  subject: { kind: 'GUEST', subjectRef: evidenceRef },
};
const operation = signedInStorefrontDiscoveryContextOperation;
const { descriptor } = discoveryDisclosureRead;

it('pins the signed-in CCC operation and never decodes partial proof, identity or B2B as a Guest request', () => {
  expect(request).toStrictEqual(selection);
  expect(Schema.encodeSync(DiscoveryDisclosureRequestSchema)(request)).toStrictEqual(selection);
  expect(Schema.decodeUnknownSync(Schema.toType(DiscoveryDisclosureRequestSchema))(request)).toStrictEqual(selection);
  expect(Schema.decodeUnknownSync(Schema.toCodecJson(DiscoveryDisclosureRequestSchema))(selection)).toStrictEqual(
    selection,
  );
  expect(getReadCalls(discoveryDisclosureRead)['signedIn']?.operation.provider).toStrictEqual(operation.provider);
  const guest = { ...tuple, productRefs: [visible] };
  const decode = Schema.decodeUnknownOption(DiscoveryDisclosureRequestSchema);
  expect(decode(guest)).toEqual(Option.some(guest));
  for (const invalid of [
    { ...guest, discoveryProof },
    { ...guest, evidenceRef },
    { ...guest, retailProfileId: profileId },
    { ...selection, productRefs: [visible, visible] },
    { ...selection, productRefs: [{ ...visible, principalId: admission.principalId }] },
    { ...selection, productRefs: [visible, { ...denied, tenantId: id(97) }] },
    { ...selection, productRefs: [visible, { ...visible, resourceId: visible.resourceId.toUpperCase() }] },
    { ...selection, principalId: admission.principalId },
    { ...selection, discoveryProof: 'made-up' },
    { ...selection, channel: 'B2B', counterpartyId: id(15) },
    { ...selection, visibility: 'PROTECTED' },
  ]) {
    expect(Option.isNone(decode(invalid))).toBe(true);
    expect(Option.isNone(Schema.encodeUnknownOption(DiscoveryDisclosureRequestSchema)(invalid))).toBe(true);
  }
});

const rule = (
  n: number,
  ref: typeof visible,
  audience: 'SUBJECT' | 'SHARED' | 'COMMERCE_CUSTOMER_GROUP',
  effect: 'ALLOW' | 'DENY',
) => ({
  bindingEnd: null,
  bindingId: id(n),
  bindingKind: audience,
  channelResourceId: tuple.channel,
  customerGroupResourceId: audience === 'COMMERCE_CUSTOMER_GROUP' ? id(88) : null,
  effectiveFrom: DateTime.toDateUtc(at),
  legalEntityId,
  marketResourceId: tuple.marketId,
  revisionEffect: effect,
  revisionId: id(n + 1),
  revisionNumber: 1,
  revisionPurpose: 'VISIBILITY',
  selectorKind: 'PRODUCT',
  selectorOwnerModuleId: ref.moduleId,
  selectorResourceId: ref.resourceId,
  selectorResourceType: ref.resourceType,
  semanticFingerprint: `rule-${n}`,
  stableRuleId: id(n + 2),
  stableRuleRetiredAt: null,
  storefrontResourceId: storefrontApplicationId,
  subjectKind: audience === 'SUBJECT' ? 'RETAIL_CUSTOMER_PROFILE' : null,
  subjectResourceId: audience === 'SUBJECT' ? profileId : null,
  tenantId,
});
const extraProducts = Array.from({ length: MAX_DISCOVERY_DISCLOSURE_PRODUCTS - 2 }, (_, index) => product(300 + index));
const rules = [
  rule(20, visible, 'SHARED', 'ALLOW'),
  rule(30, denied, 'SHARED', 'ALLOW'),
  rule(40, denied, 'SUBJECT', 'DENY'),
  rule(50, privateProduct, 'SUBJECT', 'ALLOW'),
  ...[15, 16, 17].map((n) => rule(n * 10, product(n), 'SHARED', 'ALLOW')),
];
const emptyBoundary = {
  admissionSetId: id(70),
  boundaryId: id(71),
  channelResourceId: tuple.channel,
  collectionCompleteness: 'COMPLETE',
  collectionContentHash: assortmentMeaningFingerprint({ entries: [] }),
  collectionMemberCount: 0,
  collectionPurpose: 'VISIBILITY',
  collectionRevisionId: id(72),
  effectiveFrom: DateTime.toDateUtc(at),
  effectiveTo: null,
  entryKind: null,
  entryOwnerModuleId: null,
  entryResourceId: null,
  entryResourceType: null,
  legalEntityId,
  marketResourceId: null,
  ordinal: null,
  semanticFingerprint: 'empty',
  setKind: 'EMPTY',
  storefrontResourceId: null,
  subjectKind: 'RETAIL_CUSTOMER_PROFILE',
  subjectResourceId: profileId,
};

const categoryRef = { ...product(83), resourceType: 'commerce.catalog.product-category' };
const categoryBoundary = {
  ...emptyBoundary,
  collectionContentHash: assortmentMeaningFingerprint({ entries: [{ categoryRef, kind: 'CATEGORY' }] }),
  collectionMemberCount: 1,
  entryKind: 'CATEGORY',
  entryOwnerModuleId: categoryRef.moduleId,
  entryResourceId: categoryRef.resourceId,
  entryResourceType: categoryRef.resourceType,
  ordinal: 0,
  setKind: 'ENTRIES',
};
const observation = {
  completeness: {
    observedAt: instant,
    ownerRevision: 'assignments:1;hierarchy:5',
    scope: {
      declaredScopeRef: `tenant-category-classification:${tenantId}`,
      kind: 'SAFELY_BROADER_SCOPE',
      predicateRef: `product-classification:${tenantId}:${visible.resourceId}:effective-at:${instant}`,
    },
  },
  effectiveAt: instant,
  facts: { ancestors: [], directCategories: [categoryRef], revision: { assignments: 1, hierarchy: 5 } },
  observedAt: instant,
  productRef: visible,
};
interface Fixture {
  readonly boundary?: 'CLOSED' | 'CONFLICT';
  readonly category?: 'CURRENT' | 'STALE';
  readonly first?: unknown;
  readonly fullBatch?: boolean;
  readonly guest?: boolean;
  readonly includeGroup?: boolean;
  readonly invalidated?: boolean;
  readonly legacyScope?: 'SHARED_MARKET' | 'SHARED_STOREFRONT' | 'SUBJECT' | 'GROUP' | 'BOUNDARY';
  readonly malformedDeny?: boolean;
  readonly operationAt?: DateTime.Utc;
  readonly ordinaryConflict?: boolean;
  readonly populationChanged?: boolean;
  readonly productRefs?: readonly (typeof visible)[];
  readonly proofFailure?: 'MISSING' | 'MALFORMED' | 'REUSED' | 'FOREIGN';
  readonly releaseAt?: DateTime.Utc;
  readonly scheduled?: DateTime.Utc;
  readonly scope?: OperationalScope;
  readonly second?: unknown;
}

// Exact commercial-scope queries do not return the malformed DENY. Only the unfiltered
// SHARED population or the identified scope checks can detect it.
const rulesFor = (fixture: Fixture) =>
  fixture.fullBatch === true
    ? [...rules, ...extraProducts.map((ref, index) => rule(500 + index * 10, ref, 'SHARED', 'ALLOW'))]
    : rules;

const sharedPopulation = (fixture: Fixture) => {
  const { guest, legacyScope, populationChanged } = fixture;
  const shared = rulesFor(fixture).filter(({ bindingKind }) => bindingKind === 'SHARED');
  const bindings = (guest === true ? shared.slice(0, 1) : shared).map((row) => ({ ...row, effectiveFrom: instant }));
  if (legacyScope === 'SHARED_MARKET' || legacyScope === 'SHARED_STOREFRONT') {
    bindings.push({
      ...rule(90, visible, 'SHARED', 'DENY'),
      effectiveFrom: instant,
      marketResourceId: legacyScope === 'SHARED_MARKET' ? tuple.marketId.toUpperCase() : tuple.marketId,
      storefrontResourceId: legacyScope === 'SHARED_STOREFRONT' ? storefrontAppId : storefrontApplicationId,
    });
  }
  return { bindings, generation: populationChanged === true ? id(81) : id(80) };
};

// One statement asks for every legacy scope and for the four instants a schedule can change the decision at.
const policyWindowRow = (sql: string, params: readonly unknown[], fixture: Fixture) => {
  expect(params).toContain(tenantId);
  expect(params).toContain(legalEntityId);
  expect(params).toContain(profileId);
  expect(params).toContain('VISIBILITY');
  expect(params).toContain(canonicalAssortmentOwnerIdPattern.source);
  expect(params).not.toContain(tuple.marketId);
  expect(params).not.toContain(storefrontApplicationId);
  for (const column of ['subject_resource_id', 'market_resource_id', 'storefront_resource_id']) {
    expect(sql).toContain(`"${column}" collate "C" !~`);
  }
  expect(params).toContain('SUBJECT');
  expect(params).toContain('COMMERCE_CUSTOMER_GROUP');
  const { legacyScope, scheduled } = fixture;
  return {
    bindingEnd: null,
    bindingStart: null,
    boundaryEnd: null,
    boundaryStart: scheduled === undefined ? null : DateTime.toDateUtc(scheduled),
    incomparableBindingId: legacyScope === 'SUBJECT' || legacyScope === 'GROUP' ? id(90) : null,
    incomparableBoundaryId: legacyScope === 'BOUNDARY' ? emptyBoundary.boundaryId : null,
  };
};

const boundaryRows = (fixture: Fixture) => {
  if (fixture.category !== undefined) {
    return [categoryBoundary];
  }
  if (fixture.boundary === 'CONFLICT') {
    return [emptyBoundary, { ...emptyBoundary, boundaryId: id(73) }];
  }
  return fixture.boundary === 'CLOSED' ? [emptyBoundary] : [];
};

const ordinaryRows = (fixture: Fixture) => {
  if (fixture.ordinaryConflict === true) {
    return [...rules, rule(90, denied, 'SUBJECT', 'ALLOW')];
  }
  if (fixture.malformedDeny === true) {
    return [...rules, rule(90, { ...visible, resourceId: visible.resourceId.toUpperCase() }, 'SUBJECT', 'DENY')];
  }
  return fixture.includeGroup === true
    ? [...rules, rule(60, visible, 'COMMERCE_CUSTOMER_GROUP', 'DENY')]
    : rulesFor(fixture);
};

// Only the SQL transport and the remote owner are scripted. The registered run, full decision sets,
// boundary resolution, ordinary precedence and persisted proof creation are the production implementations.
const runRead = (fixture: Fixture = {}) => {
  const calls: string[] = [];
  const statements: string[] = [];
  const persisted: (readonly unknown[])[] = [];
  /** How many decisions had been persisted when each owner call was made. */
  const persistedAtCall: number[] = [];
  /** How many owner calls had been made when each policy transaction opened. */
  const transactions: number[] = [];
  const transaction = Effect.fnUntraced(function* makeTransaction() {
    transactions.push(calls.length);
    const connection = testSqlConnection((sql, params) =>
      Effect.sync(() => {
        statements.push(sql);
        if (sql.startsWith('insert into')) {
          const rows = [];
          for (let offset = 0; offset < params.length; offset += 6) {
            const record = params.slice(offset, offset + 6);
            persisted.push(record);
            const failure = record.includes('INELIGIBLE') ? fixture.proofFailure : undefined;
            if (failure === 'MISSING') {
              continue;
            }
            const decisionEvidenceId = failure === 'REUSED' ? id(101) : id(100 + persisted.length);
            rows.push({
              decisionEvidenceId: failure === 'MALFORMED' ? 'not-an-evidence-id' : decisionEvidenceId,
              requestFingerprint: failure === 'FOREIGN' ? 'wrong-product' : record[2],
            });
          }
          return rows.toReversed();
        }
        if (sql.includes('!~')) {
          expect(fixture.guest).not.toBe(true);
          return [policyWindowRow(sql, params, fixture)];
        }
        if (fixture.guest === true) {
          expect(params).not.toContain(profileId);
          expect(sql).toContain('assortment_applicability_bindings');
          return rules.slice(0, 1);
        }
        expect(params).toContain(profileId);
        if (sql.includes('assortment_closed_boundaries')) {
          return boundaryRows(fixture);
        }
        expect(sql).toContain('assortment_applicability_bindings');
        return ordinaryRows(fixture);
      }),
    );
    const pg = yield* Layer.build(
      scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
    );
    const database = yield* Effect.provideContext(makeWithDefaults(), pg);
    return yield* installOperationalScopeFromTransactionService(storefront).pipe(
      Effect.provideService(OperationalScopeTransaction, {
        delete: database.delete.bind(database),
        insert: database.insert.bind(database),
        install: () => Effect.succeed('session_setting' as const),
        scopedRoutineInvoker: () => ({
          invoke: (routine) => {
            statements.push(routine.name);
            if (routine.name === 'read_guest_visibility_candidates') {
              return Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([
                { payload: sharedPopulation(fixture) },
              ]).pipe(Effect.orDie);
            }
            expect(routine.name).toBe('lock_decision_set_fence');
            const generation = fixture.invalidated === true && calls.length === 2 ? id(81) : id(80);
            return Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([{ generation }]).pipe(Effect.orDie);
          },
        }),
        select: database.select.bind(database),
        update: database.update.bind(database),
        verify: Effect.succeed(Option.some({ legal_entity_id: legalEntityId, tenant_id: tenantId })),
      }),
    );
  });
  const run = getReadRun(discoveryDisclosureRead);
  const productRefs = fixture.category === undefined ? fixture.productRefs : [visible];
  const signedInRequest =
    productRefs === undefined
      ? request
      : Schema.decodeUnknownSync(DiscoveryDisclosureRequestSchema)({ ...selection, productRefs });
  const input = fixture.guest === true ? guestRequest : signedInRequest;
  const read =
    run === undefined
      ? Effect.die('Missing disclosure run')
      : run(input, {
          access: {},
          call: (name, ...args) => {
            calls.push(name);
            persistedAtCall.push(persisted.length);
            if (fixture.guest === true) {
              expect(name).toBe('guest');
              expect(args[0]).toStrictEqual({ ...tuple, storefrontAppId, tenantId });
              return Schema.decodeUnknownEffect(callOkSchema(guestStorefrontDiscoveryContextOperation.response))({
                _tag: 'Ok',
                value: { context: guestAdmission, outcome: 'ADMITTED' },
              }).pipe(Effect.orDie);
            }
            if (fixture.category !== undefined && name === 'classification') {
              const stale = { operation: 'VERIFY_CURRENT', reason: 'revision changed', status: 'STALE' };
              const current = { observation, operation: 'VERIFY_CURRENT', status: 'CURRENT' };
              const verification = fixture.category === 'STALE' ? stale : current;
              const value = calls.length === 2 ? { observation, operation: 'OBSERVE' } : verification;
              expect(args[0]).toMatchObject({
                channel: tuple.channel,
                request: { effectiveAt: at, operation: value.operation },
                storefrontAppId,
              });
              return Schema.decodeUnknownEffect(callOkSchema(guestProductClassificationOperation.response))({
                _tag: 'Ok',
                value,
              }).pipe(Effect.orDie);
            }
            expect(name).toBe('signedIn');
            expect(args[0]).toStrictEqual({ ...tuple, discoveryProof, storefrontAppId, tenantId });
            const answer = calls.length === 1 ? fixture.first : fixture.second;
            return Schema.decodeUnknownEffect(callOkSchema(operation.response))({
              _tag: 'Ok',
              value: answer ?? admitted,
            }).pipe(Effect.orDie);
          },
          execution: {
            compositionRevision: revision,
            identity: { _tag: 'Request', via: 'person' },
            operationKey: descriptor.readKey,
            owningModuleKey: descriptor.owningModuleKey,
          },
          readKey: descriptor.readKey,
          scope: fixture.scope ?? relay({ ...storefront }),
          transaction: (body) =>
            transaction().pipe(
              Effect.scoped,
              Effect.orDie,
              Effect.flatMap((tx) =>
                body({ transaction: tx }, { operationAt: fixture.operationAt ?? at, sequence: 1 }),
              ),
            ),
        });
  const release = fixture.releaseAt ?? at;
  return {
    calls,
    persisted,
    persistedAtCall,
    read: TestClock.setTime(DateTime.toEpochMillis(release)).pipe(Effect.andThen(read)),
    statements,
    transactions,
  };
};

it.effect('partitions SHARED winners and persisted Retail subject denials for the exact profile', () =>
  Effect.gen(function* check() {
    const { calls, persisted, read } = runRead();
    const { result } = yield* read;
    expect(calls).toEqual(['signedIn', 'signedIn']);
    expect(result.inclusions.map(({ productRef }) => productRef)).toStrictEqual([visible]);
    expect(result).toMatchObject({
      admission: { evidenceRef, principalId: admission.principalId },
      context: {
        subject: {
          kind: 'IDENTIFIED',
          subject: { kind: 'RETAIL_CUSTOMER_PROFILE', profileRef: { resourceId: profileId } },
        },
      },
      excludedProductRefs: [denied],
    });
    expect(result.inclusions[0]?.coverage).toMatchObject({
      context: result.context,
      productRef: visible,
      proof: { evidenceRef: { resourceId: id(101) } },
      state: 'ESTABLISHED',
    });
    expect(persisted).toHaveLength(2);
    expect(persisted[0]).toContain('ELIGIBLE');
    expect(persisted[1]).toContain('INELIGIBLE');
    expect(persisted[1]).toContainEqual(expect.stringContaining(denied.resourceId));
    for (const value of [admission.principalId, admission.subject.bindingId, evidenceRef]) {
      expect(persisted[0]).toContainEqual(expect.stringContaining(value));
    }
    expect(persisted.flat()).not.toContainEqual(expect.stringContaining(discoveryProof));
    const encoded = yield* Schema.encodeEffect(DiscoveryDisclosureResponseSchema)(result);
    expect(encoded).not.toHaveProperty('discoveryProof');
    expect(encoded).toHaveProperty('excludedProductRefs', [denied]);
    const decode = Schema.decodeUnknownOption(DiscoveryDisclosureResponseSchema);
    expect(Option.isSome(decode(encoded))).toBe(true);
    expect(Option.isNone(decode({ ...encoded, admission: { ...admission, marketId: id(42) } }))).toBe(true);
    expect(
      Option.isNone(
        decode({ ...encoded, inclusions: encoded.inclusions.map((item) => ({ ...item, productRef: privateProduct })) }),
      ),
    ).toBe(true);
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects missing, overlapping, duplicate, foreign or over-budget signed Product decisions on the wire', () =>
  Effect.gen(function* check() {
    const { result } = yield* runRead().read;
    const encoded = yield* Schema.encodeUnknownEffect(SignedInDiscoveryDisclosureResponseSchema)(result);
    const decode = Schema.decodeUnknownOption(DiscoveryDisclosureResponseSchema);
    const { admission: current, context, inclusions, policyGeneration } = encoded;
    const missingExclusions = { admission: current, context, inclusions, policyGeneration };
    const reusedProof = inclusions.map((item) => ({
      ...item,
      coverage: { ...item.coverage, productRef: privateProduct },
      productRef: privateProduct,
    }));
    for (const invalid of [
      missingExclusions,
      { ...encoded, inclusions: [...inclusions, ...inclusions] },
      { ...encoded, inclusions: [...inclusions, ...reusedProof] },
      { ...encoded, inclusions: inclusions.map((item) => ({ ...item, coverage: { ...item.coverage, proof: {} } })) },
      { ...encoded, excludedProductRefs: [visible] },
      { ...encoded, excludedProductRefs: [denied, denied] },
      { ...encoded, excludedProductRefs: [{ ...denied, resourceId: denied.resourceId.toUpperCase() }] },
      { ...encoded, excludedProductRefs: [{ ...denied, tenantId: id(97) }], inclusions: [] },
      { ...encoded, excludedProductRefs: [{ ...denied, resourceType: 'commerce.catalog.variant' }] },
      { ...encoded, excludedProductRefs: [{ ...denied, reason: 'DENY' }] },
      {
        ...encoded,
        excludedProductRefs: Array.from({ length: MAX_DISCOVERY_DISCLOSURE_PRODUCTS }, (_, i) => product(i + 100)),
      },
    ]) {
      expect(Option.isNone(decode(invalid))).toBe(true);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('checks the exact requested partition, not just the number of decisions', () =>
  Effect.gen(function* check() {
    const { result } = yield* runRead().read;
    const signed = yield* Schema.decodeUnknownEffect(SignedInDiscoveryDisclosureRequestSchema)(selection);
    const response = yield* Schema.decodeUnknownEffect(Schema.toType(SignedInDiscoveryDisclosureResponseSchema))(
      result,
    );
    const other = yield* Schema.decodeUnknownEffect(SignedInDiscoveryDisclosureRequestSchema)({
      ...selection,
      productRefs: [privateProduct],
    });
    expect(partitionsSignedInDiscoveryRequest(signed, response)).toBe(true);
    expect(partitionsSignedInDiscoveryRequest(signed, { ...response, excludedProductRefs: [] })).toBe(false);
    expect(partitionsSignedInDiscoveryRequest(signed, { ...response, excludedProductRefs: other.productRefs })).toBe(
      false,
    );
    expect(partitionsSignedInDiscoveryRequest(other, response)).toBe(false);
  }).pipe(withStandInDatabaseClock),
);

it.effect('renews the admission even for an empty signed batch with no exclusions', () =>
  Effect.gen(function* check() {
    const { calls, persisted, read } = runRead({ productRefs: [] });
    const { result } = yield* read;
    expect(result).toMatchObject({ excludedProductRefs: [], inclusions: [] });
    expect(calls).toEqual(['signedIn', 'signedIn']);
    expect(persisted).toEqual([]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('keeps an expressly anonymous request anonymous and never reads identified policy for it', () =>
  Effect.gen(function* check() {
    const { calls, read } = runRead({ guest: true });
    const { result } = yield* read;
    expect(calls).toEqual(['guest', 'guest']);
    expect(result.context.subject.kind).toBe('GUEST_PURCHASE_CONTEXT');
    expect(result).not.toHaveProperty('admission');
    expect(result).not.toHaveProperty('excludedProductRefs');
    expect(result).not.toHaveProperty('policyGeneration');
    expect(result.inclusions.map(({ productRef }) => productRef)).toStrictEqual([visible]);
    const encoded = yield* Schema.encodeEffect(DiscoveryDisclosureResponseSchema)(result);
    expect(
      Option.isNone(
        Schema.decodeUnknownOption(DiscoveryDisclosureResponseSchema)({ ...encoded, excludedProductRefs: [] }),
      ),
    ).toBe(true);
  }).pipe(withStandInDatabaseClock),
);

it.effect.each([
  ['Retail, SHARED market DENY', { legacyScope: 'SHARED_MARKET' }],
  ['Retail, SHARED storefront DENY', { legacyScope: 'SHARED_STOREFRONT' }],
  ['Guest, SHARED storefront DENY', { guest: true, legacyScope: 'SHARED_STOREFRONT' }],
  ['Retail subject DENY', { legacyScope: 'SUBJECT' }],
  ['Retail group DENY', { legacyScope: 'GROUP' }],
  ['Retail closed Boundary', { legacyScope: 'BOUNDARY' }],
  ['Retail, changed SHARED population', { populationChanged: true }],
] as const)('fails closed before persisting a decision for an unprovable scope: %s', ([, fixture]) =>
  Effect.gen(function* check() {
    const { persisted, read } = runRead(fixture);
    expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(read))).toBe(true);
    expect(persisted).toEqual([]);
  }).pipe(withStandInDatabaseClock),
);

it.effect(
  'decides in the transaction that found no Category rule, between the two admissions and before the fence',
  () =>
    Effect.gen(function* check() {
      const { calls, persisted, persistedAtCall, read, transactions } = runRead();
      yield* read;
      expect(calls).toEqual(['signedIn', 'signedIn']);
      expect(persisted).toHaveLength(2);
      // The renewed admission protects a decision that is already made: it is never asked before one.
      expect(persistedAtCall).toEqual([0, 2]);
      // The decision, and the policy generation read again after the renewed admission.
      expect(transactions).toEqual([1, 2]);
    }).pipe(withStandInDatabaseClock),
);

it.effect('observes and renews Catalog classifications required only by a Retail Boundary', () =>
  Effect.gen(function* check() {
    const { calls, read, transactions } = runRead({ category: 'CURRENT' });
    const { result } = yield* read;
    expect(calls).toEqual(['signedIn', 'classification', 'classification', 'signedIn']);
    // The probe, the decision with the observed classification, and the fence.
    expect(transactions).toEqual([1, 2, 4]);
    expect(result.inclusions.map(({ productRef }) => productRef)).toStrictEqual([visible]);
    expect(result).toHaveProperty('excludedProductRefs', []);
  }).pipe(withStandInDatabaseClock),
);

it.effect('applies the exact closed Boundary before any SHARED allowance', () =>
  Effect.gen(function* check() {
    const { persisted, read, statements } = runRead({ boundary: 'CLOSED' });
    const { result } = yield* read;
    expect(result.inclusions).toEqual([]);
    expect(result).toHaveProperty('excludedProductRefs', [visible, denied]);
    expect(persisted).toHaveLength(2);
    expect(persisted.every((params) => params.includes('INELIGIBLE'))).toBe(true);
    // Only the classification question reads ordinary candidates.
    expect(
      statements.filter((sql) => sql.includes('assortment_applicability_bindings') && !sql.includes('!~')),
    ).toHaveLength(1);
  }).pipe(withStandInDatabaseClock),
);

it.effect.each([
  ['direct request', { ...storefront }],
  ['unbound proof correlation', relay({ ...storefront, correlationId: 'unknown' })],
  ['staff session', relay({ ...storefront, authMethod: 'session' })],
  ['other caller', relay({ ...storefront }, 'commerce-storefront-api')],
] as const)('rejects %s without consulting any owner', ([, scope]) =>
  Effect.gen(function* check() {
    const { calls, read } = runRead({ scope });
    expect(Schema.is(ReadPermissionDenied)(yield* Effect.flip(read))).toBe(true);
    expect(calls).toEqual([]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('does not downgrade revoked admission after the exact policy evaluation', () =>
  Effect.gen(function* check() {
    const { calls, read } = runRead({ second: { outcome: 'DENIED' } });
    expect(Schema.is(ReadPermissionDenied)(yield* Effect.flip(read))).toBe(true);
    expect(calls).toEqual(['signedIn', 'signedIn']);
  }).pipe(withStandInDatabaseClock),
);

const changed = (fields: Partial<typeof admission>) => ({ ...admitted, context: { ...admission, ...fields } });
const transition = DateTime.add(at, { seconds: 1 });
const transitionIso = DateTime.formatIso(transition);
const renewedAt = DateTime.add(transition, { seconds: 1 });
const renewed = changed({ evaluatedAt: DateTime.formatIso(renewedAt) });
it.effect('uses the policy transaction time between the first and renewed Retail admissions', () =>
  Effect.gen(function* check() {
    const { result } = yield* runRead({ operationAt: transition, releaseAt: renewedAt, second: renewed }).read;
    const encoded = yield* Schema.encodeEffect(DiscoveryDisclosureResponseSchema)(result);
    expect(encoded).toMatchObject({
      admission: renewed.context,
      context: { trustedContext: { operationTime: transitionIso } },
      excludedProductRefs: [denied],
    });
  }).pipe(withStandInDatabaseClock),
);

it.effect('binds signed-in disclosure to both written and scheduled policy changes', () =>
  Effect.gen(function* policyWindow() {
    const { result } = yield* runRead({ scheduled: transition }).read;
    const encoded = yield* Schema.encodeEffect(DiscoveryDisclosureResponseSchema)(result);
    expect(encoded).toMatchObject({ policyBoundary: transitionIso, policyGeneration: id(80) });
    const decode = Schema.decodeUnknownOption(DiscoveryDisclosureResponseSchema);
    expect(Option.isNone(decode({ ...encoded, policyGeneration: '' }))).toBe(true);
    expect(Option.isNone(decode({ ...encoded, policyBoundary: instant }))).toBe(true);
  }).pipe(withStandInDatabaseClock),
);
it.effect.each([
  ['owner outage', { first: { outcome: 'UNAVAILABLE', retryable: true } }],
  ['stale expected evidence', { first: changed({ evidenceRef: `v1:${'f'.repeat(64)}` }) }],
  ['future admission', { first: changed({ evaluatedAt: transitionIso }) }],
  [
    'policy predating the first admission',
    { first: changed({ evaluatedAt: transitionIso }), releaseAt: renewedAt, second: renewed },
  ],
  ['renewal predating the policy transaction', { operationAt: transition, releaseAt: renewedAt }],
  ['private positive winner', { productRefs: [visible, denied, privateProduct] }],
  ['missing policy', { productRefs: [visible, product(14)] }],
  ['conflicting ordinary winners', { ordinaryConflict: true }],
  ['conflicting closed Boundaries', { boundary: 'CONFLICT' }],
  ['mismatched Product proof', { proofFailure: 'FOREIGN' }],
  ['missing persisted denial proof', { proofFailure: 'MISSING' }],
  ['same proof returned for an ALLOW and a DENY', { proofFailure: 'REUSED' }],
  ['malformed persisted Boundary proof', { boundary: 'CLOSED', proofFailure: 'MALFORMED' }],
  ['stale Catalog classification', { category: 'STALE' }],
  ['mismatched Tenant', { first: changed({ tenantId: id(97) }) }],
  ['mismatched Storefront', { second: changed({ storefrontAppId: 'other-store' }) }],
  ['mismatched language', { second: changed({ languageTag: 'en-GB' }) }],
  ['different market', { first: changed({ marketId: id(91) }) }],
  ['different Seller', { first: changed({ sellingLegalEntityId: id(92) }) }],
  ['changed grant evidence', { second: changed({ evidenceRef: `v1:${'b'.repeat(64)}` }) }],
  ['changed binding', { second: changed({ subject: { ...admission.subject, bindingId: id(93) } }) }],
  ['changed actor', { second: changed({ principalId: id(94) }) }],
  [
    'changed profile',
    { second: changed({ retailProfileId: id(95), subject: { ...admission.subject, profileId: id(95) } }) },
  ],
  ['changed application', { second: changed({ storefrontApplicationId: id(96) }) }],
  ['expired proof', { releaseAt: expires }],
  ['expired recheck', { releaseAt: transition, second: changed({ nextApplicabilityBoundary: transitionIso }) }],
  ['malformed legacy Subject DENY', { malformedDeny: true }],
  ['policy write', { invalidated: true }],
  ['scheduled change without a write', { releaseAt: transition, scheduled: transition }],
  ['group rules with no complete membership set', { includeGroup: true }],
] as const)('reports unavailable, not zero hits or Guest, on %s', ([, fixture]) =>
  Effect.gen(function* check() {
    const { read } = runRead(fixture);
    expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(read))).toBe(true);
  }).pipe(withStandInDatabaseClock),
);

it.effect.each([
  ['denied', { outcome: 'DENIED' }, ReadPermissionDenied],
  ['unavailable', { outcome: 'UNAVAILABLE', retryable: true }, ReadHandlerUnavailable],
] as const)('opens no transaction and reads no policy for a caller whose first admission is %s', ([, first, refusal]) =>
  Effect.gen(function* check() {
    const { calls, persisted, read, statements, transactions } = runRead({ first });
    expect(Schema.is(refusal)(yield* Effect.flip(read))).toBe(true);
    expect(calls).toEqual(['signedIn']);
    expect(transactions).toEqual([]);
    expect(statements).toEqual([]);
    expect(persisted).toEqual([]);
  }),
);

/** Which policy read a statement is, in the order the owner tables name it. */
const policyRead = (sql: string) => {
  if (sql.startsWith('insert into')) {
    return 'persist';
  }
  if (sql.includes('!~')) {
    return 'window';
  }
  if (sql.includes('from "assortment"."assortment_closed_boundaries"')) {
    return 'boundaries';
  }
  return sql.includes('from "assortment"."assortment_applicability_bindings"') ? 'ordinary' : sql;
};
const retailPolicyReads = [
  'lock_decision_set_fence',
  'ordinary',
  'boundaries',
  'read_guest_visibility_candidates',
  'window',
  'persist',
  'lock_decision_set_fence',
];

it.effect('locks the fence before the first policy read and reads each population once for a Guest', () =>
  Effect.gen(function* check() {
    const { read, statements } = runRead({ guest: true });
    yield* read;
    expect(statements.map(policyRead)).toEqual(
      retailPolicyReads.filter((step) => step !== 'boundaries' && step !== 'window'),
    );
  }).pipe(withStandInDatabaseClock),
);

it.effect('locks the fence again in the transaction that decides with observed classifications', () =>
  Effect.gen(function* check() {
    const { read, statements } = runRead({ category: 'CURRENT' });
    yield* read;
    expect(statements.map(policyRead)).toEqual([
      'lock_decision_set_fence',
      'ordinary',
      'boundaries',
      'lock_decision_set_fence',
      'read_guest_visibility_candidates',
      'window',
      'boundaries',
      'ordinary',
      'persist',
      'lock_decision_set_fence',
    ]);
  }).pipe(withStandInDatabaseClock),
);

it.effect.each([
  ['Retail', {}],
  ['closed Boundary', { boundary: 'CLOSED' }],
] as const)('persists for each Product of a batch exactly what it persists for that Product alone: %s', ([, fixture]) =>
  Effect.gen(function* check() {
    const productRefs = [product(17), denied, visible, product(15)];
    const batch = runRead({ ...fixture, productRefs });
    yield* batch.read;
    const alone = yield* Effect.forEach(
      productRefs,
      (productRef) => {
        const single = runRead({ ...fixture, productRefs: [productRef] });
        return single.read.pipe(Effect.as(single.persisted));
      },
      { concurrency: 1 },
    );
    expect(batch.persisted).toHaveLength(productRefs.length);
    expect(batch.persisted).toStrictEqual(alone.flat());
  }).pipe(withStandInDatabaseClock),
);

for (const productRefs of [[visible], [product(17), denied, visible, product(15), product(16)]] as const) {
  it.effect(`independently verifies and persists ${productRefs.length} products in request order`, () =>
    Effect.gen(function* check() {
      const { calls, persisted, read, statements } = runRead({ productRefs });
      const { result } = yield* read;
      expect(result.inclusions.map(({ productRef }) => productRef)).toStrictEqual(
        productRefs.filter((ref) => ref !== denied),
      );
      expect(result).toHaveProperty(
        'excludedProductRefs',
        productRefs.filter((ref) => ref === denied),
      );
      expect(calls).toEqual(['signedIn', 'signedIn']);
      expect(persisted).toHaveLength(productRefs.length);
      expect(statements.map(policyRead)).toEqual(retailPolicyReads);
    }).pipe(withStandInDatabaseClock),
  );
}

it.effect('bounds policy reads for a full Retail batch while proving each inclusion and exclusion', () =>
  Effect.gen(function* check() {
    const productRefs = [visible, ...extraProducts, denied];
    const { persisted, read, statements } = runRead({ fullBatch: true, productRefs });
    const { result } = yield* read;
    expect(result.inclusions.map(({ productRef }) => productRef)).toStrictEqual([visible, ...extraProducts]);
    expect(result).toHaveProperty('excludedProductRefs', [denied]);
    expect(persisted).toHaveLength(productRefs.length);
    expect(statements.filter((sql) => sql.startsWith('insert into'))).toHaveLength(1);
    // One read of each population answers the classification question and every Product, regardless of batch size.
    expect(statements.map(policyRead)).toEqual(retailPolicyReads);
  }).pipe(withStandInDatabaseClock),
);
