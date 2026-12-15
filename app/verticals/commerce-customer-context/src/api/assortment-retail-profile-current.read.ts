import {
  defineRead,
  defineTenantModuleEntrypoint,
  readVerifiedGatewayActor,
  ReadPermissionDenied,
} from '@app/core-runtime';
import type { OperationalScope, ReadHandlerContext } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { readVerifiedGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import {
  AssortmentRetailProfileCurrentRequestSchema,
  AssortmentRetailProfileCurrentResponseSchema,
} from '@app/commerce-customer-context-contracts/assortment-retail-profile-current';
import type {
  AssortmentRetailProfileCurrentRequest,
  AssortmentRetailProfileCurrentResponse,
} from '@app/commerce-customer-context-contracts/assortment-retail-profile-current';
import { DateTime, Effect } from 'effect';
import { profileServicesForVerifiedScope } from '../profile-service-factory.ts';
import type { MarketSubjectRestrictionsCurrentServices } from './market-subject-restrictions-current.read.ts';

const moduleKey = 'commerce.customer-context';
const readKey = 'commerce.customer-context.api.assortment-retail-profile-current';
const notCurrent = { status: 'NOT_CURRENT' } as const;

export const currentRetailProfile = Effect.fn('Commerce.currentRetailProfile')(function* currentRetailProfile(
  input: AssortmentRetailProfileCurrentRequest,
  scope: Pick<OperationalScope, 'tenantId' | 'legalEntityId'>,
  services: MarketSubjectRestrictionsCurrentServices,
) {
  const { profileId, sellingLegalEntityId, tenantId } = input;
  if (tenantId !== scope.tenantId || sellingLegalEntityId !== scope.legalEntityId) {
    return notCurrent;
  }
  const result = yield* services.readRestrictionProfile({
    subject: {
      kind: 'RETAIL_PROFILE',
      profileRef: {
        moduleId: moduleKey,
        resourceId: profileId,
        resourceType: 'commerce.customer-context.retail-customer-profile',
        tenantId,
      },
    },
  });
  if (result.outcome !== 'PROFILE_AVAILABLE') {
    return notCurrent;
  }
  const { counterpartyResourceId, profileRef, revision, sellerRef, state } = result.observation;
  if (
    state !== 'ACTIVE' ||
    counterpartyResourceId !== undefined ||
    profileRef.resourceType !== 'commerce.customer-context.retail-customer-profile' ||
    profileRef.resourceId !== profileId ||
    profileRef.tenantId !== tenantId ||
    sellerRef.tenantId !== tenantId ||
    sellerRef.resourceId !== sellingLegalEntityId ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  ) {
    return notCurrent;
  }
  return {
    observedAt: yield* DateTime.now,
    profileId,
    revision,
    sellingLegalEntityId,
    status: 'CURRENT',
    tenantId,
  } as const satisfies AssortmentRetailProfileCurrentResponse;
});

export const readAssortmentRetailProfileCurrent = Effect.fn('Commerce.readAssortmentRetailProfileCurrent')(
  function* readAssortmentRetailProfileCurrent(
    input: AssortmentRetailProfileCurrentRequest,
    { scope, services }: Pick<ReadHandlerContext<MarketSubjectRestrictionsCurrentServices>, 'scope' | 'services'>,
  ) {
    if (
      readVerifiedGatewayActor(scope)?.appId !== 'assortment' ||
      readVerifiedGatewayWorkload(scope) !== undefined ||
      scope.authMethod !== 'session' ||
      scope.authenticationNamespaceId !== STAFF_AUTHENTICATION_NAMESPACE_ID
    ) {
      return yield* new ReadPermissionDenied({
        code: 'read_permission_denied',
        reason: 'Only Assortment relaying a seller staff session may verify a Retail DENY target',
      });
    }
    const result = yield* currentRetailProfile(input, scope, services);
    return { evidence: { resultCount: result.status === 'CURRENT' ? 1 : 0 }, result };
  },
);

export const assortmentRetailProfileCurrentRead = defineRead(
  {
    accessActor: {
      callers: ['assortment'],
      reason: 'Assortment verifies the seller staff Retail DENY target against its current owner profile.',
      subject: 'rights',
    },
    accessDeclaration: {
      key: 'commerce.customer-context.assortment-retail-profile-current.read',
      kind: 'read',
      modes: ['run'],
      placement: { group: 'customer-profiles', level: 'extended' },
      risk: 'sensitive',
      selectors: [],
    },
    accessKind: 'detail',
    entrypoint: defineTenantModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'protected' },
      entrypointKey: readKey,
      moduleKey,
      role: 'api',
    }),
    evidencePolicy: { captureMode: 'metadata_only', policyKey: `${readKey}.evidence.v1` },
    inputSchema: AssortmentRetailProfileCurrentRequestSchema,
    legalEntityScope: 'required',
    owningModuleKey: moduleKey,
    policies: [],
    readKey,
    resultSchema: AssortmentRetailProfileCurrentResponseSchema,
    schemaVersion: '1',
  },
  readAssortmentRetailProfileCurrent,
  (transaction, scope) =>
    profileServicesForVerifiedScope(transaction, scope).pipe(
      Effect.map(
        ({ marketSubjectRestrictionsCurrent }): MarketSubjectRestrictionsCurrentServices =>
          marketSubjectRestrictionsCurrent,
      ),
    ),
);
