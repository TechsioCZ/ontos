import {
  CatalogSourceProductPageForbiddenProblemSchema,
  CatalogSourceProductPageResponseSchema,
} from '@app/catalog/api/catalog-source-product-page';
import {
  CustomerProfileSourceItemSchema,
  CustomerProfileSourceResponseSchema,
} from '@app/commerce-customer-context/api/customer-profile-source';
import type { CustomerProfileSourceResponse } from '@app/commerce-customer-context/api/customer-profile-source';
import { CustomerProfileIcoResponseSchema } from '@app/commerce-customer-context/api/customer-profile-ico';
import {
  OrganizationCustomerProfileIcoResponseSchema,
  OrganizationCustomerProfileIcoForbiddenProblemSchema,
  OrganizationCustomerProfileIcoUnavailableProblemSchema,
} from '@app/commerce-customer-context/api/organization-customer-profile-ico';
import {
  SourceProfileExportRequestSchema,
  SourceProfileExportResponseSchema,
} from '@app/party-registry/apis/source-profile-export';
import type { SourceProfileExportResponse } from '@app/party-registry/apis/source-profile-export';
import {
  OrganizationBusinessNameExportResponseSchema,
  OrganizationBusinessNameExportForbiddenProblemSchema,
  OrganizationBusinessNameExportUnavailableProblemSchema,
} from '@app/party-registry/apis/organization-business-name-export';
import type { OrganizationBusinessNameExportResponse } from '@app/party-registry/apis/organization-business-name-export';
import { PriceGroupDefinitionResponseSchema } from '@app/price-group-catalog-contracts/price-group-definition';
import { PriceGroupSourceAssociationsResponseSchema } from '@app/price-group-catalog/apis/price-group-source-associations';
import { GatewayForbiddenProblemSchema } from '@app/shared-contracts';
import { ConfigProvider, Effect, Match, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { assert, describe, expect, it } from 'effect-rstest';

import { SymmyCustomerIcoProjectionSchema } from '../../api/symmy/read-projection-contracts.ts';
import { SymmyInternalReadQuerySchema, SymmyUnavailableProblemSchema } from '../../api/symmy/contract.ts';
import type { SymmyCustomerFieldName } from '../../api/symmy/contract.ts';
import {
  acquireSymmyReadAssertion,
  projectSymmySourceCustomers,
  projectSymmySourcePriceLists,
  projectSymmySourceProducts,
} from '../../api/symmy/source-read-projections.ts';
import type { SymmySourceReadScope } from '../../api/symmy/source-read-projections.ts';
import type { SymmyIngressAdmission } from '../../api/symmy/transport.ts';
import { decodeSymmySourceSelector, verifySymmySourceSelector } from '@app/symmy-integration/symmy-source-selector';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const productId = '33333333-3333-4333-8333-333333333333';
const variantId = '44444444-4444-4444-8444-444444444444';
const partyId = '55555555-5555-4555-8555-555555555555';
const profileId = '66666666-6666-4666-8666-666666666666';
const routeId = '77777777-7777-4777-8777-777777777777';
const groupId = '88888888-8888-4888-8888-888888888888';
const invocationId = '99999999-9999-4999-8999-999999999999';
const at = '1970-01-01T00:00:00.000Z';
const revision = 'a'.repeat(64);
const allowedOwnerOperations = [
  {
    entrypointKey: 'commerce.catalog.api.catalog-source-product-page',
    moduleId: 'commerce.catalog',
    schemaVersion: '1',
  },
  {
    entrypointKey: 'commerce.customer-context.api.customer-profile-source-page',
    moduleId: 'commerce.customer-context',
    schemaVersion: '1',
  },
  {
    entrypointKey: 'commerce.customer-context.api.customer-profile-ico',
    moduleId: 'commerce.customer-context',
    schemaVersion: '1',
  },
  { entrypointKey: 'party.registry.api.source-profile-export', moduleId: 'party.registry', schemaVersion: '1' },
  { entrypointKey: 'party.registry.api.source-party-search', moduleId: 'party.registry', schemaVersion: '1' },
  {
    entrypointKey: 'commerce.customer-context.api.customer-profile-source-parties',
    moduleId: 'commerce.customer-context',
    schemaVersion: '1',
  },
  {
    entrypointKey: 'pricing.price-group-catalog.api.price-group-source-associations',
    moduleId: 'pricing.price-group-catalog',
    schemaVersion: '1',
  },
  {
    entrypointKey: 'pricing.price-group-catalog.api.price-group-definition',
    moduleId: 'pricing.price-group-catalog',
    schemaVersion: '1',
  },
  { entrypointKey: 'commerce.pricing.api.price-group-source-prices', moduleId: 'commerce.pricing', schemaVersion: '1' },
];
const scope: SymmySourceReadScope = {
  allowedOwnerOperations,
  issuerId: 'fixture-issuer-a',
  legalEntityId,
  mappingVersion: 'map-1',
  routeId,
  routeRevision: 'route-1',
  sourceEntityKind: 'CUSTOMER',
  sourceNamespace: 'fixture-records',
  tenantId,
};
const query = Schema.decodeUnknownSync(SymmyInternalReadQuerySchema)({ contractVersion: 'INTERNAL_C14', limit: '1' });
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: productId,
  resourceType: 'commerce.catalog.product',
  tenantId,
} as const;
const partyRef = {
  moduleId: 'party.registry',
  resourceId: partyId,
  resourceType: 'party.registry.party',
  tenantId,
} as const;
const profileRef = {
  kind: 'RETAIL',
  moduleId: 'commerce.customer-context',
  resourceId: profileId,
  resourceType: 'commerce.customer-context.retail-customer-profile',
  tenantId,
} as const;
const groupRef = {
  moduleId: 'pricing.price-group-catalog',
  resourceId: groupId,
  resourceType: 'pricing.price-group-catalog.price-group',
  tenantId,
} as const;
const partySourceReference = {
  occurrenceId: 'original-party-create-occurrence',
  recordId: 'original-party-person-key',
  source: {
    issuer: 'fixture-issuer-a',
    namespace: 'party-original-namespace',
    recordType: 'PERSON',
    routeRef: 'party-original-route',
  },
};
const customer = Schema.decodeUnknownSync(CustomerProfileSourceItemSchema)({
  partyRef,
  partySourceReference,
  profile: {
    profileRef,
    revision: 1,
    state: 'ACTIVE',
    subject: {
      kind: 'RETAIL',
      partyRef,
      sellingLegalEntityRef: {
        moduleId: 'core.identity',
        resourceId: legalEntityId,
        resourceType: 'core.identity.legal-entity',
        tenantId,
      },
    },
  },
  source: {
    effectId: 'commerce-effect',
    issuer: scope.issuerId,
    mappingRevision: scope.mappingVersion,
    namespace: scope.sourceNamespace,
    occurrenceId: 'latest-commerce-occurrence',
    order: 1,
    recordId: 'customer-record',
    recordType: 'CUSTOMER',
    revision: 'source-r1',
    route: { id: routeId, revision: scope.routeRevision },
  },
});
const customerReceiptMetadata = {
  currentAdmission: {
    outcome: 'SOURCE_PERSON_CURRENT',
    partyRef,
    partyRevision: 1,
    sourceActionInvocationId: '70000000-0000-4000-8000-000000000001',
    sourceDecisionRef: {
      moduleId: 'party.registry',
      resourceId: '70000000-0000-4000-8000-000000000002',
      resourceType: 'party.registry.party-match-decision',
      tenantId,
    },
    sourceReference: partySourceReference,
  },
  receipt: {
    actionInvocationId: '70000000-0000-4000-8000-000000000003',
    actorPrincipalId: '70000000-0000-4000-8000-000000000004',
    intent: {
      effectiveAt: at,
      partySourceReference,
      source: customer.source,
      subject: customer.profile.subject,
      trigger: 'AUTHORIZED_ONBOARDING',
    },
    profileKind: 'RETAIL',
    recordedAt: at,
    result: {
      outcome: 'PROFILE_CREATED',
      profileRef,
      revision: 1,
      sourceEffect: { effectId: customer.source.effectId, replayed: false },
      state: 'ACTIVE',
    },
  },
};
const customerReceiptResponses = [
  Schema.decodeUnknownSync(CustomerProfileSourceResponseSchema)({
    _tag: 'RECEIPT',
    ...customerReceiptMetadata,
    current: customer,
  }),
  Schema.decodeUnknownSync(CustomerProfileSourceResponseSchema)({
    _tag: 'MINIMAL_RECEIPT',
    ...customerReceiptMetadata,
  }),
  Schema.decodeUnknownSync(CustomerProfileSourceResponseSchema)({
    _tag: 'ORG_RECEIPT',
    receipt: {
      actionInvocationId: customerReceiptMetadata.receipt.actionInvocationId,
      intent: {
        ...customerReceiptMetadata.receipt.intent,
        subject: {
          counterpartyRef: {
            moduleId: 'party.registry',
            resourceId: partyId,
            resourceType: 'party.registry.counterparty',
            tenantId,
          },
          kind: 'COUNTERPARTY',
        },
      },
      profileKind: 'COUNTERPARTY',
      recordedAt: at,
      result: {
        ...customerReceiptMetadata.receipt.result,
        profileRef: {
          moduleId: 'commerce.customer-context',
          resourceId: profileId,
          resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
          tenantId,
        },
      },
    },
  }),
];
const companyPartySourceReference = {
  ...partySourceReference,
  occurrenceId: 'original-company-admission',
  recordId: 'original-company-key',
  source: { ...partySourceReference.source, recordType: 'ORGANIZATION' },
};
const companyProfileRef = {
  kind: 'COUNTERPARTY',
  moduleId: 'commerce.customer-context',
  resourceId: profileId,
  resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
  tenantId,
} as const;
const company = Schema.decodeUnknownSync(CustomerProfileSourceItemSchema)({
  ...customer,
  icoAuthority: 'ORGANIZATION',
  partySourceReference: companyPartySourceReference,
  profile: {
    ...customer.profile,
    profileRef: companyProfileRef,
    subject: {
      counterpartyRef: {
        moduleId: 'party.registry',
        resourceId: partyId,
        resourceType: 'party.registry.counterparty',
        tenantId,
      },
      kind: 'COUNTERPARTY',
    },
  },
});
const orgIcoRead = 'commerce.customer-context.api.organization-customer-profile-ico';
const personalIcoRead = 'commerce.customer-context.api.customer-profile-ico';
const companyScope = {
  ...scope,
  allowedOwnerOperations: [
    ...scope.allowedOwnerOperations.filter(
      ({ entrypointKey }) => entrypointKey !== 'party.registry.api.source-profile-export',
    ),
    { entrypointKey: orgIcoRead, moduleId: 'commerce.customer-context', schemaVersion: '1' },
  ],
};
const orgNameRead = 'party.registry.api.organization-business-name-export';
const personalNameRead = 'party.registry.api.source-profile-export';
const companyNameScope = {
  ...companyScope,
  allowedOwnerOperations: [
    ...companyScope.allowedOwnerOperations,
    { entrypointKey: orgNameRead, moduleId: 'party.registry', schemaVersion: '1' },
    { entrypointKey: personalNameRead, moduleId: 'party.registry', schemaVersion: '1' },
  ],
};
const organizationNameCurrent = Schema.decodeUnknownSync(OrganizationBusinessNameExportResponseSchema)({
  businessName: {
    assertionId: '90000000-0000-4000-8000-000000000003',
    outcome: 'AVAILABLE',
    recordedAt: at,
    validFrom: at,
    value: 'Internal fixture company s.r.o.',
  },
  outcome: 'CURRENT_ORGANIZATION_BUSINESS_NAME',
  partyRef,
  partyRevision: 2,
  sourceCitation: {
    originalOccurrenceId: companyPartySourceReference.occurrenceId,
    sourceActionInvocationId: '90000000-0000-4000-8000-000000000001',
    sourceDecisionRef: {
      moduleId: 'party.registry',
      resourceId: '90000000-0000-4000-8000-000000000002',
      resourceType: 'party.registry.party-match-decision',
      tenantId,
    },
  },
});
const organizationNameReply = (value: OrganizationBusinessNameExportResponse = organizationNameCurrent) =>
  Response.json(Schema.encodeSync(OrganizationBusinessNameExportResponseSchema)(value));
interface FixtureOwnerReplies {
  readonly ico?: Response;
  readonly name?: Response;
  readonly party?: Extract<SourceProfileExportResponse, { readonly outcome: 'AVAILABLE' }>;
}
const organizationCurrentIco = Schema.decodeUnknownSync(
  OrganizationCustomerProfileIcoResponseSchema.members[1].fields.current,
)({
  effectiveAt: at,
  effectiveTo: null,
  isCurrent: true,
  normalizedValue: '27074358',
  normalizerVersion: 'CZ:ICO:party-v1',
  operation: 'SET',
  originalInput: { digits: '27074358', kind: 'KNOWN' },
  partyRef,
  profileRef: companyProfileRef,
  provenance: {
    ownerReceiptRef: { _tag: 'CORE_ACTION_INVOCATION', actionInvocationId: '80000000-0000-4000-8000-000000000001' },
  },
  recordedAt: at,
  revision: 1,
});
const organizationIcoReply = (
  current: (typeof OrganizationCustomerProfileIcoResponseSchema.members)[1]['fields']['current']['Type'] = organizationCurrentIco,
) =>
  Response.json(
    Schema.encodeSync(OrganizationCustomerProfileIcoResponseSchema)(
      Schema.decodeUnknownSync(OrganizationCustomerProfileIcoResponseSchema)({
        _tag: 'PRESENT',
        current,
        history: [current],
        revision: 1,
      }),
    ),
  );
const companyPage = (item: typeof CustomerProfileSourceItemSchema.Type = company) =>
  Schema.decodeUnknownSync(CustomerProfileSourceResponseSchema)({ _tag: 'PAGE', items: [item], nextCursor: null });
const partyExport = Schema.decodeUnknownSync(SourceProfileExportResponseSchema.members[1])({
  businessName: null,
  contactPoints: [],
  firstName: 'Petr',
  lastName: null,
  officialIdentifiers: [],
  outcome: 'AVAILABLE',
  partyRef,
  partyType: 'PERSON',
  revision: 2,
  unsupported: ['ADDRESSES'],
});
const icoAbsent = Schema.decodeUnknownSync(CustomerProfileIcoResponseSchema)({
  _tag: 'ABSENT',
  current: null,
  history: [],
  profileRef,
  revision: 0,
});
const sourceCorrelation = {
  issuer: scope.issuerId,
  mappingVersion: scope.mappingVersion,
  namespace: scope.sourceNamespace,
  recordKey: 'price-list-record',
  routeId,
};
const provenance = {
  actionInvocationId: invocationId,
  actorPrincipalId: partyId,
  reason: 'Explicit internal fixture acceptance',
  trustedAt: at,
};
const effectivePeriod = { effectiveFrom: at, effectiveTo: null };
const fingerprint = 'b'.repeat(64);
const groupDefinition = Schema.decodeUnknownSync(PriceGroupDefinitionResponseSchema)({
  currentEvidence: {
    catalogRevision: 1,
    definitionEffectivePeriod: effectivePeriod,
    definitionRevisionId: productId,
    definitionRevisionNumber: 1,
    meaningFingerprint: fingerprint,
    observedAt: at,
    priceGroupRef: groupRef,
  },
  definition: {
    acceptedCatalogRevision: 1,
    classificationPurpose: 'Explicit fixture classification',
    compatibilityContracts: [{ contractId: 'symmy.internal.fixture', version: 1 }],
    created: provenance,
    definitionRevisionId: productId,
    description: 'Native owner description',
    displayName: 'Native owner name',
    effectivePeriod,
    meaningFingerprint: fingerprint,
    previousDefinitionRevisionId: null,
    priceGroupRef: groupRef,
    revisionNumber: 1,
    semanticContinuity: null,
  },
  identity: {
    businessCode: 'PG_FIXTURE',
    created: provenance,
    createdAtCatalogRevision: 1,
    lifecycle: { activeFrom: at, retiredAt: null, state: 'ACTIVE' },
    meaningFingerprint: fingerprint,
    priceGroupRef: groupRef,
  },
  observedAt: at,
  selection: 'CURRENT',
});
const FixtureModeSchema = Schema.Literals([
  'current',
  'foreign_product',
  'forbidden',
  'absent_product',
  'short_count',
  'foreign_customer',
  'foreign_customer_subject',
  'party_unavailable',
  'many_customers',
  'no_customers',
  'foreign_search_match',
  'short_search',
  'empty_groups',
]);
type FixtureMode = typeof FixtureModeSchema.Type;

/** Every term matches the fixture Party; the modes answer a Party that is no candidate or one list too few. */
const partySearchReply = (request: Request, mode: FixtureMode) =>
  request.json().then((body: { readonly terms: readonly string[] }) => {
    const matches = body.terms.map(() => [mode === 'foreign_search_match' ? productId : partyId]);
    return Response.json({ matches: mode === 'short_search' ? matches.slice(1) : matches });
  });
const customerCandidate = (item: typeof CustomerProfileSourceItemSchema.Type) => ({
  partyRef: item.partyRef,
  partySourceReference: item.partySourceReference,
  recordId: item.source.recordId,
});
/** The owner page answer for a source page; any other answer is returned as it is, for a malformed owner reply. */
const customerPageReply = (decoded: CustomerProfileSourceResponse, shortCount: boolean) =>
  Response.json(
    Match.value(decoded).pipe(
      Match.tag('PAGE', ({ items }) => ({
        count: shortCount ? 0 : items.length,
        items: items.map((item) => Schema.encodeSync(CustomerProfileSourceItemSchema)(item)),
      })),
      Match.orElse((other) => Schema.encodeSync(CustomerProfileSourceResponseSchema)(other)),
    ),
  );
const fixtureIcoReply = (path: string, response?: Response | FixtureOwnerReplies): Response | undefined => {
  const replies = Schema.is(Schema.instanceOf(Response))(response) ? { ico: response } : response;
  if (path.endsWith('/reads/organization-business-name-export')) {
    return replies?.name?.clone() ?? Response.json({}, { status: 500 });
  }
  if (path.endsWith('/reads/organization-customer-profile-ico')) {
    return replies?.ico?.clone() ?? Response.json({}, { status: 500 });
  }
  if (path.endsWith('/reads/customer-profile-ico')) {
    return replies?.ico?.clone() ?? Response.json(Schema.encodeSync(CustomerProfileIcoResponseSchema)(icoAbsent));
  }
  return undefined;
};
/** The owner answers of the search: the route's customers as candidates, and the Party owner's matches. */
const searchOwnerReply = (pathname: string, request: Request, mode: FixtureMode) => {
  if (pathname.endsWith('/reads/customer-profile-source-parties')) {
    const listed = mode === 'no_customers' ? [] : [customer];
    return Promise.resolve(
      Response.json({
        count: mode === 'many_customers' ? 501 : listed.length,
        items: mode === 'many_customers' ? [] : listed.map(customerCandidate),
      }),
    );
  }
  return pathname.endsWith('/reads/source-party-search') ? partySearchReply(request, mode) : undefined;
};
/** The JSON body an owner request carried, whatever order the requests came in. */
const bodyOf = (request: Request | undefined) =>
  Effect.fromNullishOr(request).pipe(
    Effect.orDie,
    Effect.flatMap((present) => Effect.promise(() => present.clone().json())),
  );
const scopeWithout = (selected: SymmySourceReadScope, ...removed: readonly string[]): SymmySourceReadScope => {
  const excluded = new Set(removed);
  return {
    ...selected,
    allowedOwnerOperations: selected.allowedOwnerOperations.filter(({ entrypointKey }) => !excluded.has(entrypointKey)),
  };
};
const catalogPageReply = (mode: FixtureMode, selectedScope: SymmySourceReadScope) => {
  if (mode === 'forbidden') {
    const error = CatalogSourceProductPageForbiddenProblemSchema.make({
      detail: 'Owner denied',
      status: CatalogSourceProductPageForbiddenProblemSchema.fields.status.literal,
      title: 'Forbidden',
      type: 'https://ontos.dev/problems/catalog-denied',
    });
    return Promise.resolve(
      Response.json(error, { headers: { 'content-type': 'application/problem+json' }, status: 403 }),
    );
  }
  const source = {
    issuerId: mode === 'foreign_product' ? 'foreign-issuer' : selectedScope.issuerId,
    mappingRevision: 'map-1',
    recordId: 'product-record',
    recordNamespace: selectedScope.sourceNamespace,
    routeScope: routeId,
  };
  const decoded = Schema.decodeUnknownSync(CatalogSourceProductPageResponseSchema)({
    count: mode === 'absent_product' || mode === 'short_count' ? 0 : 1,
    items:
      mode === 'absent_product'
        ? []
        : [
            {
              entityKind: 'PRODUCT',
              localizedDescriptions: [{ description: 'Aktuální popis z ABRA', locale: 'cs-CZ' }],
              localizedNames: [],
              originalActionInvocationId: invocationId,
              product: {
                catalogReady: false,
                createdAt: at,
                lifecycle: 'DRAFT',
                name: 'Native Product',
                productRef,
                revision: 1,
                updatedAt: at,
                variants: [
                  {
                    lifecycle: 'WORK_IN_PROGRESS',
                    productRef,
                    variantId,
                    variantRef: {
                      moduleId: 'commerce.catalog',
                      resourceId: variantId,
                      resourceType: 'commerce.catalog.variant',
                      tenantId,
                    },
                  },
                ],
              },
              source,
              variantId,
              variantSources: [{ source, variantId }],
            },
          ],
  });
  return Promise.resolve(Response.json(Schema.encodeSync(CatalogSourceProductPageResponseSchema)(decoded)));
};
const fixture = (
  mode: FixtureMode = 'current',
  recordKey = sourceCorrelation.recordKey,
  customerResponse?: CustomerProfileSourceResponse,
  icoResponse?: Response | FixtureOwnerReplies,
  selectedScope = scope,
) => {
  const acquisitions: Parameters<NonNullable<SymmyIngressAdmission['acquireOwnerAssertion']>>[0][] = [];
  const requests: Request[] = [];
  let sequence = 0;
  const admission: SymmyIngressAdmission = {
    acquireOwnerAssertion: (target) => {
      acquisitions.push(target);
      return Effect.succeed({
        apiBaseUrl: `/shell-super-app-api/module-api/${target.audience}/fixture-release/${target.audience}-api`,
        assertion: Redacted.make(`owner-assertion-${acquisitions.length}`),
        compositionRevision: revision,
      });
    },
    apiBaseUrl: '/unused',
    assertion: Redacted.make('ingress-assertion'),
    compositionRevision: revision,
  };
  const newRequestIdentifier = Effect.sync(() => {
    sequence += 1;
    return `owner-request-${sequence}`;
  });
  const fakeFetch: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    const { pathname } = new URL(request.url);
    if (pathname.endsWith('/reads/catalog-source-product-page')) {
      return catalogPageReply(mode, selectedScope);
    }
    const searchReply = searchOwnerReply(pathname, request, mode);
    if (searchReply !== undefined) {
      return searchReply;
    }
    if (pathname.endsWith('/reads/customer-profile-source-page')) {
      let item =
        mode === 'foreign_customer'
          ? { ...customer, source: { ...customer.source, issuer: 'foreign-issuer' } }
          : customer;
      if (mode === 'foreign_customer_subject') {
        item = Schema.decodeUnknownSync(CustomerProfileSourceItemSchema)({
          ...customer,
          profile: {
            ...customer.profile,
            subject: {
              kind: 'RETAIL',
              partyRef: { ...partyRef, resourceId: productId },
              sellingLegalEntityRef: {
                moduleId: 'core.identity',
                resourceId: legalEntityId,
                resourceType: 'core.identity.legal-entity',
                tenantId,
              },
            },
          },
        });
      }
      const decoded =
        customerResponse ??
        Schema.decodeUnknownSync(CustomerProfileSourceResponseSchema)({
          _tag: 'PAGE',
          items: [item],
          nextCursor: null,
        });
      return Promise.resolve(customerPageReply(decoded, mode === 'short_count'));
    }
    if (pathname.endsWith('/reads/source-profile-export')) {
      const replies = Schema.is(Schema.instanceOf(Response))(icoResponse) ? undefined : icoResponse;
      const result: SourceProfileExportResponse =
        mode === 'party_unavailable' ? { outcome: 'NOT_AVAILABLE' } : (replies?.party ?? partyExport);
      return request
        .clone()
        .json()
        .then(Schema.decodeUnknownSync(SourceProfileExportRequestSchema, { onExcessProperty: 'error' }))
        .then((asked) =>
          Response.json(
            Schema.encodeSync(SourceProfileExportResponseSchema)(
              'parties' in asked ? { items: asked.parties.map(() => result), outcome: 'SET' } : result,
            ),
          ),
        );
    }
    const icoReply = fixtureIcoReply(pathname, icoResponse);
    if (icoReply !== undefined) {
      return Promise.resolve(icoReply);
    }
    if (pathname.endsWith('/reads/price-group-source-associations')) {
      const decoded = Schema.decodeUnknownSync(PriceGroupSourceAssociationsResponseSchema)({
        associations:
          mode === 'empty_groups'
            ? []
            : [
                {
                  priceGroupRef: groupRef,
                  sourceCorrelation: {
                    ...sourceCorrelation,
                    issuer: selectedScope.issuerId,
                    namespace: selectedScope.sourceNamespace,
                    recordKey,
                  },
                },
              ],
        count: mode === 'empty_groups' ? 0 : 1,
        limit: 1,
        offset: 0,
      });
      return Promise.resolve(Response.json(Schema.encodeSync(PriceGroupSourceAssociationsResponseSchema)(decoded)));
    }
    if (pathname.endsWith('/reads/price-group-definition')) {
      return Promise.resolve(Response.json(Schema.encodeSync(PriceGroupDefinitionResponseSchema)(groupDefinition)));
    }
    if (pathname.endsWith('/reads/price-group-source-prices')) {
      return Promise.resolve(Response.json({ count: 0, limit: 50, offset: 0, prices: [] }));
    }
    return Promise.resolve(Response.json({}, { status: 500 }));
  };
  return { acquisitions, admission, fakeFetch, newRequestIdentifier, requests };
};

const withoutPrices = ConfigProvider.fromUnknown({});
/** The price read source a priceLists route carries in its route context (`route_price_read_sources`). */
const pricedScope: SymmySourceReadScope = {
  ...scope,
  priceReadSourceSystem: { ownerModuleId: 'integration.symmy', sourceSystemRef: 'explicit-owner-source-system' },
};

const projectQualifiedReadback = (selectedScope: SymmySourceReadScope) => {
  const current = fixture(
    'current',
    sourceCorrelation.recordKey,
    Schema.decodeUnknownSync(CustomerProfileSourceResponseSchema)({
      _tag: 'PAGE',
      items: [
        {
          ...customer,
          source: {
            ...customer.source,
            issuer: selectedScope.issuerId,
            namespace: selectedScope.sourceNamespace,
          },
        },
      ],
      nextCursor: null,
    }),
    undefined,
    selectedScope,
  );
  return Effect.all({
    customers: projectSymmySourceCustomers(selectedScope, query, current.admission, current.newRequestIdentifier),
    products: projectSymmySourceProducts(selectedScope, query, current.admission, current.newRequestIdentifier),
  }).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
};

const projectCustomerParts = (
  fields: readonly SymmyCustomerFieldName[] | undefined,
  selectedScope: SymmySourceReadScope,
  page: CustomerProfileSourceResponse,
  replies?: FixtureOwnerReplies,
) => {
  const current = fixture('current', sourceCorrelation.recordKey, page, replies, selectedScope);
  return projectSymmySourceCustomers(
    selectedScope,
    fields === undefined ? {} : { fields },
    current.admission,
    current.newRequestIdentifier,
  ).pipe(
    Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch),
    Effect.map((result) => ({
      customer: result.customers[0],
      owners: current.requests.map((request) => new URL(request.url).pathname.split('/').at(-1)),
      requests: current.requests,
    })),
  );
};
describe('Symmy source-qualified public owner read projections', () => {
  it.effect('exports lossless selected-path aliases for actual opaque Price Group source keys', () =>
    Effect.gen(function* opaqueGroupIdentifiers() {
      for (const recordKey of ['CZ wholesale', 'CZ/wholesale', 'source-key'.repeat(30)]) {
        const current = fixture('current', recordKey);
        const result = yield* projectSymmySourcePriceLists(
          scope,
          query,
          current.admission,
          current.newRequestIdentifier,
        ).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, withoutPrices),
          Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch),
        );
        const item = yield* Effect.fromNullishOr(result.price_lists[0]).pipe(Effect.orDie);
        expect(item.source_record_id).toBe(recordKey);
        expect(item.id).not.toContain('/');
        expect(
          yield* verifySymmySourceSelector(
            yield* decodeSymmySourceSelector(item.id),
            {
              ...scope,
              selectorKind: 'PRICE_GROUP',
            },
            recordKey,
            groupRef.resourceId,
          ),
        ).toBe(recordKey);
        expect(item.priceGroupRef).toEqual(groupRef);
      }
    }),
  );
  it.effect('queries logical source identities and versions across independent physical GET enrollment rows', () =>
    Effect.gen(function* logicalSourceAcrossIngressRows() {
      const selected = {
        ...scope,
        mappingVersion: 'physical-get-map',
        routeId: '77777777-7777-4777-8777-777777777778',
        routeRevision: 'physical-get-revision',
        sourceMappingVersion: scope.mappingVersion,
        sourceRouteId: scope.routeId,
        sourceRouteRevision: scope.routeRevision,
      };
      const products = fixture();
      expect(
        (yield* projectSymmySourceProducts(selected, query, products.admission, products.newRequestIdentifier).pipe(
          Effect.provideService(FetchHttpClient.Fetch, products.fakeFetch),
        )).products[0]?.source_record_id,
      ).toBe('product-record');
      const productsRequest = yield* Effect.fromNullishOr(products.requests[0]).pipe(Effect.orDie);
      expect(yield* Effect.promise(() => productsRequest.clone().json())).toMatchObject({ routeScope: routeId });
      const customers = fixture();
      expect(
        (yield* projectSymmySourceCustomers(selected, query, customers.admission, customers.newRequestIdentifier).pipe(
          Effect.provideService(FetchHttpClient.Fetch, customers.fakeFetch),
        )).customers,
      ).toHaveLength(1);
      const customersRequest = yield* Effect.fromNullishOr(customers.requests[0]).pipe(Effect.orDie);
      expect(yield* Effect.promise(() => customersRequest.clone().json())).toMatchObject({
        mappingRevision: scope.mappingVersion,
        route: { id: routeId, revision: scope.routeRevision },
      });
      const groups = fixture();
      const result = yield* projectSymmySourcePriceLists(
        selected,
        query,
        groups.admission,
        groups.newRequestIdentifier,
      ).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, withoutPrices),
        Effect.provideService(FetchHttpClient.Fetch, groups.fakeFetch),
      );
      expect(result.price_lists[0]?.source_record_id).toBe(sourceCorrelation.recordKey);
      const groupsRequest = yield* Effect.fromNullishOr(groups.requests[0]).pipe(Effect.orDie);
      expect(yield* Effect.promise(() => groupsRequest.clone().json())).toMatchObject({ routeId });
    }),
  );
  it.effect('preserves native DRAFT and WIP facts with stable source IDs through the actual Catalog client', () =>
    Effect.gen(function* catalogRead() {
      const current = fixture();
      const result = yield* projectSymmySourceProducts(
        scope,
        query,
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
      expect(result.products[0]?.id).toMatch(/^~c14r1\.[\w-]{43}$/u);
      expect(result.products[0]).toHaveProperty('source_record_id', 'product-record');
      expect(result.products[0]?.product.lifecycle).toBe('DRAFT');
      expect(result.products[0]?.product.variants[0]?.lifecycle).toBe('WORK_IN_PROGRESS');
      expect(result.products[0]?.localizedDescriptions).toEqual([
        { description: 'Aktuální popis z ABRA', locale: 'cs-CZ' },
      ]);
      expect(result.unsupported_fields).toEqual(['tax', 'assortment', 'prices', 'stock']);
      expect(current.acquisitions).toEqual([{ audience: 'catalog' }]);
    }),
  );
  it.effect('keeps equal Price List literals distinct across issuers and rejects the other issuer selector', () =>
    Effect.gen(function* qualifiedPriceSelectors() {
      const project = (selectedScope: SymmySourceReadScope) => {
        const current = fixture('current', sourceCorrelation.recordKey, undefined, undefined, selectedScope);
        return projectSymmySourcePriceLists(selectedScope, query, current.admission, current.newRequestIdentifier).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, withoutPrices),
          Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch),
        );
      };
      const otherScope = { ...scope, issuerId: 'fixture-issuer-b' };
      const first = yield* project(scope);
      const repeated = yield* project(scope);
      const otherIssuer = yield* project(otherScope);
      const [list] = first.price_lists;
      const [otherList] = otherIssuer.price_lists;
      assert.isOk(list);
      assert.isOk(otherList);
      expect(first).toEqual(repeated);
      expect(list.source_record_id).toBe(otherList.source_record_id);
      expect(list.id).not.toBe(otherList.id);
      const selector = yield* decodeSymmySourceSelector(list.id);
      const accepted = yield* verifySymmySourceSelector(
        selector,
        { ...scope, selectorKind: 'PRICE_GROUP' },
        sourceCorrelation.recordKey,
        groupRef.resourceId,
      );
      expect(accepted).toBe(sourceCorrelation.recordKey);
      const rejected = yield* verifySymmySourceSelector(
        selector,
        { ...otherScope, selectorKind: 'PRICE_GROUP' },
        sourceCorrelation.recordKey,
        groupRef.resourceId,
      ).pipe(Effect.flip);
      expect(rejected.reason).toBe('source_scope_mismatch');
    }),
  );
  it.effect('separates matching Product, Variant and Customer source literals by issuer and namespace', () =>
    Effect.gen(function* qualifiedReadback() {
      const first = yield* projectQualifiedReadback(scope);
      const repeated = yield* projectQualifiedReadback({
        ...scope,
        mappingVersion: 'other-mapping',
        routeId: '77777777-7777-4777-8777-777777777778',
        sourceMappingVersion: scope.mappingVersion,
        sourceRouteId: scope.routeId,
      });
      const otherIssuer = yield* projectQualifiedReadback({ ...scope, issuerId: 'fixture-issuer-b' });
      const otherNamespace = yield* projectQualifiedReadback({ ...scope, sourceNamespace: 'other-records' });
      expect(first).toEqual(repeated);
      for (const result of [first, otherIssuer, otherNamespace]) {
        expect(result.products.products[0]).toHaveProperty('source_record_id', 'product-record');
        expect(result.products.products[0]?.variantSources[0]).toHaveProperty('source_record_id', 'product-record');
        expect(result.customers.customers[0]).toHaveProperty('source_record_id', 'customer-record');
      }
      expect(
        new Set(
          [first, otherIssuer, otherNamespace].flatMap((result) => [
            result.products.products[0]?.id,
            result.products.products[0]?.variantSources[0]?.id,
            result.customers.customers[0]?.id,
          ]),
        ).size,
      ).toBe(9);
    }),
  );
  for (const [mode, tag] of [
    ['foreign_product', 'SymmyUnavailableProblem'],
    ['forbidden', 'GatewayForbiddenProblem'],
  ] as const) {
    it.effect(`keeps Catalog ${mode} separate from a successful empty page`, () =>
      Effect.gen(function* catalogNegative() {
        const current = fixture(mode);
        const error = yield* projectSymmySourceProducts(
          scope,
          query,
          current.admission,
          current.newRequestIdentifier,
        ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
        const isExpected =
          tag === 'GatewayForbiddenProblem'
            ? Schema.is(GatewayForbiddenProblemSchema)
            : Schema.is(SymmyUnavailableProblemSchema);
        expect(isExpected(error)).toBe(true);
      }),
    );
  }
  it.effect('returns an explicit genuine Catalog absence without inventing Product IDs', () =>
    Effect.gen(function* catalogAbsence() {
      const current = fixture('absent_product');
      const result = yield* projectSymmySourceProducts(
        scope,
        query,
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
      expect(result.products).toEqual([]);
    }),
  );
  it.effect('reads a full standing-grant page with one ordered Party export, not one per customer', () =>
    Effect.gen(function* standingPage() {
      const items = Array.from({ length: 50 }, (_, index) => ({
        ...customer,
        icoAuthority: 'PERSONAL' as const,
        partySourceReference: { ...partySourceReference, recordId: `party-${index}` },
        source: { ...customer.source, recordId: `customer-${index}` },
      }));
      const page = yield* Schema.decodeUnknownEffect(CustomerProfileSourceResponseSchema)({
        _tag: 'PAGE',
        items,
        nextCursor: null,
      });
      const { owners, requests } = yield* projectCustomerParts(['party'], scope, page);
      expect(owners).toEqual(['customer-profile-source-page', 'source-profile-export']);
      const request = yield* Effect.fromNullishOr(requests[1]).pipe(Effect.orDie);
      expect(yield* Effect.promise(() => request.json())).toEqual({
        parties: items.map(({ partySourceReference: sourceReference }) => ({ partyRef, sourceReference })),
      });
    }),
  );
  it.effect('exports current Party fields using the original Party locator and current profile IČO absence', () =>
    Effect.gen(function* customerRead() {
      const current = fixture();
      const result = yield* projectSymmySourceCustomers(
        scope,
        query,
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
      expect(result.customers[0]?.party).toEqual(partyExport);
      expect(Schema.is(SymmyCustomerIcoProjectionSchema.members[1])(result.customers[0]?.ico)).toBe(true);
      expect(result.unsupported_fields).toEqual(['addresses', 'groups']);
      const partyRequest = yield* Effect.fromNullishOr(
        current.requests.find((request) => new URL(request.url).pathname.endsWith('/reads/source-profile-export')),
      ).pipe(Effect.orDie);
      expect(yield* Effect.promise(() => partyRequest.json())).toEqual({
        parties: [{ partyRef, sourceReference: partySourceReference }],
      });
      expect(current.requests.map((request) => request.headers.get('authorization'))).toEqual([
        'Bearer owner-assertion-1',
        'Bearer owner-assertion-2',
        'Bearer owner-assertion-3',
      ]);
    }),
  );
  it.effect(
    'refuses owner receipt responses for the paged customer export without projecting proof or actor data',
    () =>
      Effect.gen(function* receiptIsNotCurrent() {
        for (const response of customerReceiptResponses) {
          const current = fixture('current', sourceCorrelation.recordKey, response);
          const failure = yield* projectSymmySourceCustomers(
            scope,
            query,
            current.admission,
            current.newRequestIdentifier,
          ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
          expect(Schema.is(SymmyUnavailableProblemSchema)(failure)).toBe(true);
          expect(current.requests).toHaveLength(1);
          expect(current.acquisitions).toEqual([{ audience: 'commerce-customer-context', legalEntityId }]);
        }
      }),
  );
  it.effect(
    'selects company ICO from protected authority and preserves a known Current value when original digits are unknown',
    () =>
      Effect.gen(function* currentCompanyIco() {
        for (const originalInput of [{ digits: '27074358', kind: 'KNOWN' }, { kind: 'UNKNOWN' }] as const) {
          const current = fixture(
            'current',
            sourceCorrelation.recordKey,
            companyPage(),
            organizationIcoReply({ ...organizationCurrentIco, originalInput }),
          );
          const result = yield* projectSymmySourceCustomers(
            companyScope,
            query,
            current.admission,
            current.newRequestIdentifier,
          ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
          expect(Schema.is(SymmyCustomerIcoProjectionSchema.members[0])(result.customers[0]?.ico)).toBe(true);
          expect(result.customers[0]?.ico).toMatchObject({ normalizedValue: '27074358' });
          expect(result.unsupported_fields).toEqual(['addresses', 'groups', 'name', 'contacts']);
          expect(current.requests.map((request) => new URL(request.url).pathname.split('/').at(-1))).toEqual([
            'customer-profile-source-page',
            'organization-customer-profile-ico',
          ]);
          const request = yield* Effect.fromNullishOr(current.requests[1]).pipe(Effect.orDie);
          expect(yield* Effect.promise(() => request.clone().json())).toEqual({
            profileRef: {
              moduleId: companyProfileRef.moduleId,
              resourceId: profileId,
              resourceType: companyProfileRef.resourceType,
              tenantId,
            },
          });
        }
      }),
  );
  it.effect('keeps a Counterparty Person on the ordinary ICO API when the protected owner classifies PERSONAL', () =>
    Effect.gen(function* personalCounterpartyIco() {
      const person = yield* Schema.decodeUnknownEffect(CustomerProfileSourceItemSchema)({
        ...company,
        icoAuthority: 'PERSONAL',
      });
      const reply = Response.json(
        yield* Schema.encodeEffect(CustomerProfileIcoResponseSchema)(
          yield* Schema.decodeUnknownEffect(CustomerProfileIcoResponseSchema)({
            _tag: 'ABSENT',
            current: null,
            history: [],
            profileRef: companyProfileRef,
            revision: 0,
          }),
        ),
      );
      const current = fixture('current', sourceCorrelation.recordKey, companyPage(person), reply);
      const result = yield* projectSymmySourceCustomers(
        companyScope,
        query,
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
      expect(Schema.is(SymmyCustomerIcoProjectionSchema.members[1])(result.customers[0]?.ico)).toBe(true);
      expect(current.requests.map((request) => new URL(request.url).pathname.split('/').at(-1))).toEqual([
        'customer-profile-source-page',
        'customer-profile-ico',
      ]);
    }),
  );
  it.effect(
    'marks ICO unsupported for missing Counterparty authority or missing chosen-operation permission without another authority probe',
    () =>
      Effect.gen(function* unsupportedCompanyAuthority() {
        const { icoAuthority: _ignoredAuthority, ...untagged } = company;
        for (const [item, selectedScope] of [
          [untagged, companyScope],
          [
            company,
            {
              ...companyScope,
              allowedOwnerOperations: companyScope.allowedOwnerOperations.filter(
                ({ entrypointKey }) => entrypointKey !== orgIcoRead,
              ),
            },
          ],
          [
            yield* Schema.decodeUnknownEffect(CustomerProfileSourceItemSchema)({
              ...company,
              icoAuthority: 'PERSONAL',
            }),
            {
              ...companyScope,
              allowedOwnerOperations: companyScope.allowedOwnerOperations.filter(
                ({ entrypointKey }) => entrypointKey !== personalIcoRead,
              ),
            },
          ],
        ] as const) {
          const current = fixture('current', sourceCorrelation.recordKey, companyPage(item), organizationIcoReply());
          const result = yield* projectSymmySourceCustomers(
            selectedScope,
            query,
            current.admission,
            current.newRequestIdentifier,
          ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
          expect(result.customers[0]).not.toHaveProperty('ico');
          expect(result.unsupported_fields).toContain('ico');
          expect(current.requests).toHaveLength(1);
        }
      }),
  );
  it.effect('rejects mismatched profile kinds and Retail organization authority before ICO or Party access', () =>
    Effect.gen(function* invalidProfileAuthority() {
      for (const item of [
        yield* Schema.decodeUnknownEffect(CustomerProfileSourceItemSchema)({
          ...customer,
          icoAuthority: 'ORGANIZATION',
        }),
        yield* Schema.decodeUnknownEffect(CustomerProfileSourceItemSchema)({
          ...company,
          profile: { ...company.profile, subject: customer.profile.subject },
        }),
      ]) {
        const current = fixture('current', sourceCorrelation.recordKey, companyPage(item), organizationIcoReply());
        const failure = yield* projectSymmySourceCustomers(
          companyScope,
          query,
          current.admission,
          current.newRequestIdentifier,
        ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
        expect(Schema.is(SymmyUnavailableProblemSchema)(failure)).toBe(true);
        expect(current.requests).toHaveLength(1);
      }
    }),
  );
  it.effect('preserves organization absence and migration-required without Party or personal fallback', () =>
    Effect.gen(function* organizationAbsence() {
      for (const { isExpected, response } of [
        {
          isExpected: Schema.is(SymmyCustomerIcoProjectionSchema.members[1]),
          response: { _tag: 'ABSENT', history: [], revision: 0 },
        },
        {
          isExpected: Schema.is(SymmyCustomerIcoProjectionSchema.members[2]),
          response: { _tag: 'MIGRATION_REQUIRED', profileRef: companyProfileRef },
        },
      ]) {
        const reply = Response.json(
          yield* Schema.encodeEffect(OrganizationCustomerProfileIcoResponseSchema)(
            yield* Schema.decodeUnknownEffect(OrganizationCustomerProfileIcoResponseSchema)(response),
          ),
        );
        const current = fixture('current', sourceCorrelation.recordKey, companyPage(), reply);
        const result = yield* projectSymmySourceCustomers(
          companyScope,
          query,
          current.admission,
          current.newRequestIdentifier,
        ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
        expect(isExpected(result.customers[0]?.ico)).toBe(true);
        expect(current.requests).toHaveLength(2);
      }
    }),
  );
  it.effect('fails closed for foreign, inactive, ended, null-normalized Current and receipt-only company replies', () =>
    Effect.gen(function* invalidOrganizationCurrent() {
      const invalids = [
        { ...organizationCurrentIco, profileRef: { ...companyProfileRef, resourceId: productId } },
        { ...organizationCurrentIco, partyRef: { ...partyRef, resourceId: productId } },
        { ...organizationCurrentIco, isCurrent: false },
        { ...organizationCurrentIco, operation: 'END' },
        { ...organizationCurrentIco, normalizedValue: null, originalInput: { kind: 'UNKNOWN' } },
      ];
      const replies = [
        ...invalids.map((current) => Response.json({ _tag: 'PRESENT', current, history: [], revision: 1 })),
        Response.json({ _tag: 'RECEIPT', assertion: organizationCurrentIco }),
      ];
      for (const reply of replies) {
        const current = fixture('current', sourceCorrelation.recordKey, companyPage(), reply);
        const failure = yield* projectSymmySourceCustomers(
          companyScope,
          query,
          current.admission,
          current.newRequestIdentifier,
        ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
        expect(Schema.is(SymmyUnavailableProblemSchema)(failure)).toBe(true);
        expect(current.requests).toHaveLength(2);
      }
    }),
  );
  it.effect('preserves organization denial and unavailable without attempting ordinary ICO', () =>
    Effect.gen(function* organizationReadAuthorityErrors() {
      const denied = OrganizationCustomerProfileIcoForbiddenProblemSchema.make({
        detail: 'Fixture denies exact organization read',
        status: 403,
        title: 'Forbidden',
        type: 'https://fixture.test/forbidden',
      });
      const unavailable = OrganizationCustomerProfileIcoUnavailableProblemSchema.make({
        detail: 'Current authority unavailable',
        retryable: true,
        status: 503,
        title: 'Unavailable',
        type: 'https://fixture.test/unavailable',
      });
      for (const problem of [denied, unavailable]) {
        const current = fixture(
          'current',
          sourceCorrelation.recordKey,
          companyPage(),
          Response.json(problem, { headers: { 'content-type': 'application/problem+json' }, status: problem.status }),
        );
        const failure = yield* projectSymmySourceCustomers(
          companyScope,
          query,
          current.admission,
          current.newRequestIdentifier,
        ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
        expect(
          problem.status === 403
            ? Schema.is(GatewayForbiddenProblemSchema)(failure)
            : Schema.is(SymmyUnavailableProblemSchema)(failure),
        ).toBe(true);
        expect(current.requests).toHaveLength(2);
      }
    }),
  );
  it.effect('exports only the native company BUSINESS_NAME through the original qualified Party occurrence', () =>
    Effect.gen(function* companyBusinessName() {
      const current = fixture('current', sourceCorrelation.recordKey, companyPage(), {
        ico: organizationIcoReply(),
        name: organizationNameReply(),
      });
      const result = yield* projectSymmySourceCustomers(
        companyNameScope,
        query,
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
      expect(result.customers[0]?.business_name).toMatchObject({
        outcome: 'AVAILABLE',
        value: 'Internal fixture company s.r.o.',
      });
      expect(result.customers[0]).not.toHaveProperty('party');
      expect(result.unsupported_fields).toEqual(['addresses', 'groups', 'contacts']);
      const nameRequest = yield* Effect.fromNullishOr(current.requests[1]).pipe(Effect.orDie);
      expect(yield* Effect.promise(() => nameRequest.clone().json())).toEqual({
        partyRef,
        sourceReference: companyPartySourceReference,
      });
      expect(current.requests.map((request) => new URL(request.url).pathname.split('/').at(-1))).toEqual([
        'customer-profile-source-page',
        'organization-business-name-export',
        'organization-customer-profile-ico',
      ]);
      expect(current.acquisitions.map(({ audience }) => audience)).toEqual([
        'commerce-customer-context',
        'party-registry',
        'commerce-customer-context',
      ]);
    }),
  );
  it.effect('preserves genuine missing BUSINESS_NAME without person slots or display-name fallback', () =>
    Effect.gen(function* missingBusinessName() {
      const response = yield* Schema.decodeUnknownEffect(OrganizationBusinessNameExportResponseSchema)({
        ...organizationNameCurrent,
        businessName: { outcome: 'UNAVAILABLE', reason: 'NO_CURRENT_BUSINESS_NAME' },
      });
      const current = fixture('current', sourceCorrelation.recordKey, companyPage(), {
        ico: organizationIcoReply(),
        name: organizationNameReply(response),
      });
      const result = yield* projectSymmySourceCustomers(
        companyNameScope,
        query,
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
      expect(result.customers[0]?.business_name).toEqual({
        outcome: 'UNAVAILABLE',
        reason: 'NO_CURRENT_BUSINESS_NAME',
      });
      expect(result.customers[0]).not.toHaveProperty('party');
      expect(
        current.requests.some((request) => new URL(request.url).pathname.endsWith('/reads/source-profile-export')),
      ).toBe(false);
    }),
  );
  it.effect(
    'never uses personal name export for a missing Counterparty authority or an unconfigured company name operation',
    () =>
      Effect.gen(function* unavailableNameAuthority() {
        const { icoAuthority: _ignoredAuthority, ...untagged } = company;
        for (const [item, selectedScope] of [
          [untagged, companyNameScope],
          [
            company,
            {
              ...companyNameScope,
              allowedOwnerOperations: companyNameScope.allowedOwnerOperations.filter(
                ({ entrypointKey }) => entrypointKey !== orgNameRead,
              ),
            },
          ],
        ] as const) {
          const current = fixture('current', sourceCorrelation.recordKey, companyPage(item), {
            ico: organizationIcoReply(),
            name: organizationNameReply(),
          });
          const result = yield* projectSymmySourceCustomers(
            selectedScope,
            query,
            current.admission,
            current.newRequestIdentifier,
          ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
          expect(result.customers[0]).not.toHaveProperty('business_name');
          expect(result.customers[0]).not.toHaveProperty('party');
          expect(result.unsupported_fields).toContain('name');
          expect(
            current.requests.some((request) => new URL(request.url).pathname.endsWith('/reads/source-profile-export')),
          ).toBe(false);
          expect(
            current.requests.some((request) =>
              new URL(request.url).pathname.endsWith('/reads/organization-business-name-export'),
            ),
          ).toBe(false);
        }
      }),
  );
  it.effect('retains explicit PERSONAL Counterparty names on the personal export despite company name permission', () =>
    Effect.gen(function* counterpartyPersonalName() {
      const person = yield* Schema.decodeUnknownEffect(CustomerProfileSourceItemSchema)({
        ...company,
        icoAuthority: 'PERSONAL',
      });
      const current = fixture(
        'current',
        sourceCorrelation.recordKey,
        companyPage(person),
        Response.json({ ...icoAbsent, profileRef: companyProfileRef }),
      );
      const result = yield* projectSymmySourceCustomers(
        companyNameScope,
        query,
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
      expect(result.customers[0]?.party).toEqual(partyExport);
      expect(result.customers[0]).not.toHaveProperty('business_name');
      expect(
        current.requests.some((request) =>
          new URL(request.url).pathname.endsWith('/reads/organization-business-name-export'),
        ),
      ).toBe(false);
    }),
  );
  it.effect(
    'rejects foreign refs, a latest-update occurrence and wrong organization class without dependent or fallback reads',
    () =>
      Effect.gen(function* badCompanyNameBinding() {
        const otherTenant = '10000000-0000-4000-8000-000000000099';
        const valid = yield* Schema.decodeUnknownEffect(OrganizationBusinessNameExportResponseSchema.members[1])(
          organizationNameCurrent,
        );
        const responses = [
          { ...valid, partyRef: { ...partyRef, resourceId: productId } },
          { ...valid, partyRef: { ...partyRef, tenantId: otherTenant } },
          { ...valid, sourceCitation: { ...valid.sourceCitation, originalOccurrenceId: customer.source.occurrenceId } },
          {
            ...valid,
            sourceCitation: {
              ...valid.sourceCitation,
              sourceDecisionRef: { ...valid.sourceCitation.sourceDecisionRef, tenantId: otherTenant },
            },
          },
          { outcome: 'UNAVAILABLE', reason: 'NOT_CURRENT_SOURCE_ORGANIZATION' },
        ];
        for (const response of responses) {
          const current = fixture('current', sourceCorrelation.recordKey, companyPage(), {
            ico: organizationIcoReply(),
            name: Response.json(response),
          });
          const failure = yield* projectSymmySourceCustomers(
            companyNameScope,
            query,
            current.admission,
            current.newRequestIdentifier,
          ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
          expect(Schema.is(SymmyUnavailableProblemSchema)(failure)).toBe(true);
          expect(current.requests).toHaveLength(2);
        }
      }),
  );
  it.effect('does not fall back to person fields when company name current Privacy denies or becomes unavailable', () =>
    Effect.gen(function* currentCompanyNamePrivacy() {
      const denied = OrganizationBusinessNameExportForbiddenProblemSchema.make({
        detail: 'Exact current name policy denies',
        status: 403,
        title: 'Forbidden',
        type: 'https://fixture.test/name-denied',
      });
      const unavailable = OrganizationBusinessNameExportUnavailableProblemSchema.make({
        detail: 'Current name authority unavailable',
        retryable: true,
        status: 503,
        title: 'Unavailable',
        type: 'https://fixture.test/name-unavailable',
      });
      for (const problem of [denied, unavailable]) {
        const current = fixture('current', sourceCorrelation.recordKey, companyPage(), {
          ico: organizationIcoReply(),
          name: Response.json(problem, {
            headers: { 'content-type': 'application/problem+json' },
            status: problem.status,
          }),
        });
        const failure = yield* projectSymmySourceCustomers(
          companyNameScope,
          query,
          current.admission,
          current.newRequestIdentifier,
        ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
        expect(
          problem.status === 403
            ? Schema.is(GatewayForbiddenProblemSchema)(failure)
            : Schema.is(SymmyUnavailableProblemSchema)(failure),
        ).toBe(true);
        expect(current.requests).toHaveLength(2);
      }
    }),
  );
  for (const mode of ['foreign_customer', 'foreign_customer_subject', 'party_unavailable'] as const) {
    it.effect(`fails closed for ${mode} before returning any retained personal data`, () =>
      Effect.gen(function* customerNegative() {
        const current = fixture(mode);
        const error = yield* projectSymmySourceCustomers(
          scope,
          query,
          current.admission,
          current.newRequestIdentifier,
        ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
        expect(Schema.is(SymmyUnavailableProblemSchema)(error)).toBe(true);
        expect(
          current.requests.some((request) => new URL(request.url).pathname.endsWith('/reads/customer-profile-ico')),
        ).toBe(false);
      }),
    );
  }
  it.effect('marks unconfigured Party fields unsupported without acquiring any Party assertion', () =>
    Effect.gen(function* noPartyExport() {
      const current = fixture();
      const selected = {
        ...scope,
        allowedOwnerOperations: scope.allowedOwnerOperations.filter(
          (operation) => operation.moduleId !== 'party.registry',
        ),
      };
      const result = yield* projectSymmySourceCustomers(
        selected,
        query,
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
      expect(result.customers[0]).not.toHaveProperty('party');
      expect(result.unsupported_fields).toContain('name');
      expect(result.unsupported_fields).toContain('contacts');
      expect(current.acquisitions.some(({ audience }) => audience === 'party-registry')).toBe(false);
    }),
  );
  it.effect(
    'projects the actual Price Group definition and explicit current owner Price page with fresh credentials',
    () =>
      Effect.gen(function* groupRead() {
        yield* TestClock.setTime(0);
        const current = fixture();
        const result = yield* projectSymmySourcePriceLists(
          pricedScope,
          query,
          current.admission,
          current.newRequestIdentifier,
        ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
        expect(result.price_lists[0]).toMatchObject({
          name: 'Native owner name',
          prices: { count: 0, prices: [] },
          source_record_id: sourceCorrelation.recordKey,
        });
        expect(result.count).toBe(1);
        const [first] = result.price_lists;
        expect(first).toBeDefined();
        expect(first?.priceGroupRef).toEqual(groupRef);
        const encoded = yield* Effect.fromNullishOr(first?.id).pipe(Effect.orDie);
        expect(
          yield* verifySymmySourceSelector(
            yield* decodeSymmySourceSelector(encoded),
            {
              ...scope,
              selectorKind: 'PRICE_GROUP',
            },
            sourceCorrelation.recordKey,
            groupRef.resourceId,
          ),
        ).toBe(sourceCorrelation.recordKey);
        expect(result.unsupported_fields).toEqual([]);
        expect(current.acquisitions).toEqual([
          { audience: 'price-group-catalog' },
          { audience: 'price-group-catalog' },
          { audience: 'pricing', legalEntityId },
        ]);
      }),
  );
  it.effect('returns a genuine empty source group page and reports unsupported Price mapping', () =>
    Effect.gen(function* absentGroups() {
      const current = fixture('empty_groups');
      const result = yield* projectSymmySourcePriceLists(
        scope,
        query,
        current.admission,
        current.newRequestIdentifier,
      ).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, withoutPrices),
        Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch),
      );
      expect(result).toMatchObject({ count: 0, price_lists: [], unsupported_fields: ['prices'] });
      expect(current.requests).toHaveLength(1);
    }),
  );
  it.effect('rejects absent route authority and changed release before provider HTTP', () =>
    Effect.gen(function* releaseAndAuthority() {
      const current = fixture();
      const forbidden = yield* projectSymmySourceProducts(
        { ...scope, allowedOwnerOperations: [] },
        query,
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.flip);
      expect(Schema.is(GatewayForbiddenProblemSchema)(forbidden)).toBe(true);
      const acquire = yield* Effect.fromNullishOr(current.admission.acquireOwnerAssertion).pipe(Effect.orDie);
      const changed = {
        ...current.admission,
        acquireOwnerAssertion: (target: Parameters<typeof acquire>[0]) =>
          acquire(target).pipe(Effect.map((assertion) => ({ ...assertion, compositionRevision: 'c'.repeat(64) }))),
      };
      const error = yield* acquireSymmyReadAssertion(changed, 'catalog').pipe(Effect.flip);
      expect(Schema.is(SymmyUnavailableProblemSchema)(error)).toBe(true);
      expect(current.requests).toHaveLength(0);
    }),
  );
  it.effect('rejects an unconfigured customer identity before owner access', () =>
    Effect.gen(function* unsupportedInputs() {
      const current = fixture();
      const { sourceEntityKind, ...unconfigured } = scope;
      expect(sourceEntityKind).toBe('CUSTOMER');
      const unsupported = yield* projectSymmySourceCustomers(
        unconfigured,
        query,
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.flip);
      expect(unsupported.status).toBe(422);
      expect(current.acquisitions).toHaveLength(0);
      expect(current.requests).toHaveLength(0);
    }),
  );
  it.effect('pages the customer source with offset and count and carries the owner total', () =>
    Effect.gen(function* customersPage() {
      const current = fixture();
      const result = yield* projectSymmySourceCustomers(
        scope,
        { limit: 2, offset: 0 },
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
      expect(result).toMatchObject({ contractVersion: 'INTERNAL_C14', count: 1, limit: 2, offset: 0 });
      expect(result).not.toHaveProperty('nextRecordId');
      const request = yield* Effect.fromNullishOr(current.requests[0]).pipe(Effect.orDie);
      expect(new URL(request.url).pathname.split('/').at(-1)).toBe('customer-profile-source-page');
      expect(yield* Effect.promise(() => request.clone().json())).toEqual({
        issuer: scope.issuerId,
        limit: 2,
        mappingRevision: scope.mappingVersion,
        namespace: scope.sourceNamespace,
        offset: 0,
        recordType: 'CUSTOMER',
        route: { id: routeId, revision: scope.routeRevision },
      });
      const defaults = fixture();
      const unpaged = yield* projectSymmySourceCustomers(
        scope,
        {},
        defaults.admission,
        defaults.newRequestIdentifier,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, defaults.fakeFetch));
      expect(unpaged).toMatchObject({ limit: 50, offset: 0 });
      const defaultRequest = yield* Effect.fromNullishOr(defaults.requests[0]).pipe(Effect.orDie);
      expect(yield* Effect.promise(() => defaultRequest.clone().json())).toMatchObject({ limit: 50, offset: 0 });
    }),
  );
  it.effect('rejects a customer owner total below the offset plus the page and an oversized page', () =>
    Effect.gen(function* customersInconsistentPage() {
      const short = fixture('short_count');
      const shortError = yield* projectSymmySourceCustomers(
        scope,
        { limit: 1, offset: 0 },
        short.admission,
        short.newRequestIdentifier,
      ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, short.fakeFetch));
      expect(Schema.is(SymmyUnavailableProblemSchema)(shortError)).toBe(true);
      const two = yield* Schema.decodeUnknownEffect(CustomerProfileSourceResponseSchema)({
        _tag: 'PAGE',
        items: [customer, { ...customer, source: { ...customer.source, recordId: 'customer-two' } }],
        nextCursor: null,
      });
      const oversized = fixture('current', sourceCorrelation.recordKey, two);
      const oversizedError = yield* projectSymmySourceCustomers(
        scope,
        { limit: 1, offset: 0 },
        oversized.admission,
        oversized.newRequestIdentifier,
      ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, oversized.fakeFetch));
      expect(Schema.is(SymmyUnavailableProblemSchema)(oversizedError)).toBe(true);
    }),
  );
  it.effect('searches the route customers first, then pages with the matched Parties and the owner total', () =>
    Effect.gen(function* customersSearch() {
      const current = fixture();
      const result = yield* projectSymmySourceCustomers(
        scope,
        { limit: 2, offset: 0, q: '  Ada   lovelace ' },
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
      expect(result).toMatchObject({ count: 1, limit: 2, offset: 0 });
      expect(current.requests.map((request) => new URL(request.url).pathname.split('/').at(-1))).toEqual([
        'customer-profile-source-parties',
        'source-party-search',
        'customer-profile-source-page',
        'source-profile-export',
        'customer-profile-ico',
      ]);
      const [parties, search, page] = current.requests;
      expect(yield* bodyOf(parties)).toMatchObject({ limit: 500 });
      expect(yield* bodyOf(search)).toEqual({
        candidates: [{ partyRef, sourceReference: partySourceReference }],
        includeOrganizationName: false,
        includePersonProfile: true,
        terms: ['Ada', 'lovelace'],
      });
      expect(yield* bodyOf(page)).toMatchObject({
        limit: 2,
        offset: 0,
        search: {
          terms: [
            { partyIds: [partyId], term: 'Ada' },
            { partyIds: [partyId], term: 'lovelace' },
          ],
        },
      });
      // A request without q never reads the candidates or searches Party.
      const plain = fixture();
      yield* projectSymmySourceCustomers(scope, {}, plain.admission, plain.newRequestIdentifier).pipe(
        Effect.provideService(FetchHttpClient.Fetch, plain.fakeFetch),
      );
      expect(plain.requests.map((request) => new URL(request.url).pathname.split('/').at(-1))).toEqual([
        'customer-profile-source-page',
        'source-profile-export',
        'customer-profile-ico',
      ]);
    }),
  );
  it.effect('searches only the fields the route may read and still pages by the customer key without candidates', () =>
    Effect.gen(function* customersSearchScopes() {
      const companyRead = fixture(
        'current',
        sourceCorrelation.recordKey,
        companyPage(),
        { ico: organizationIcoReply(), name: organizationNameReply() },
        companyNameScope,
      );
      yield* projectSymmySourceCustomers(
        companyNameScope,
        { q: 'engines' },
        companyRead.admission,
        companyRead.newRequestIdentifier,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, companyRead.fakeFetch));
      const search = yield* Effect.fromNullishOr(companyRead.requests[1]).pipe(Effect.orDie);
      expect(yield* Effect.promise(() => search.clone().json())).toMatchObject({
        includeOrganizationName: true,
        includePersonProfile: true,
        terms: ['engines'],
      });
      const none = fixture('no_customers');
      const empty = yield* projectSymmySourceCustomers(
        scope,
        { q: 'anything' },
        none.admission,
        none.newRequestIdentifier,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, none.fakeFetch));
      expect(empty.count).toBeGreaterThanOrEqual(0);
      expect(none.requests.map((request) => new URL(request.url).pathname.split('/').at(-1))).toEqual([
        'customer-profile-source-parties',
        'customer-profile-source-page',
        'source-profile-export',
        'customer-profile-ico',
      ]);
      const page = yield* Effect.fromNullishOr(none.requests[1]).pipe(Effect.orDie);
      expect(yield* Effect.promise(() => page.clone().json())).toMatchObject({
        search: { terms: [{ partyIds: [], term: 'anything' }] },
      });
    }),
  );
  it.effect('refuses a search the route may not make with filter_not_supported before any owner is called', () =>
    Effect.gen(function* customersSearchNotSupported() {
      for (const selected of [
        scopeWithout(scope, 'party.registry.api.source-profile-export'),
        scopeWithout(scope, 'party.registry.api.source-party-search'),
        scopeWithout(scope, 'commerce.customer-context.api.customer-profile-source-parties'),
      ]) {
        const current = fixture();
        const failure = yield* projectSymmySourceCustomers(
          selected,
          { q: 'ada' },
          current.admission,
          current.newRequestIdentifier,
        ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
        expect(failure).toMatchObject({ reason: 'filter_not_supported', status: 422 });
        expect(current.acquisitions).toHaveLength(0);
        expect(current.requests).toHaveLength(0);
      }
    }),
  );
  it.effect('refuses a search it cannot answer exactly with search_too_broad and never a partial answer', () =>
    Effect.gen(function* customersSearchTooBroad() {
      const manyTerms = Array.from({ length: 11 }, (_unused, index) => `term${index}`).join(' ');
      const terms = fixture();
      const tooManyTerms = yield* projectSymmySourceCustomers(
        scope,
        { q: manyTerms },
        terms.admission,
        terms.newRequestIdentifier,
      ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, terms.fakeFetch));
      expect(tooManyTerms).toMatchObject({ reason: 'search_too_broad', status: 422 });
      expect(terms.requests).toHaveLength(0);
      const many = fixture('many_customers');
      const tooManyCustomers = yield* projectSymmySourceCustomers(
        scope,
        { q: 'ada' },
        many.admission,
        many.newRequestIdentifier,
      ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, many.fakeFetch));
      expect(tooManyCustomers).toMatchObject({ reason: 'search_too_broad', status: 422 });
      expect(many.requests.map((request) => new URL(request.url).pathname.split('/').at(-1))).toEqual([
        'customer-profile-source-parties',
      ]);
      expect(JSON.stringify(tooManyCustomers)).not.toContain('ada');
    }),
  );
  it.effect(
    'fails closed when the Party owner answers a Party that is not a candidate or the wrong number of terms',
    () =>
      Effect.gen(function* customersSearchInconsistent() {
        for (const mode of ['foreign_search_match', 'short_search'] as const) {
          const current = fixture(mode);
          const failure = yield* projectSymmySourceCustomers(
            scope,
            { q: 'ada' },
            current.admission,
            current.newRequestIdentifier,
          ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
          expect(Schema.is(SymmyUnavailableProblemSchema)(failure), mode).toBe(true);
          expect(current.requests.some((request) => new URL(request.url).pathname.endsWith('/page'))).toBe(false);
        }
      }),
  );
  it.effect('refuses the customers read for a route that may not read the page entrypoint', () =>
    Effect.gen(function* customersPageNotAllowed() {
      const current = fixture();
      const failure = yield* projectSymmySourceCustomers(
        {
          ...scope,
          allowedOwnerOperations: scope.allowedOwnerOperations.filter(
            ({ entrypointKey }) => entrypointKey !== 'commerce.customer-context.api.customer-profile-source-page',
          ),
        },
        {},
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
      expect(Schema.is(GatewayForbiddenProblemSchema)(failure)).toBe(true);
      expect(current.requests).toHaveLength(0);
    }),
  );
  it.effect('reads only the owners of the selected customer parts', () =>
    Effect.gen(function* customerFieldSelection() {
      const personal = yield* Schema.decodeUnknownEffect(CustomerProfileSourceResponseSchema)({
        _tag: 'PAGE',
        items: [customer],
        nextCursor: null,
      });
      const all = yield* projectCustomerParts(undefined, scope, personal);
      expect(all.owners).toEqual(['customer-profile-source-page', 'source-profile-export', 'customer-profile-ico']);
      expect(all.customer).toHaveProperty('party');
      expect(all.customer).toHaveProperty('ico');
      for (const fields of [['id', 'sourceRecordId', 'partyRef', 'profile'], ['businessName']] as const) {
        const bare = yield* projectCustomerParts(fields, scope, personal);
        expect(bare.owners).toEqual(['customer-profile-source-page']);
        expect(bare.customer).not.toHaveProperty('party');
        expect(bare.customer).not.toHaveProperty('ico');
        expect(bare.customer).toMatchObject({ partyRef, source_record_id: customer.source.recordId });
      }
      const partyOnly = yield* projectCustomerParts(['party'], scope, personal);
      expect(partyOnly.owners).toEqual(['customer-profile-source-page', 'source-profile-export']);
      expect(partyOnly.customer).toHaveProperty('party');
      expect(partyOnly.customer).not.toHaveProperty('ico');
      const icoOnly = yield* projectCustomerParts(['ico'], scope, personal);
      expect(icoOnly.owners).toEqual(['customer-profile-source-page', 'customer-profile-ico']);
      expect(icoOnly.customer).toHaveProperty('ico');
      expect(icoOnly.customer).not.toHaveProperty('party');
      const organization = { ico: organizationIcoReply(), name: organizationNameReply() };
      const companyAll = yield* projectCustomerParts(undefined, companyNameScope, companyPage(), organization);
      expect(companyAll.owners).toEqual([
        'customer-profile-source-page',
        'organization-business-name-export',
        'organization-customer-profile-ico',
      ]);
      const nameOnly = yield* projectCustomerParts(['businessName'], companyNameScope, companyPage(), organization);
      expect(nameOnly.owners).toEqual(['customer-profile-source-page', 'organization-business-name-export']);
      expect(nameOnly.customer).toHaveProperty('business_name');
      expect(nameOnly.customer).not.toHaveProperty('ico');
      const companyIcoOnly = yield* projectCustomerParts(['ico'], companyNameScope, companyPage(), organization);
      expect(companyIcoOnly.owners).toEqual(['customer-profile-source-page', 'organization-customer-profile-ico']);
      expect(companyIcoOnly.customer).not.toHaveProperty('business_name');
      const companyParty = yield* projectCustomerParts(['party'], companyNameScope, companyPage(), organization);
      expect(companyParty.owners).toEqual(['customer-profile-source-page']);
    }),
  );
  it.effect(
    'exports source-sync Counterparty profiles without claiming personal or organization-business authority',
    () =>
      Effect.gen(function* sourceSyncCustomerParts() {
        const { icoAuthority: _classification, ...unclassified } = company;
        const sourceSync = yield* Schema.decodeUnknownEffect(CustomerProfileSourceItemSchema)({
          ...unclassified,
          sourceProcessingMode: 'SOURCE_SYNC',
        });
        const organization = yield* Schema.decodeUnknownEffect(SourceProfileExportResponseSchema.members[1])({
          ...partyExport,
          businessName: 'Synced Organization',
          firstName: null,
          lastName: null,
          partyType: 'ORGANIZATION',
        });
        const all = yield* projectCustomerParts(undefined, scope, companyPage(sourceSync), { party: organization });
        expect(all.owners).toEqual(['customer-profile-source-page', 'source-profile-export']);
        expect(yield* bodyOf(all.requests[1])).toEqual({
          parties: [{ partyRef: sourceSync.partyRef, sourceReference: sourceSync.partySourceReference }],
        });
        expect(all.customer?.party).toEqual(organization);
        expect(all.customer).not.toHaveProperty('ico');
        expect(all.customer).not.toHaveProperty('business_name');
        for (const fields of [['ico'], ['businessName'], ['id', 'profile']] as const) {
          const selected = yield* projectCustomerParts(fields, scope, companyPage(sourceSync));
          expect(selected.owners).toEqual(['customer-profile-source-page']);
          expect(selected.customer).not.toHaveProperty('party');
        }
        const withoutPermission = yield* projectCustomerParts(
          undefined,
          scopeWithout(scope, personalNameRead),
          companyPage(sourceSync),
        );
        expect(withoutPermission.owners).toEqual(['customer-profile-source-page']);
        expect(withoutPermission.customer).not.toHaveProperty('party');
        const unavailable = fixture('party_unavailable', sourceCorrelation.recordKey, companyPage(sourceSync));
        const failure = yield* projectSymmySourceCustomers(
          scope,
          {},
          unavailable.admission,
          unavailable.newRequestIdentifier,
        ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, unavailable.fakeFetch));
        expect(Schema.is(SymmyUnavailableProblemSchema)(failure)).toBe(true);
        expect(unavailable.requests.map((request) => new URL(request.url).pathname.split('/').at(-1))).toEqual([
          'customer-profile-source-page',
          'source-profile-export',
        ]);
      }),
  );
  it.effect('requests and exports source-owned addresses only for an explicit selected source-sync view', () =>
    Effect.gen(function* selectedSourceAddresses() {
      const { icoAuthority: _classification, ...unclassified } = company;
      const { kind: _kind, ...nativeProfileRef } = companyProfileRef;
      const addresses = [
        {
          label: 'Source address',
          lifecycle: 'ACTIVE',
          origin: {
            kind: 'COMMERCE_ONLY',
            postalAddress: { addressLine1: 'Source 1', city: 'Test City', countryCode: 'CZ', postalCode: '11000' },
          },
          profile: {
            counterpartyRef: { ...partyRef, resourceType: 'party.registry.counterparty' },
            kind: 'COUNTERPARTY',
            profileRef: nativeProfileRef,
          },
          purposes: ['BILLING', 'DELIVERY'],
          revision: 1,
          savedAddressRef: {
            moduleId: 'commerce.customer-context',
            resourceId: productId,
            resourceType: 'commerce.customer-context.saved-address',
            tenantId,
          },
        },
      ];
      const item = yield* Schema.decodeUnknownEffect(CustomerProfileSourceItemSchema)({
        ...unclassified,
        sourceAddresses: addresses,
        sourceProcessingMode: 'SOURCE_SYNC',
      });
      const current = fixture('current', sourceCorrelation.recordKey, companyPage(item));
      const result = yield* projectSymmySourceCustomers(
        scope,
        { fields: ['addresses'] },
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
      expect(result.customers[0]?.addresses).toEqual(addresses);
      expect(result.customers[0]).not.toHaveProperty('party');
      expect(result.unsupported_fields).not.toContain('addresses');
      expect(current.requests).toHaveLength(1);
      expect(yield* bodyOf(current.requests[0])).toMatchObject({ includeSourceAddresses: true });
      const unselected = yield* projectCustomerParts(undefined, scope, companyPage(item));
      expect(unselected.customer).not.toHaveProperty('addresses');
      const ordinary = yield* Schema.decodeUnknownEffect(CustomerProfileSourceItemSchema)({
        ...company,
        sourceAddresses: addresses,
      });
      const notSourceSync = yield* projectCustomerParts(['addresses'], scope, companyPage(ordinary));
      expect(notSourceSync.customer).not.toHaveProperty('addresses');
    }),
  );
  it.effect('pages Catalog products with offset, count and q and carries the owner total', () =>
    Effect.gen(function* productsPage() {
      const current = fixture();
      const result = yield* projectSymmySourceProducts(
        scope,
        { limit: 2, offset: 0, q: 'native' },
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
      expect(result).toMatchObject({ contractVersion: 'INTERNAL_C14', count: 1, limit: 2, offset: 0 });
      expect(result).not.toHaveProperty('nextRecordId');
      const request = yield* Effect.fromNullishOr(current.requests[0]).pipe(Effect.orDie);
      expect(yield* Effect.promise(() => request.clone().json())).toEqual({
        issuerId: scope.issuerId,
        limit: 2,
        offset: 0,
        recordNamespace: scope.sourceNamespace,
        routeScope: routeId,
        search: 'native',
      });
      const defaults = fixture();
      const unpaged = yield* projectSymmySourceProducts(
        { ...scope },
        {},
        defaults.admission,
        defaults.newRequestIdentifier,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, defaults.fakeFetch));
      expect(unpaged).toMatchObject({ limit: 50, offset: 0 });
      const defaultRequest = yield* Effect.fromNullishOr(defaults.requests[0]).pipe(Effect.orDie);
      expect(yield* Effect.promise(() => defaultRequest.clone().json())).toEqual({
        issuerId: scope.issuerId,
        limit: 50,
        offset: 0,
        recordNamespace: scope.sourceNamespace,
        routeScope: routeId,
      });
    }),
  );
  it.effect('rejects an owner total below the offset plus the page as unavailable', () =>
    Effect.gen(function* productsShortCount() {
      const current = fixture('short_count');
      const error = yield* projectSymmySourceProducts(
        scope,
        { limit: 1, offset: 0 },
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch));
      expect(Schema.is(SymmyUnavailableProblemSchema)(error)).toBe(true);
    }),
  );
  it.effect('rejects an unconfigured Price source before a requested Price page can look empty', () =>
    Effect.gen(function* unsupportedPricePage() {
      const current = fixture();
      const requested = yield* Schema.decodeUnknownEffect(SymmyInternalReadQuerySchema)({ priceLimit: '1' });
      const unsupported = yield* projectSymmySourcePriceLists(
        scope,
        requested,
        current.admission,
        current.newRequestIdentifier,
      ).pipe(Effect.flip, Effect.provideService(ConfigProvider.ConfigProvider, withoutPrices));
      expect(unsupported.status).toBe(422);
      expect(current.acquisitions).toHaveLength(0);
    }),
  );
  it.effect('rejects a Price Group from another source code before reading its native definition', () =>
    Effect.gen(function* mismatchedGroupSource() {
      const current = fixture();
      const selected = yield* Schema.decodeUnknownEffect(SymmyInternalReadQuerySchema)({
        code: 'another-source-code',
        limit: '1',
      });
      const error = yield* projectSymmySourcePriceLists(
        scope,
        selected,
        current.admission,
        current.newRequestIdentifier,
      ).pipe(
        Effect.flip,
        Effect.provideService(ConfigProvider.ConfigProvider, withoutPrices),
        Effect.provideService(FetchHttpClient.Fetch, current.fakeFetch),
      );
      expect(Schema.is(SymmyUnavailableProblemSchema)(error)).toBe(true);
      expect(current.requests).toHaveLength(1);
      expect(current.acquisitions).toHaveLength(1);
    }),
  );
});
