import { VerifyCounterpartyDiscoveryCoverageRequestSchema } from '@app/assortment-contracts/verify-counterparty-discovery-coverage';
import { counterpartyClassificationFenceOperation } from '@app/catalog-selection-contracts/counterparty-classification-fence';
import {
  CatalogSearchBasisSchema,
  catalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { signedInStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { CallUnavailableSchema, callOkSchema } from '@app/core-runtime/sdk';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { getReadCalls, getReadRun } from '../../../../packages/core-runtime/src/reads/definition.ts';
import { verifyCounterpartyDiscoveryCoverageRead } from '../../src/api/verify-counterparty-discovery-coverage.read.ts';
import { verifyGuestDiscoveryCoverageRead } from '../../src/api/verify-guest-discovery-coverage.read.ts';

const tenantId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a11';
const legalEntityId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a12';
const storefrontAppId = 'wholesale';
const storefrontApplicationId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a15';
const counterpartyId = '018f8b4e-35a2-7b51-8d56-91a4f37d6e99';
const basisKey = `v1:${'a'.repeat(64)}`;
const start = '2026-09-22T10:00:00.000Z';
const end = '2026-09-22T11:00:00.000Z';
const tuple = { languageTag: 'cs-CZ', marketId: 'market-cz' } as const;
const catalogBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation: '018f8b4e-35a2-7b51-8d56-91a4f37d6c01',
  inventoryEpoch: '3',
  locale: tuple.languageTag,
  schemaVersion: '1',
  sourceEpoch: '7',
  tenantId,
});
const productId = '018f8b4e-35a2-7b51-8d56-91a4f37d6c02';
const request = Schema.decodeUnknownSync(VerifyCounterpartyDiscoveryCoverageRequestSchema)({
  ...tuple,
  channel: 'B2B',
  counterpartyId,
  discoveryProof: `ccc:discovery:v1:${'p'.repeat(16)}.${'q'.repeat(24)}`,
  productRefs: [
    { moduleId: 'commerce.catalog', resourceId: productId, resourceType: 'commerce.catalog.product', tenantId },
  ],
  seal: {
    catalogBasis: catalogSearchBasisStamp(catalogBasis),
    classificationBasis: 'assignments:1;hierarchy:5',
    digest: `v1-${'a'.repeat(64)}`,
    policyEpoch: 'policy-1',
    setId: '018f8b4e-35a2-7b51-8d56-91a4f37d6d01',
    sliceBasisKey: basisKey,
    validFrom: start,
    validUntil: end,
  },
});

/** Customer Context's admission of a buyer acting for the requested company, with its live B2B basis. */
const admitted = {
  context: {
    ...tuple,
    channel: 'B2B',
    evaluatedAt: start,
    evidenceRef: `v1:${'c'.repeat(64)}`,
    materialBasis: {
      basisKey,
      interval: {},
      revisions: {
        marketAssociationId: 'association-1',
        marketAssociationRevision: 1,
        marketDefinitionRevisionId: 'market-revision-1',
        registryOwnerRevision: 'registry-revision-1',
      },
      storefrontApplicationId,
      tuple: { ...tuple, channel: 'B2B', sellingLegalEntityId: legalEntityId, storefrontAppId, tenantId },
    },
    nextApplicabilityBoundary: end,
    principalId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a20',
    sellingLegalEntityId: legalEntityId,
    storefrontAppId,
    storefrontApplicationId,
    subject: { counterpartyId, kind: 'COUNTERPARTY', profileId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a21' },
    tenantId,
  },
  outcome: 'ADMITTED',
} as const;

const buyer: OperationalScope = {
  authBindingId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a14',
  authContextRef: 'storefront-key',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: 'test-company-verification',
  legalEntityId,
  principalId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a13',
  tenantId,
  trustedStorefrontId: storefrontAppId,
};
const relay = (subject: OperationalScope, appId = 'commerce-search') =>
  trustVerifiedGatewayPrincipalContext(subject, 'c'.repeat(64), undefined, {
    appId,
    buildMarker: 'test-build',
    principalId: buyer.principalId,
  });

/** The owner wire of one scripted answer: an admission, a Catalog fence, or a refusal. */
type OwnerWire =
  | typeof admitted
  | { readonly outcome: 'DENIED' }
  | { readonly operation: 'OBSERVE_FENCE'; readonly status: 'UNAVAILABLE' };

const decodeCall = <Output>(response: Schema.Decoder<Output>, value: OwnerWire | undefined) =>
  Schema.decodeUnknownEffect(callOkSchema(response))({ _tag: 'Ok', value }).pipe(
    Effect.catch(() =>
      Effect.succeed(CallUnavailableSchema.make({ reason: 'Invalid owner wire response', retryable: false })),
    ),
  );

const runRegistered = (
  subject: OperationalScope,
  owners: { readonly admission?: OwnerWire; readonly asked: [string, unknown][]; readonly fence?: OwnerWire },
) => {
  const run = getReadRun(verifyCounterpartyDiscoveryCoverageRead);
  return run === undefined
    ? Effect.die('The company verifier must register a run step')
    : run(request, {
        access: {},
        call: (name, ...args) => {
          owners.asked.push([name, args[0]]);
          if (name === 'admission') {
            return decodeCall(signedInStorefrontDiscoveryContextOperation.response, owners.admission ?? admitted);
          }
          return name === 'classification'
            ? decodeCall(counterpartyClassificationFenceOperation.response, owners.fence)
            : Effect.die('Unexpected owner call');
        },
        execution: {
          compositionRevision: 'c'.repeat(64),
          identity: { _tag: 'Request', via: 'person' },
          operationKey: verifyCounterpartyDiscoveryCoverageRead.descriptor.readKey,
          owningModuleKey: verifyCounterpartyDiscoveryCoverageRead.descriptor.owningModuleKey,
        },
        readKey: verifyCounterpartyDiscoveryCoverageRead.descriptor.readKey,
        scope: subject,
        transaction: () => Effect.die('The verifier must not read its store here'),
      });
};

it('is a read of its own for a relayed buyer of a company, calling only the company owners', () => {
  const { descriptor } = verifyCounterpartyDiscoveryCoverageRead;
  expect(descriptor.accessActor).toMatchObject({
    callers: ['commerce-search'],
    subject: 'identity',
    subjectWorkloads: ['commerce.storefront-client'],
  });
  expect(descriptor.accessDeclaration?.key).toBe('commerce.assortment.verify-counterparty-discovery-coverage.read');
  expect(descriptor.accessDeclaration?.key).not.toBe(
    verifyGuestDiscoveryCoverageRead.descriptor.accessDeclaration?.key,
  );
  const calls = getReadCalls(verifyCounterpartyDiscoveryCoverageRead);
  expect(calls['admission']?.operation.provider).toStrictEqual(signedInStorefrontDiscoveryContextOperation.provider);
  expect(calls['classification']?.operation.provider).toStrictEqual(counterpartyClassificationFenceOperation.provider);
});

it.effect('refuses any caller but Search relaying a signed storefront subject, before any owner is asked', () =>
  Effect.gen(function* refused() {
    const { trustedStorefrontId: _omitted, ...unsigned } = buyer;
    for (const subject of [buyer, relay(buyer, 'assortment'), relay(unsigned)]) {
      const asked: [string, unknown][] = [];
      const failure = yield* Effect.flip(runRegistered(subject, { asked }));
      expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
      expect(asked).toEqual([]);
    }
  }),
);

it.effect('re-admits the buyer on B2B and fences Catalog on the seal basis; a denied buyer is UNVERIFIABLE', () =>
  Effect.gen(function* admitsAndFences() {
    const denied: [string, unknown][] = [];
    const answer = yield* runRegistered(relay(buyer), { admission: { outcome: 'DENIED' }, asked: denied });
    expect(answer.result).toEqual({ status: 'UNVERIFIABLE' });
    expect(denied.map(([name]) => name)).toEqual(['admission']);
    expect(denied[0]?.[1]).toEqual({
      ...tuple,
      channel: 'B2B',
      discoveryProof: `ccc:discovery:v1:${'p'.repeat(16)}.${'q'.repeat(24)}`,
      storefrontAppId,
      tenantId,
    });
    // Admitted for this company: Catalog is asked for the B2B fence of the seal's exact basis; an unsure Catalog
    // fails the read, never an empty or current answer.
    const asked: [string, unknown][] = [];
    const failure = yield* Effect.flip(
      runRegistered(relay(buyer), { asked, fence: { operation: 'OBSERVE_FENCE', status: 'UNAVAILABLE' } }),
    );
    expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
    expect(asked.map(([name]) => name)).toEqual(['admission', 'classification']);
    expect(asked[1]?.[1]).toMatchObject({ channel: 'B2B', productIds: [productId], storefrontAppId });
  }),
);
