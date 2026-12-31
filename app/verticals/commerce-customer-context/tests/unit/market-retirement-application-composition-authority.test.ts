import { createHash } from 'node:crypto';

import {
  ActiveApplicationCompositionSnapshotSchema,
  ActiveApplicationCompositionUnavailableError,
  ONTOS_SHELL_CONTRIBUTION_ABI,
  OntosModuleDeploymentContractSchema,
  ReadHandlerUnavailable,
  buildApplicationCompositionCatalog,
  canonicalizeApplicationComposition,
} from '@app/core-runtime';
import type { ApplicationCompositionModule, OperationalScope } from '@app/core-runtime';
import {
  makeApplicationCompositionSnapshotFixture,
  makeModuleContractFixture,
} from '@app/core-runtime/testing/module-contract';
import type {
  MarketAffectedUseAssessmentRequest,
  MarketAffectedUseAssessmentResponse,
} from '@app/customer-market-retirement-contracts';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeApplicationCompositionMarketReferenceOwnerDeploymentStateAuthority } from '../../api/application-composition-market-reference-owner-authority.ts';
import type {
  MarketReferenceOwnerAnswer,
  MarketReferenceOwnerModuleId,
  MarketReferenceOwnerRead,
  MarketReferenceOwnerReads,
} from '../../api/application-composition-market-reference-owner-authority.ts';
import { makeMarketAffectedUseAssessmentServices } from '../../src/api/market-affected-use-assessment.read.ts';
import type { MarketReferenceOwnerDeploymentStateAuthority } from '../../src/api/market-affected-use-assessment.read.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const scope: OperationalScope = {
  authMethod: 'system',
  correlationId: 'retire-market-cz',
  legalEntityId,
  principalId: '44444444-4444-4444-8444-444444444444',
  tenantId,
};
const evaluatedAt = '2026-09-22T10:00:00.000Z';
const digest = 'b'.repeat(64);
const marketRef = {
  moduleId: 'commerce.market-catalog',
  resourceId: 'market-cz',
  resourceType: 'commerce.market-catalog.market',
  tenantId,
} as const;
const request: MarketAffectedUseAssessmentRequest = {
  evaluatedAt,
  marketRef,
  marketRevision: 7,
  tenantId,
};
const localAssessment: MarketAffectedUseAssessmentResponse = {
  assessmentDigest: digest,
  evaluatedAt,
  liveBlockingReferences: { bootstrapDefaults: [], currentProposals: [] },
  marketRef,
  marketRevision: 7,
  observedAt: '2026-09-22T09:59:00.000Z',
  outcome: 'VERIFIED',
  retainedHistoryReferences: [],
  sourceEvidence: [],
  tenantId,
};

const sha256 = (document: string): string => createHash('sha256').update(document, 'utf-8').digest('hex');
const contractJsonSchema = Schema.fromJsonString(OntosModuleDeploymentContractSchema);

const serverOnlyModule = (moduleId: string, appId: string): ApplicationCompositionModule => {
  const deployment = { appId, buildMarker: `${appId}-build-1` };
  const contractDocument = Schema.encodeSync(contractJsonSchema)(
    makeModuleContractFixture({ ...deployment, moduleId }),
  );
  const contractDigest = sha256(contractDocument);
  return {
    allowedContributions: [],
    backend: { baseUrl: `https://${deployment.buildMarker}.example.test/`, transport: 'node-http' },
    contract: {
      sha256: contractDigest,
      url: `https://${appId}.example.test/.well-known/ontos-module-manifest.json`,
    },
    contractDocument,
    dependencies: [],
    deployment,
    federation: { execution: 'server' },
    moduleId,
    publicContract: { id: moduleId, sha256: contractDigest, version: '2' },
    requiredCoreCapabilities: [],
    requiredShellAbi: ONTOS_SHELL_CONTRIBUTION_ABI,
    sharedSingletons: [],
  };
};

const browserModule = (moduleId: string, appId: string, remoteName: string) => ({
  ...serverOnlyModule(moduleId, appId),
  federation: {
    execution: 'browser' as const,
    exposes: ['./Route'],
    manifest: { sha256: 'd'.repeat(64), url: `https://${appId}.example.test/mf-manifest.json` },
    remoteName,
  },
});

const module = (moduleId: 'commerce.cart' | 'commerce.order') =>
  browserModule(moduleId, moduleId.replace('.', '-'), moduleId === 'commerce.cart' ? 'commerceCart' : 'commerceOrder');

/** Every module the stage topology deploys today, browser remotes and server-only modules alike. */
const currentInventory = [
  browserModule('commerce.catalog', 'catalog', 'verticalCatalog'),
  serverOnlyModule('commerce.customer-context', 'commerce-customer-context'),
  browserModule('commerce.market-catalog', 'commerce-market-catalog', 'verticalCommerceMarketCatalog'),
  serverOnlyModule('commerce.pricing', 'pricing'),
  serverOnlyModule('commerce.storefront-registry', 'storefront-registry'),
  browserModule('party.registry', 'party-registry', 'verticalPartyRegistry'),
  serverOnlyModule('payment.term-catalog', 'payment-term-catalog'),
  serverOnlyModule('pricing.price-group-catalog', 'price-group-catalog'),
];

const snapshot = (
  modules: readonly ApplicationCompositionModule[] = [],
  observedAt = '2026-09-22T09:59:00.000Z',
  validUntil = '2026-09-22T10:01:00.000Z',
) =>
  Effect.gen(function* compositionSnapshotFixture() {
    const fixture = yield* makeApplicationCompositionSnapshotFixture();
    const input = { ...fixture.composition, modules, revision: '0'.repeat(64) };
    const composition = { ...input, revision: sha256(canonicalizeApplicationComposition(input)) };
    yield* buildApplicationCompositionCatalog(composition);
    return yield* Schema.decodeEffect(ActiveApplicationCompositionSnapshotSchema)({
      composition,
      observedAt,
      validUntil,
    });
  });

const ownerSourceId = (moduleId: MarketReferenceOwnerModuleId) => `${moduleId}.market-affected-use`;

/** What an installed owner answers for the requested scope; overrides model a wrong or foreign answer. */
const ownerAnswer = (
  moduleId: MarketReferenceOwnerModuleId,
  overrides: { readonly legalEntityId?: string; readonly liveUseCount?: number; readonly tenantId?: string } = {},
): MarketReferenceOwnerAnswer => {
  const sourceId = ownerSourceId(moduleId);
  const ownerDigest = sha256(`${moduleId}-history`);
  const answeredTenant = overrides.tenantId ?? tenantId;
  const answeredLegalEntity = overrides.legalEntityId ?? legalEntityId;
  return {
    evaluatedAt: DateTime.makeUnsafe(evaluatedAt),
    liveUseCount: overrides.liveUseCount ?? 0,
    marketRef: { ...marketRef, tenantId: answeredTenant },
    sourceEvidence: {
      completenessEvidence: {
        observedAt: evaluatedAt,
        ownerRevision: `${sourceId}:${ownerDigest}`,
        scope: {
          kind: 'EXACT_PREDICATE',
          predicateRef: `${sourceId}:${answeredTenant}:${answeredLegalEntity}:${marketRef.resourceId}`,
        },
      },
      currentness: 'CURRENT',
      digest: ownerDigest,
      generation: `${sourceId}:${ownerDigest}`,
      ownerRevision: `${sourceId}:${ownerDigest}`,
      sourceId,
    },
    tenantId: answeredTenant,
  };
};

const answering =
  (answer: MarketReferenceOwnerAnswer, calls?: unknown[]): MarketReferenceOwnerRead =>
  (input, callScope, compositionRevision) => {
    calls?.push([input.marketRef.resourceId, callScope.legalEntityId, compositionRevision]);
    return Effect.succeed(answer);
  };

const failingOwnerRead =
  (moduleId: MarketReferenceOwnerModuleId): MarketReferenceOwnerRead =>
  () =>
    Effect.fail(
      new ReadHandlerUnavailable({
        code: 'read_handler_unavailable',
        reason: `${moduleId} affected use is unavailable`,
      }),
    );

/** An absent owner is never read; reaching one of these fails the test. */
const absentOwnerReads: MarketReferenceOwnerReads = {
  'commerce.cart': () => Effect.die('Cart must not be read while it is absent'),
  'commerce.order': () => Effect.die('Order must not be read while it is absent'),
};

const installedStates = (_tenantId: string, keys: readonly string[]) =>
  Effect.succeed(keys.map((moduleKey) => ({ moduleKey, state: 'active' as const })));
const authorityFor = (
  active: Effect.Success<ReturnType<typeof snapshot>>,
  reads: MarketReferenceOwnerReads = absentOwnerReads,
) =>
  makeApplicationCompositionMarketReferenceOwnerDeploymentStateAuthority(Effect.succeed(active), {
    ownerReads: reads,
    readStates: installedStates,
  });

const servicesFor = (authority: MarketReferenceOwnerDeploymentStateAuthority) =>
  makeMarketAffectedUseAssessmentServices(
    () => Effect.succeed(localAssessment),
    (input) => authority.proveReferenceOwnerStates(input, scope),
  );

it.effect('proves absent Cart and Order as UNIMPLEMENTED against the active composition revision', () =>
  Effect.gen(function* absentOwners() {
    const active = yield* snapshot();
    const { revision } = active.composition;
    const authority = authorityFor(active);
    const result = yield* authority.proveReferenceOwnerStates(request, scope);

    expect(result.liveOwnerUses).toEqual([]);
    expect(result.sourceEvidence.map(({ sourceId }) => sourceId)).toEqual([
      'application-composition:commerce.cart:UNIMPLEMENTED',
      'application-composition:commerce.order:UNIMPLEMENTED',
    ]);
    expect(result.sourceEvidence.map(({ digest: sourceDigest }) => sourceDigest)).toEqual(
      ['commerce.cart', 'commerce.order'].map((moduleId) => sha256(`${revision}\0${moduleId}\0UNIMPLEMENTED`)),
    );
    for (const evidence of result.sourceEvidence) {
      expect(evidence.ownerRevision).toBe(revision);
      expect(evidence.generation).toBe(revision);
      expect(evidence.completenessEvidence.ownerRevision).toBe(revision);
      expect(evidence.completenessEvidence.scope.kind).toBe('SAFELY_BROADER_SCOPE');
      if (evidence.completenessEvidence.scope.kind === 'SAFELY_BROADER_SCOPE') {
        expect(evidence.completenessEvidence.scope.declaredScopeRef).toBe(`application-composition:${revision}`);
      }
    }
    const assessment = yield* servicesFor(authority).assess(request);

    expect(assessment.outcome).toBe('VERIFIED');
    if (assessment.outcome === 'VERIFIED') {
      expect(assessment.sourceEvidence).toEqual(result.sourceEvidence);
    }
  }),
);

it.effect('binds stable absence to the trusted tenant without calling either deployed owner', () =>
  Effect.gen(function* tenantAbsence() {
    const active = yield* snapshot([module('commerce.cart'), module('commerce.order')]);
    const authority = makeApplicationCompositionMarketReferenceOwnerDeploymentStateAuthority(Effect.succeed(active), {
      ownerReads: absentOwnerReads,
      readStates: (trustedTenant, keys) => {
        expect(trustedTenant).toBe(scope.tenantId);
        expect(keys).toHaveLength(1);
        return Effect.succeed([]);
      },
    });
    const proof = yield* authority.proveReferenceOwnerStates(request, scope);
    expect(proof.sourceEvidence.map(({ digest: sourceDigest, sourceId }) => [sourceId, sourceDigest])).toEqual(
      ['commerce.cart', 'commerce.order'].map((key) => [
        `application-composition:${key}:NOT_INSTALLED_FOR_TENANT`,
        sha256(`${active.composition.revision}\0${key}\0NOT_INSTALLED_FOR_TENANT\0${scope.tenantId}`),
      ]),
    );
    expect(yield* authority.proveReferenceOwnerStates(request, scope)).toEqual(proof);
  }),
);

for (const state of ['inactive', 'archived', 'suspended', 'quarantined', 'deprecated', 'read_only'] as const) {
  it.effect(`does not clear a ${state} Cart without owner evidence`, () =>
    Effect.gen(function* retainedCart() {
      const active = yield* snapshot([module('commerce.cart')]);
      const authority = makeApplicationCompositionMarketReferenceOwnerDeploymentStateAuthority(Effect.succeed(active), {
        ownerReads: { ...absentOwnerReads, 'commerce.cart': failingOwnerRead('commerce.cart') },
        readStates: () => Effect.succeed([{ moduleKey: 'commerce.cart', state }]),
      });
      const failure = yield* authority.proveReferenceOwnerStates(request, scope).pipe(Effect.flip);
      expect(failure.reason).toContain(`tenant state ${state}`);
    }),
  );
}

it.effect('proves installed Cart and Order through their own affected-use evidence and allows only history', () =>
  Effect.gen(function* installedOwnersWithHistory() {
    const active = yield* snapshot([module('commerce.cart'), module('commerce.order')]);
    const { revision } = active.composition;
    const calls: unknown[] = [];
    const authority = authorityFor(active, {
      'commerce.cart': answering(ownerAnswer('commerce.cart'), calls),
      'commerce.order': answering(ownerAnswer('commerce.order'), calls),
    });
    const result = yield* authority.proveReferenceOwnerStates(request, scope);

    expect(calls).toEqual([
      [marketRef.resourceId, legalEntityId, revision],
      [marketRef.resourceId, legalEntityId, revision],
    ]);
    expect(result.liveOwnerUses).toEqual([]);
    expect(result.sourceEvidence.map(({ sourceId }) => sourceId)).toEqual([
      'application-composition:commerce.cart:INSTALLED',
      'commerce.cart.market-affected-use',
      'application-composition:commerce.order:INSTALLED',
      'commerce.order.market-affected-use',
    ]);
    const presence = result.sourceEvidence.filter(({ sourceId }) => sourceId.endsWith(':INSTALLED'));
    expect(presence.map(({ digest: sourceDigest }) => sourceDigest)).toEqual(
      ['commerce.cart', 'commerce.order'].map((moduleId) => sha256(`${revision}\0${moduleId}\0INSTALLED`)),
    );
    expect(presence.map(({ completenessEvidence }) => completenessEvidence.scope.predicateRef)).toEqual([
      'application-composition:module:commerce.cart:present',
      'application-composition:module:commerce.order:present',
    ]);

    const assessment = yield* servicesFor(authority).assess(request);
    expect(assessment.outcome).toBe('VERIFIED');
    if (assessment.outcome === 'VERIFIED') {
      expect(assessment.sourceEvidence.map(({ sourceId }) => sourceId)).toEqual([
        'application-composition:commerce.cart:INSTALLED',
        'application-composition:commerce.order:INSTALLED',
        'commerce.cart.market-affected-use',
        'commerce.order.market-affected-use',
      ]);
    }
  }),
);

it.effect('blocks retirement when an installed owner reports a live use of the Market', () =>
  Effect.gen(function* installedOwnerLiveUse() {
    const active = yield* snapshot([module('commerce.cart'), module('commerce.order')]);
    const authority = authorityFor(active, {
      'commerce.cart': answering(ownerAnswer('commerce.cart')),
      'commerce.order': answering(ownerAnswer('commerce.order', { liveUseCount: 2 })),
    });
    const result = yield* authority.proveReferenceOwnerStates(request, scope);
    expect(result.liveOwnerUses).toEqual([{ count: 2, moduleId: 'commerce.order' }]);

    const assessment = yield* servicesFor(authority).assess(request);
    expect(assessment.outcome).toBe('REJECTED');
    if (assessment.outcome === 'REJECTED') {
      expect(assessment.code).toBe('market-owner-live-use');
    }
  }),
);

it.effect('fails closed when an installed Market-reference owner cannot answer', () =>
  Effect.gen(function* installedOwnerUnavailable() {
    const active = yield* snapshot([module('commerce.cart')]);
    const authority = authorityFor(active, { ...absentOwnerReads, 'commerce.cart': failingOwnerRead('commerce.cart') });
    const failure = yield* authority.proveReferenceOwnerStates(request, scope).pipe(Effect.flip);

    expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
  }),
);

const foreignAnswers = [
  {
    answer: ownerAnswer('commerce.order', { legalEntityId: '33333333-3333-4333-8333-333333333333' }),
    label: 'another Legal Entity',
  },
  {
    answer: ownerAnswer('commerce.order', { tenantId: '55555555-5555-4555-8555-555555555555' }),
    label: 'another Tenant',
  },
  {
    answer: { ...ownerAnswer('commerce.order'), marketRef: { ...marketRef, resourceId: 'market-sk' } },
    label: 'another Market',
  },
  {
    answer: {
      ...ownerAnswer('commerce.order'),
      sourceEvidence: {
        ...ownerAnswer('commerce.order').sourceEvidence,
        sourceId: 'commerce.cart.market-affected-use',
      },
    },
    label: "another owner's source",
  },
] as const;

for (const testCase of foreignAnswers) {
  it.effect(`refuses installed-owner evidence that describes ${testCase.label}`, () =>
    Effect.gen(function* foreignOwnerEvidence() {
      const active = yield* snapshot([module('commerce.order')]);
      const authority = authorityFor(active, { ...absentOwnerReads, 'commerce.order': answering(testCase.answer) });
      const failure = yield* authority.proveReferenceOwnerStates(request, scope).pipe(Effect.flip);

      expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
    }),
  );
}

it.effect('never proves owner state without the trusted Legal Entity', () =>
  Effect.gen(function* missingLegalEntity() {
    const authority = authorityFor(yield* snapshot());
    const { legalEntityId: _omitted, ...tenantOnly } = scope;
    const failure = yield* authority.proveReferenceOwnerStates(request, tenantOnly).pipe(Effect.flip);

    expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
  }),
);

it.effect('fails closed when active Application Composition authority is unavailable', () =>
  Effect.gen(function* unavailableAuthority() {
    const authority = makeApplicationCompositionMarketReferenceOwnerDeploymentStateAuthority(
      Effect.fail(
        new ActiveApplicationCompositionUnavailableError({ reason: 'Active revision source is unavailable' }),
      ),
      { ownerReads: absentOwnerReads, readStates: installedStates },
    );
    const failure = yield* authority.proveReferenceOwnerStates(request, scope).pipe(Effect.flip);

    expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
  }),
);

for (const testCase of [
  {
    label: 'future-observed',
    observedAt: '2026-09-22T10:00:01.000Z',
    validUntil: '2026-09-22T10:01:00.000Z',
  },
  {
    label: 'expired',
    observedAt: '2026-09-22T09:58:00.000Z',
    validUntil: '2026-09-22T10:00:00.000Z',
  },
] as const) {
  it.effect(`maps ${testCase.label} composition evidence to STALE instead of safe retirement`, () =>
    Effect.gen(function* staleCompositionEvidence() {
      const active = yield* snapshot([], testCase.observedAt, testCase.validUntil);
      const result = yield* servicesFor(authorityFor(active)).assess(request);

      expect(result.outcome).toBe('STALE');
      if (result.outcome === 'STALE') {
        expect(result.staleSourceIds).toEqual([
          'application-composition:commerce.cart:UNIMPLEMENTED',
          'application-composition:commerce.order:UNIMPLEMENTED',
        ]);
      }
    }),
  );
}

it.effect('proves Cart and Order absent over the complete installed inventory', () =>
  Effect.gen(function* absentOverCompleteInventory() {
    const active = yield* snapshot(currentInventory);
    const result = yield* authorityFor(active).proveReferenceOwnerStates(request, scope);

    expect(result.sourceEvidence.map(({ sourceId }) => sourceId)).toEqual([
      'application-composition:commerce.cart:UNIMPLEMENTED',
      'application-composition:commerce.order:UNIMPLEMENTED',
    ]);
  }),
);

it.effect('reads a server-only Market-reference owner that joins the inventory', () =>
  Effect.gen(function* installedServerOnlyOwner() {
    const active = yield* snapshot([...currentInventory, serverOnlyModule('commerce.order', 'commerce-order')]);
    const authority = authorityFor(active, {
      ...absentOwnerReads,
      'commerce.order': failingOwnerRead('commerce.order'),
    });
    const failure = yield* authority.proveReferenceOwnerStates(request, scope).pipe(Effect.flip);

    expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
  }),
);
