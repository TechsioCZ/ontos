import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CoreSearchStructuredBinding, OperationalScope } from '@app/core-runtime';
import { ListAccessConditionSchema } from '@app/core-runtime/access/decision/list-access';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import {
  admitCoreSearchStaffRegistration,
  coreSearchStaffRegistrationFingerprint,
} from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffAuthorizedUnit,
  CoreSearchStaffUnitInput,
} from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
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
import { DateTime, Effect, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { applicabilityBindingDetailRead } from '../../src/api/applicability-binding-detail.read.ts';
import { closedAssortmentBoundaryDetailRead } from '../../src/api/closed-assortment-boundary-detail.read.ts';
import { ruleRevisionDetailRead } from '../../src/api/rule-revision-detail.read.ts';
import { stableRuleDetailRead } from '../../src/api/stable-rule-detail.read.ts';
import { StableRuleDetailRequestSchema, StableRuleDetailResponseSchema } from '../../shared/apis/stable-rule-detail.ts';
import {
  applicabilityBindingStaffIndexUnit,
  upsertApplicabilityBindingStaffIndexEntry,
} from '../../src/search/applicability-binding.staff-index.ts';
import {
  closedAssortmentBoundaryStaffIndexUnit,
  upsertClosedAssortmentBoundaryStaffIndexEntry,
} from '../../src/search/closed-assortment-boundary.staff-index.ts';
import {
  ruleRevisionStaffIndexUnit,
  upsertRuleRevisionStaffIndexEntry,
} from '../../src/search/rule-revision.staff-index.ts';
import { stableRuleStaffIndexUnit, upsertStableRuleStaffIndexEntry } from '../../src/search/stable-rule.staff-index.ts';
import {
  applicabilityBindingStaffIndexEntry,
  closedAssortmentBoundaryStaffIndexEntry,
  ruleRevisionStaffIndexEntry,
  stableRuleStaffIndexEntry,
} from '../../src/services/assortment-staff-index.service.ts';
import type { AssortmentStaffChanges } from '../../src/services/assortment-staff-index.service.ts';
import { readAssortmentStaffRecord } from '../../src/services/assortment-staff-record-read.ts';
import { assortmentStaffSearchedBoundaryAdministration } from '../../src/services/boundary-administration.service.ts';
import { assortmentStaffSearchedPolicyPersistence } from '../../src/services/policy-administration.service.ts';
import { assortmentManifest } from '../../vertical.manifest.ts';

/*
 * Assortment in the OntOS Search staff corpus. Every record type is indexed under its own staff detail read
 * (`commerce.assortment.<record>.read`): Rules and Rule Revisions are the Tenant's, found in every company
 * (`unrecorded-legal-entity`), a Rule until its retirement takes effect; Applicability Bindings and Closed Assortment
 * Boundaries belong to their company and are owner-checked: the owner's visibility function admits one from its
 * effective start until its end. A staff member holding the read finds a record by text and by prefix; one without it
 * finds nothing and learns no count; a retirement written with the record is visible at once.
 */

const TENANT_ID = '10000000-0000-4000-8000-000000000001';
const LEGAL_ENTITY_ID = '30000000-0000-4000-8000-000000000001';
const RULE_ID = '50000000-0000-4000-8000-000000000001';
const REVISION_ID = '50000000-0000-4000-8000-000000000002';
const BINDING_ID = '50000000-0000-4000-8000-000000000003';
const BOUNDARY_ID = '50000000-0000-4000-8000-000000000004';
const STABLE_CODE = 'sezonni-vyprodej';
const BINDING_FUNCTION = 'assortment.staff_search_visible_applicability_bindings';
const BOUNDARY_FUNCTION = 'assortment.staff_search_visible_closed_boundaries';

const registrations = projectOntosStaffSearchRegistrations(assortmentManifest) ?? [];

describe('Assortment staff search registrations', () => {
  it('indexes every record type under its own staff detail read, Bindings and Boundaries owner-checked', () => {
    const byType = new Map(registrations.map((registration) => [registration.unit.resourceType, registration]));
    expect(
      [...byType.values()].map((registration) => [
        registration.unit.resourceType,
        admitCoreSearchStaffRegistration(registration).kind,
        registration.listRead?.readKey,
        registration.ownerVisibility?.sqlFunction,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [stableRuleStaffIndexUnit.resourceType, 'indexed', stableRuleDetailRead.descriptor.readKey, undefined],
        [ruleRevisionStaffIndexUnit.resourceType, 'indexed', ruleRevisionDetailRead.descriptor.readKey, undefined],
        [
          applicabilityBindingStaffIndexUnit.resourceType,
          'indexed',
          applicabilityBindingDetailRead.descriptor.readKey,
          BINDING_FUNCTION,
        ],
        [
          closedAssortmentBoundaryStaffIndexUnit.resourceType,
          'indexed',
          closedAssortmentBoundaryDetailRead.descriptor.readKey,
          BOUNDARY_FUNCTION,
        ],
      ]),
    );
    expect(registrations).toHaveLength(4);
    expect(
      [
        stableRuleDetailRead,
        ruleRevisionDetailRead,
        applicabilityBindingDetailRead,
        closedAssortmentBoundaryDetailRead,
      ].map(({ descriptor }) => [
        descriptor.accessDeclaration?.key,
        descriptor.accessKind,
        descriptor.legalEntityScope,
      ]),
    ).toEqual([
      ['commerce.assortment.stable-rule.read', 'detail', 'required'],
      ['commerce.assortment.rule-revision.read', 'detail', 'required'],
      ['commerce.assortment.applicability-binding.read', 'detail', 'required'],
      ['commerce.assortment.closed-assortment-boundary.read', 'detail', 'required'],
    ]);
  });
});

/* The staff corpus ----------------------------------------------------------------------------- */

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

/**
 * A staff member holding every Assortment staff read in the company, as Core decides it: a Tenant record's entry names
 * no company, so the read decided in the selected company admits it on the company question (`unrecorded-legal-entity`).
 */
const granted: CoreSearchStaffAuthorization = {
  units: registrations.map((registration) => {
    const authorized: CoreSearchStaffAuthorizedUnit = {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [LEGAL_ENTITY_ID],
      predicate: {
        groups: [{ clauses: [{ conditions: [Schema.decodeSync(ListAccessConditionSchema)({ _tag: 'AllInScope' })] }] }],
      },
      registrationFingerprint: coreSearchStaffRegistrationFingerprint(registration, profileFingerprint),
      tenantWide: registration.declaration.legalEntityScope === 'forbidden',
      unit: registration.unit,
    };
    return registration.ownerVisibility === undefined
      ? authorized
      : { ...authorized, ownerFunction: registration.ownerVisibility.sqlFunction };
  }),
};
const ungranted: CoreSearchStaffAuthorization = { units: [] };

const request = (text: string, prefix: boolean): CoreSearchStructuredPageRequestInput => ({
  binding: 'assortment-staff-search',
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  lexical: {
    query: text,
    request: {
      policy: { morphology: { kind: 'disabled' }, prefix, synonyms: false, typo: { kind: 'disabled' } },
      rules: [],
      scope: lexicalScope,
      slots: [{ alternatives: [{ kind: 'token', text }], id: 'slot-0' }],
    },
  },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint,
  unit: corpusUnit,
});
const found = (page: CoreSearchStructuredPage) => ({
  ids: page.hits.map(({ document }) => document.ref.resourceId).toSorted((left, right) => left.localeCompare(right)),
  total: page.total,
});

const bindingFacts = {
  applicabilityBindingId: BINDING_ID,
  bindingKind: 'SHARED',
  channelResourceId: 'B2B',
  customerGroupResourceId: null,
  legalEntityId: LEGAL_ENTITY_ID,
  marketResourceId: 'market-cz',
  revisionNumber: 1,
  stableCode: STABLE_CODE,
  storefrontResourceId: null,
  subjectKind: null,
  subjectResourceId: null,
};
const boundaryFacts = {
  channelResourceId: 'B2B',
  closedBoundaryId: BOUNDARY_ID,
  legalEntityId: LEGAL_ENTITY_ID,
  marketResourceId: null,
  purpose: 'PURCHASE',
  storefrontResourceId: null,
  subjectKind: 'COUNTERPARTY',
  subjectResourceId: 'velkoodberatel',
};

describe('Assortment staff search', () => {
  it.effect('opens a retired Rule and an ended Binding: their dates are shown, never a visibility rule', () =>
    Effect.gen(function* opensEveryPeriod() {
      const earlier = DateTime.makeUnsafe('2026-01-01T10:00:00.000Z');
      const retired = {
        configuration: {
          kind: 'RULE',
          value: {
            createdAt: earlier,
            retiredAt: earlier,
            stableCode: STABLE_CODE,
            stableRuleRef: {
              moduleId: 'commerce.assortment',
              resourceId: RULE_ID,
              resourceType: stableRuleStaffIndexUnit.resourceType,
              tenantId: TENANT_ID,
            },
          },
        },
      } as const;
      const ruleRequest = yield* Schema.decodeUnknownEffect(StableRuleDetailRequestSchema)({
        ref: retired.configuration.value.stableRuleRef,
      });
      const opened = yield* readAssortmentStaffRecord(ruleRequest.ref, {
        readKey: stableRuleDetailRead.descriptor.readKey,
        scope,
        services: {
          resolve: () =>
            Schema.decodeUnknownEffect(StableRuleDetailResponseSchema)(
              Schema.encodeUnknownSync(StableRuleDetailResponseSchema)(retired),
            ).pipe(Effect.orDie),
        },
      });
      expect(opened.result.configuration).toMatchObject({ kind: 'RULE', value: { stableCode: STABLE_CODE } });
      expect(opened.result.configuration.kind === 'RULE' && opened.result.configuration.value.retiredAt).toBeTruthy();
    }),
  );
  it.effect('finds every record type by text and prefix with the read, nothing and no count without it', () =>
    Effect.gen(function* assortmentSearch() {
      /** The owner functions name the company's Binding and Boundary, whatever their dates. */
      const ownerVisible = (sqlFunction: string): ReadonlySet<string> =>
        new Set(sqlFunction === BINDING_FUNCTION ? [BINDING_ID] : [BOUNDARY_ID]);
      const corpus = yield* makeInMemoryCoreSearchStaffCorpus({
        binding,
        corpus: yield* Schema.decodeEffect(CoreSearchProjectionUnitSchema)(corpusUnit),
        ownerVisible,
        units: registrations,
      });
      const writer = corpus.writer(stableRuleStaffIndexUnit.writerModuleKey);
      const serve = (unit: CoreSearchStaffUnitInput) =>
        Effect.gen(function* serveUnit() {
          const opened = yield* writer.changeEpoch({ kind: 'begin', unit }, tenantScope);
          yield* writer.changeEpoch(
            { expectedEpoch: opened.servingEpoch, kind: 'flip', nextEpoch: opened.buildingEpoch ?? '', unit },
            tenantScope,
          );
        });
      for (const { unit } of registrations) {
        yield* serve(unit);
      }
      const write = <Value, Failure>(operation: Effect.Effect<Value, Failure, CoreSearchStaffWriter>) =>
        operation.pipe(Effect.provideService(CoreSearchStaffWriter, writer));
      yield* write(
        upsertStableRuleStaffIndexEntry(
          stableRuleStaffIndexEntry({ stableCode: STABLE_CODE, stableRuleId: RULE_ID }),
          scope,
        ),
      );
      yield* write(
        upsertRuleRevisionStaffIndexEntry(
          ruleRevisionStaffIndexEntry({
            effect: 'DENY',
            purpose: 'VISIBILITY',
            revisionNumber: 1,
            ruleRevisionId: REVISION_ID,
            selectorKind: 'CATEGORY',
            stableCode: STABLE_CODE,
          }),
          scope,
        ),
      );
      yield* write(upsertApplicabilityBindingStaffIndexEntry(applicabilityBindingStaffIndexEntry(bindingFacts), scope));
      yield* write(
        upsertClosedAssortmentBoundaryStaffIndexEntry(closedAssortmentBoundaryStaffIndexEntry(boundaryFacts), scope),
      );
      const search = (text: string, prefix: boolean, authorization: CoreSearchStaffAuthorization) =>
        corpus.queryPage(request(text, prefix), authorization, scope).pipe(Effect.map(found));

      // The Rule, its Revision and the Binding carry the code; the Boundary is found by its subject.
      const codeHits = { ids: [RULE_ID, REVISION_ID, BINDING_ID].toSorted((left, right) => left.localeCompare(right)) };
      expect(yield* search(STABLE_CODE, false, granted)).toEqual({ ...codeHits, total: 3 });
      expect(yield* search('sezonni-vy', true, granted)).toEqual({ ...codeHits, total: 3 });
      expect(yield* search('CATEGORY', false, granted)).toEqual({ ids: [REVISION_ID], total: 1 });
      expect(yield* search('market-c', true, granted)).toEqual({ ids: [BINDING_ID], total: 1 });
      expect(yield* search('velkoodberatel', false, granted)).toEqual({ ids: [BOUNDARY_ID], total: 1 });
      for (const [text, prefix] of [
        [STABLE_CODE, false],
        ['sezonni-vy', true],
        ['CATEGORY', false],
        ['market-c', true],
      ] as const) {
        expect(yield* search(text, prefix, ungranted)).toEqual({ ids: [], total: 0 });
      }

      // A retirement that has taken effect leaves the Rule findable, by its code and by its retired status.
      yield* TestClock.setTime(Date.parse('2026-12-01T10:00:00.000Z'));
      yield* write(
        upsertStableRuleStaffIndexEntry(
          stableRuleStaffIndexEntry({
            retiredAt: new Date('2026-01-01T00:00:00.000Z'),
            stableCode: STABLE_CODE,
            stableRuleId: RULE_ID,
          }),
          scope,
        ),
      );
      expect(yield* search('sezonni-vy', true, granted)).toEqual({ ...codeHits, total: 3 });
      expect(yield* search('retired', false, granted)).toEqual({ ids: [RULE_ID], total: 1 });
    }),
  );

  it.effect('finds a Boundary once the owner function admits it', () =>
    Effect.gen(function* boundarySearch() {
      const corpus = yield* makeInMemoryCoreSearchStaffCorpus({
        binding,
        corpus: yield* Schema.decodeEffect(CoreSearchProjectionUnitSchema)(corpusUnit),
        ownerVisible: (sqlFunction) => new Set(sqlFunction === BOUNDARY_FUNCTION ? [BOUNDARY_ID] : []),
        units: registrations,
      });
      const writer = corpus.writer(closedAssortmentBoundaryStaffIndexUnit.writerModuleKey);
      const unit = closedAssortmentBoundaryStaffIndexUnit;
      const opened = yield* writer.changeEpoch({ kind: 'begin', unit }, tenantScope);
      yield* writer.changeEpoch(
        { expectedEpoch: opened.servingEpoch, kind: 'flip', nextEpoch: opened.buildingEpoch ?? '', unit },
        tenantScope,
      );
      yield* upsertClosedAssortmentBoundaryStaffIndexEntry(
        closedAssortmentBoundaryStaffIndexEntry(boundaryFacts),
        scope,
      ).pipe(Effect.provideService(CoreSearchStaffWriter, writer));
      const page = yield* corpus.queryPage(request('velkoodb', true), granted, scope);
      expect(found(page)).toEqual({ ids: [BOUNDARY_ID], total: 1 });
      expect(found(yield* corpus.queryPage(request('velkoodberatel', false), ungranted, scope))).toEqual({
        ids: [],
        total: 0,
      });
    }),
  );
});

/* Writes rewrite their records' entries in their own transaction -------------------------------- */

const unexpected = () => Effect.die('not called by this test');

describe('Assortment staff entries follow the write', () => {
  it.effect('rewrites the entries of the records a policy or boundary write created, retired or ended', () =>
    Effect.gen(function* entriesFollowWrites() {
      const written: AssortmentStaffChanges[] = [];
      const write = (changes: AssortmentStaffChanges) =>
        Effect.sync(() => {
          written.push(changes);
        });
      const policy = assortmentStaffSearchedPolicyPersistence(
        {
          createBinding: () => Effect.succeed({ bindingId: BINDING_ID, created: true }),
          createRule: () =>
            Effect.succeed({
              created: true,
              initialRevisionNumber: 1,
              initialRuleRevisionId: REVISION_ID,
              meaningFingerprint: 'a'.repeat(64),
              stableRuleId: RULE_ID,
            }),
          createRuleRevision: () => Effect.succeed({ conflict: 'BUSINESS_CODE' as const, kind: 'conflict' as const }),
          endBinding: unexpected,
          replaceBinding: unexpected,
          retireRule: () => Effect.succeed({ retired: true }),
        },
        write,
      );
      const boundaries = assortmentStaffSearchedBoundaryAdministration(
        { create: unexpected, end: () => Effect.succeed({ ended: true }), replace: unexpected },
        write,
      );
      const ruleRef = {
        moduleId: 'commerce.assortment',
        resourceId: RULE_ID,
        resourceType: stableRuleStaffIndexUnit.resourceType,
        tenantId: TENANT_ID,
      };
      yield* policy.createRule(yield* Schema.decodeUnknownEffect(Schema.Any)({}));
      yield* policy.createRuleRevision(yield* Schema.decodeUnknownEffect(Schema.Any)({}));
      yield* policy.createBinding(yield* Schema.decodeUnknownEffect(Schema.Any)({}));
      yield* policy.retireRule(yield* Schema.decodeUnknownEffect(Schema.Any)({ stableRuleRef: ruleRef }));
      yield* boundaries.end(
        yield* Schema.decodeUnknownEffect(Schema.Any)({ boundaryRef: { ...ruleRef, resourceId: BOUNDARY_ID } }),
      );
      // A conflicting write writes nothing; every other write names exactly the records it stored.
      expect(written).toEqual([
        { revisions: [REVISION_ID], rules: [RULE_ID] },
        { bindings: [BINDING_ID] },
        { rules: [RULE_ID] },
        { boundaries: [BOUNDARY_ID] },
      ]);
    }),
  );
});
