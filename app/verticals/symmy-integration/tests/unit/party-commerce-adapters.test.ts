import { CreateCounterpartyPurchasingProfileResultSchema } from '@app/commerce-customer-context/actions/create-counterparty-purchasing-profile';
import {
  CreateCounterpartyPurchasingProfilesBulkPayloadSchema,
  CreateCounterpartyPurchasingProfilesBulkResultSchema,
} from '@app/commerce-customer-context/actions/create-counterparty-purchasing-profiles-bulk';
import {
  EnsureRetailCustomerProfilesBulkPayloadSchema,
  EnsureRetailCustomerProfilesBulkResultSchema,
} from '@app/commerce-customer-context/actions/ensure-retail-customer-profiles-bulk';
import { CreateCounterpartyPurchasingProfilePayloadSchema } from '@app/commerce-customer-context/api/create-counterparty-purchasing-profile-action';
import {
  CreatePartiesBulkPayloadSchema,
  CreatePartiesBulkResultSchema,
} from '@app/party-registry/actions/create-parties-bulk';
import {
  OnboardCounterpartyCustomersBulkPayloadSchema,
  OnboardCounterpartyCustomersBulkResultSchema,
} from '@app/party-registry/actions/onboard-counterparty-customers-bulk';
import {
  ImportBuyerVatStatusPayloadSchema,
  ImportBuyerVatStatusResultSchema,
} from '@app/tax/actions/import-buyer-vat-status';
import { AssignCounterpartyPriceGroupResultSchema } from '@app/commerce-customer-context/actions/assign-counterparty-price-group';
import { UpdateCustomerGroupResultSchema } from '@app/commerce-customer-context/actions/update-customer-group';
import { AddSavedAddressPayloadSchema } from '@app/commerce-customer-context/api/add-saved-address-action';
import {
  ApplyCustomerGroupMembershipSourceActionConflictProblemSchema,
  ApplyCustomerGroupMembershipSourceActionForbiddenProblemSchema,
  ApplyCustomerGroupMembershipSourcePayloadSchema,
} from '@app/commerce-customer-context/api/apply-customer-group-membership-source-action';
import {
  AssignCounterpartyPriceGroupActionForbiddenProblemSchema,
  AssignCounterpartyPriceGroupPayloadSchema,
} from '@app/commerce-customer-context/api/assign-counterparty-price-group-action';
import {
  AssignCustomerPriceGroupActionForbiddenProblemSchema,
  AssignCustomerPriceGroupPayloadSchema,
} from '@app/commerce-customer-context/api/assign-customer-price-group-action';
import { ChangeOrganizationCustomerProfileIcoActionIneligibleProblemSchema } from '@app/commerce-customer-context/api/change-organization-customer-profile-ico-action';
import { OrganizationCustomerProfileIcoForbiddenProblemSchema } from '@app/commerce-customer-context/api/organization-customer-profile-ico';
import {
  ChangeOrganizationCustomerProfileIcoPayloadSchema,
  ChangeOrganizationCustomerProfileIcoResultSchema,
  OrganizationCustomerProfileIcoRequestSchema,
  OrganizationCustomerProfileIcoResponseSchema,
} from '@app/commerce-customer-context/domain/organization-profile-ico';
import {
  CustomerGroupDefinitionSourceRequestSchema,
  CustomerGroupDefinitionSourceResponseSchema,
  CustomerGroupDefinitionSourceUnavailableProblemSchema,
} from '@app/commerce-customer-context/api/customer-group-definition-source';
import {
  CustomerGroupMembershipSourceReceiptRequestSchema,
  CustomerGroupMembershipSourceReceiptResponseSchema,
} from '@app/commerce-customer-context/api/customer-group-membership-source-receipt';
import { ApplyCustomerGroupMembershipSourceResultSchema } from '@app/commerce-customer-context/actions/apply-customer-group-membership-source';
import {
  OrganizationBusinessSourceStatement,
  OrganizationBusinessCounterpartyContextReason,
  OrganizationBusinessCustomerRoleReason,
  OrganizationBusinessOnboardTemplateProjectionVersion,
  OrganizationRecordFactsRequestSchema,
  OrganizationRecordFactsResponseSchema,
  OrganizationSourceNameOwnershipSchema,
} from '@app/party-registry/apis/organization-record-facts';
import {
  UpdateCustomerGroupActionIneligibleProblemSchema,
  UpdateCustomerGroupPayloadSchema,
} from '@app/commerce-customer-context/api/update-customer-group-action';
import {
  CustomerProfileSourceRequestSchema,
  CustomerProfileSourceResponseSchema,
  CustomerProfileSourceForbiddenProblemSchema,
  CustomerProfileSourceUnavailableProblemSchema,
} from '@app/commerce-customer-context/api/customer-profile-source';
import {
  SavedAddressSourceReceiptRequestSchema,
  SavedAddressSourceReceiptResponseSchema,
} from '@app/commerce-customer-context/api/saved-address-source-receipt';
import { AddSavedAddressResultSchema } from '@app/commerce-customer-context/actions/add-saved-address';
import { PartyRefSchema } from '@app/party-registry/resources/party';
import { EnsureRetailCustomerProfileResultSchema } from '@app/commerce-customer-context/actions/ensure-retail-customer-profile';
import { EnsureRetailCustomerProfilePayloadSchema } from '@app/commerce-customer-context/api/ensure-retail-customer-profile-action';
import {
  SourceProcessingEligibilityRequestSchema,
  SourceProcessingEligibilityResponseSchema,
} from '@app/privacy-contracts/source-processing-eligibility';
import {
  CustomerPriceGroupAssignmentReceiptForbiddenProblemSchema,
  CustomerPriceGroupAssignmentReceiptRequestSchema,
  CustomerPriceGroupAssignmentReceiptResponseSchema,
} from '@app/commerce-customer-context/api/customer-price-group-assignment-receipt';
import { AssignCustomerPriceGroupResultSchema } from '@app/commerce-customer-context/actions/assign-customer-price-group';
import {
  AddContactPointPayloadSchema,
  AddContactPointResultSchema,
  CreatePartyPayloadSchema,
  CreatePartyResultSchema,
  CounterpartyCustomerOnboardPayloadSchema,
  CounterpartyCustomerOnboardResultSchema,
  EndContactPointPayloadSchema,
  EndContactPointResultSchema,
  PartyCommandAlreadyCommittedProblemSchema,
  PartyCommandCommitIndeterminateProblemSchema,
  PartyCommandForbiddenProblemSchema,
  PartyCommandConflictProblemSchema,
  UpdatePartyPayloadSchema,
  UpdatePartyResultSchema,
  PartyCommandUnavailableProblemSchema,
  PartyCommandUnprocessableProblemSchema,
} from '@app/party-registry/api';
import {
  PartySourceEffectReceiptRequestSchema,
  PartySourceEffectReceiptResponseSchema,
  PartySourceEffectReceiptForbiddenProblemSchema,
} from '@app/party-registry/apis/party-source-effect-receipt';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { registerSystemWorkload } from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime';
import { internalWorkloadPrincipalId } from '@app/core-runtime/auth/module-credentials';
import { systemPrincipalContextResolverFromRepository } from '../../../../packages/core-runtime/src/auth/system-principal-context.ts';
import {
  GatewayContextResponseSchema,
  GatewayDelegatedContextRequestSchema,
  GatewayRegisteredWorkloadSubjectSchema,
  shellGatewayContextContract,
} from '@app/shared-contracts';
import { makeProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { ImportSymmyRulePayloadSchema, ImportSymmyRuleResultSchema } from '@app/assortment/actions/import-symmy-rule';
import { NodeCrypto } from '@effect/platform-node';
import { ConfigProvider, Effect, Match, Option, Result, Schema, Struct } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { assert, describe, expect, it } from 'effect-rstest';

import { holdTestModuleCredentials } from '../../../../packages/core-runtime/tests/support/module-credentials.ts';

import {
  SymmyPartyCommerceOwnerReceiptSchema,
  SymmyPartyCommerceIntentSchema,
} from '../../shared/domain/symmy-party-commerce-intents.ts';
import { SymmyPinnedJobPlanSchema, SymmyPinnedEffectSchema } from '../../shared/domain/symmy-job-execution.ts';
import { AdmitSymmySyncResultSchema } from '../../shared/actions/admit-symmy-sync.ts';
import { SymmyEffectAdapters } from '../../src/services/symmy-effect-adapters.service.ts';
import type {
  SymmyBulkOwnerAnswer,
  SymmyBulkOwnerCallInput,
  SymmyEffectAdapterInput,
} from '../../src/services/symmy-effect-adapters.service.ts';
import {
  executeSymmySyncAdmission,
  SymmySyncOriginalInvocationFacts,
} from '../../src/services/symmy-sync-execution.service.ts';
import {
  makeSymmyPartyCommerceAdapters,
  prepareSymmyPartyCommerceRequestHash,
} from '../../src/services/symmy-party-commerce-adapters.ts';
import {
  SymmyPolicyFixtureAdapters,
  SymmyPolicyFixtureAdaptersLive,
} from '../../src/services/symmy-policy-fixture-adapters.ts';
import {
  isRetryableOwnerFailure,
  isUncommittedOwnerAnswer,
  symmyJobWorkerUnavailable,
} from '../../src/services/symmy-job-worker-error.ts';
import { symmyJobRetryPolicy } from '../../src/services/symmy-worker-identity.service.ts';
import { symmyIntegrationRegistration } from '../../vertical.registration.ts';
import {
  symmyWorkerClaimFor,
  symmyWorkerCompositionRevision,
  withSymmyWorkerClaim,
} from '../support/symmy-worker-claim.fixture.ts';

const executorPrincipalId = '10000000-0000-4000-8000-000000000008';
const fixtureAuthContextRef = 'job:integration.symmy.execute-symmy-job:run:10000000-0000-4000-8000-000000000010';
const invocationId = '10000000-0000-4000-8000-000000000009';

/**
 * The owner deployments Symmy reaches, as native HTTP peers behind the actual generated owner clients and
 * the actual delegated Shell gateway client. Each peer reads the schema-valid request it was sent and
 * answers with the schema-valid response or problem the test scripts for it.
 */
type OwnerReply = () => Response;
interface RoutedOwnerEndpoint {
  readonly path: string;
  readonly receive: (request: Request, text: string) => Option.Option<OwnerReply>;
  readonly reset: () => void;
  readonly sent: readonly Request[];
  readonly write: boolean;
}
const problemReply =
  <Problem extends { readonly status: number }, Encoded>(
    schema: Schema.Codec<Problem, Encoded>,
    problem: Problem,
  ): OwnerReply =>
  () =>
    Response.json(Schema.encodeSync(schema)(problem), {
      headers: { 'content-type': 'application/problem+json' },
      status: problem.status,
    });
const ownerEndpoint = <Body, BodyEncoded, Success, SuccessEncoded>(
  path: string,
  schemas: {
    readonly body: Schema.Codec<Body, BodyEncoded>;
    readonly success: Schema.Codec<Success, SuccessEncoded>;
    readonly write: boolean;
  },
) => {
  const bodies: Body[] = [];
  const sent: Request[] = [];
  const queued: OwnerReply[] = [];
  let fallback = Option.none<(body: Body) => OwnerReply>();
  const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(schemas.body));
  const encodeSuccess = Schema.encodeSync(schemas.success);
  const succeeding =
    (value: () => Success): OwnerReply =>
    () =>
      Response.json(encodeSuccess(value()));
  /** A reply queued once answers first; otherwise the standing reply is chosen for this request. */
  const replyTo = (body: Body) =>
    Option.orElse(Option.fromNullishOr(queued.shift()), () => fallback.pipe(Option.map((select) => select(body))));
  const endpoint = {
    /** Answers every later request with the owner's response computed when the request arrives. */
    answer: (value: () => Success) => {
      fallback = Option.some(() => succeeding(value));
    },
    /** Answers every later request with the reply its decoded request selects, whatever order requests arrive in. */
    answerBy: (select: (body: Body) => OwnerReply) => {
      fallback = Option.some(select);
    },
    bodies,
    fail: <Problem extends { readonly status: number }, Encoded>(
      schema: Schema.Codec<Problem, Encoded>,
      problem: Problem,
    ) => {
      fallback = Option.some(() => problemReply(schema, problem));
    },
    failOnce: <Problem extends { readonly status: number }, Encoded>(
      schema: Schema.Codec<Problem, Encoded>,
      problem: Problem,
    ) => {
      queued.push(problemReply(schema, problem));
      return endpoint;
    },
    path,
    /** Records the schema-valid request; an undecodable one gets no scripted reply. */
    receive: (request: Request, text: string) => {
      sent.push(request);
      return Option.flatMap(decodeBody(text), (body) => {
        bodies.push(body);
        return replyTo(body);
      });
    },
    reset: () => {
      bodies.length = 0;
      sent.length = 0;
      queued.length = 0;
      fallback = Option.none();
    },
    sent,
    succeed: (value: Success) => {
      fallback = Option.some(() => succeeding(() => value));
    },
    /** The owner's success response to one request, for `answerBy`. */
    succeedOnce: (value: Success) => {
      queued.push(succeeding(() => value));
      return endpoint;
    },
    success: (value: Success): OwnerReply => succeeding(() => value),
    write: schemas.write,
  };
  return endpoint;
};
const owners = {
  addContact: ownerEndpoint('/party-registry/actions/add-contact-point', {
    body: AddContactPointPayloadSchema,
    success: AddContactPointResultSchema,
    write: true,
  }),
  address: ownerEndpoint('/commerce-customer-context/actions/add-saved-address', {
    body: AddSavedAddressPayloadSchema,
    success: AddSavedAddressResultSchema,
    write: true,
  }),
  addressReceipt: ownerEndpoint('/reads/saved-address-source-receipt', {
    body: SavedAddressSourceReceiptRequestSchema,
    success: SavedAddressSourceReceiptResponseSchema,
    write: false,
  }),
  assignment: ownerEndpoint('/commerce-customer-context/actions/assign-customer-price-group', {
    body: AssignCustomerPriceGroupPayloadSchema,
    success: AssignCustomerPriceGroupResultSchema,
    write: true,
  }),
  assignmentReceipt: ownerEndpoint('/reads/customer-price-group-assignment-receipt', {
    body: CustomerPriceGroupAssignmentReceiptRequestSchema,
    success: CustomerPriceGroupAssignmentReceiptResponseSchema,
    write: false,
  }),
  assortmentRule: ownerEndpoint('/assortment/actions/import-symmy-rule', {
    body: ImportSymmyRulePayloadSchema,
    success: ImportSymmyRuleResultSchema,
    write: true,
  }),
  bulkCreate: ownerEndpoint('/party-registry/actions/create-parties-bulk', {
    body: CreatePartiesBulkPayloadSchema,
    success: CreatePartiesBulkResultSchema,
    write: true,
  }),
  bulkOnboard: ownerEndpoint('/party-registry/actions/onboard-counterparty-customers-bulk', {
    body: OnboardCounterpartyCustomersBulkPayloadSchema,
    success: OnboardCounterpartyCustomersBulkResultSchema,
    write: true,
  }),
  bulkProfile: ownerEndpoint('/commerce-customer-context/actions/create-counterparty-purchasing-profiles-bulk', {
    body: CreateCounterpartyPurchasingProfilesBulkPayloadSchema,
    success: CreateCounterpartyPurchasingProfilesBulkResultSchema,
    write: true,
  }),
  bulkRetail: ownerEndpoint('/commerce-customer-context/actions/ensure-retail-customer-profiles-bulk', {
    body: EnsureRetailCustomerProfilesBulkPayloadSchema,
    success: EnsureRetailCustomerProfilesBulkResultSchema,
    write: true,
  }),
  buyerVat: ownerEndpoint('/tax/actions/import-buyer-vat-status', {
    body: ImportBuyerVatStatusPayloadSchema,
    success: ImportBuyerVatStatusResultSchema,
    write: true,
  }),
  counterpartyAssignment: ownerEndpoint('/commerce-customer-context/actions/assign-counterparty-price-group', {
    body: AssignCounterpartyPriceGroupPayloadSchema,
    success: AssignCounterpartyPriceGroupResultSchema,
    write: true,
  }),
  counterpartyProfile: ownerEndpoint('/commerce-customer-context/actions/create-counterparty-purchasing-profile', {
    body: CreateCounterpartyPurchasingProfilePayloadSchema,
    success: CreateCounterpartyPurchasingProfileResultSchema,
    write: true,
  }),
  create: ownerEndpoint('/party-registry/actions/create-party', {
    body: CreatePartyPayloadSchema,
    success: CreatePartyResultSchema,
    write: true,
  }),
  endContact: ownerEndpoint('/party-registry/actions/end-contact-point', {
    body: EndContactPointPayloadSchema,
    success: EndContactPointResultSchema,
    write: true,
  }),
  groupDefinition: ownerEndpoint('/reads/customer-group-definition-source', {
    body: CustomerGroupDefinitionSourceRequestSchema,
    success: CustomerGroupDefinitionSourceResponseSchema,
    write: false,
  }),
  membership: ownerEndpoint('/commerce-customer-context/actions/apply-customer-group-membership-source', {
    body: ApplyCustomerGroupMembershipSourcePayloadSchema,
    success: ApplyCustomerGroupMembershipSourceResultSchema,
    write: true,
  }),
  membershipReceipt: ownerEndpoint('/reads/customer-group-membership-source-receipt', {
    body: CustomerGroupMembershipSourceReceiptRequestSchema,
    success: CustomerGroupMembershipSourceReceiptResponseSchema,
    write: false,
  }),
  onboard: ownerEndpoint('/party-registry/actions/counterparty-customer-onboard', {
    body: CounterpartyCustomerOnboardPayloadSchema,
    success: CounterpartyCustomerOnboardResultSchema,
    write: true,
  }),
  organizationFacts: ownerEndpoint('/reads/organization-record-facts', {
    body: OrganizationRecordFactsRequestSchema,
    success: OrganizationRecordFactsResponseSchema,
    write: false,
  }),
  organizationIco: ownerEndpoint('/commerce-customer-context/actions/change-organization-customer-profile-ico', {
    body: ChangeOrganizationCustomerProfileIcoPayloadSchema,
    success: ChangeOrganizationCustomerProfileIcoResultSchema,
    write: true,
  }),
  organizationIcoRead: ownerEndpoint('/reads/organization-customer-profile-ico', {
    body: OrganizationCustomerProfileIcoRequestSchema,
    success: OrganizationCustomerProfileIcoResponseSchema,
    write: false,
  }),
  privacy: ownerEndpoint('/reads/source-processing-eligibility', {
    body: SourceProcessingEligibilityRequestSchema,
    success: SourceProcessingEligibilityResponseSchema,
    write: false,
  }),
  profileReceipt: ownerEndpoint('/reads/customer-profile-source', {
    body: CustomerProfileSourceRequestSchema,
    success: CustomerProfileSourceResponseSchema,
    write: false,
  }),
  receipt: ownerEndpoint('/reads/party-source-effect-receipt', {
    body: PartySourceEffectReceiptRequestSchema,
    success: PartySourceEffectReceiptResponseSchema,
    write: false,
  }),
  retail: ownerEndpoint('/commerce-customer-context/actions/ensure-retail-customer-profile', {
    body: EnsureRetailCustomerProfilePayloadSchema,
    success: EnsureRetailCustomerProfileResultSchema,
    write: true,
  }),
  updateGroup: ownerEndpoint('/commerce-customer-context/actions/update-customer-group', {
    body: UpdateCustomerGroupPayloadSchema,
    success: UpdateCustomerGroupResultSchema,
    write: true,
  }),
  updateParty: ownerEndpoint('/party-registry/actions/update-party', {
    body: UpdatePartyPayloadSchema,
    success: UpdatePartyResultSchema,
    write: true,
  }),
};
const routedOwners: readonly RoutedOwnerEndpoint[] = Object.values(owners);
interface PeerState {
  /** Whether Core records the succeeded invocation once an owner write is acknowledged. */
  exposeCommittedAckFact: boolean;
  fact: {
    actionInvocationId: string;
    sourceEffectOutcome?: 'changed' | 'unchanged' | 'rejected';
    status: string;
  } | null;
  factReads: number;
  readonly gateway: (typeof GatewayDelegatedContextRequestSchema.Type)[];
  readonly hashes: { authContextRef: string; hash: string }[];
  readonly order: string[];
  selectedExecutor: {
    readonly context: TrustedPrincipalContext;
    readonly declarationKey: string;
  } | null;
  /** Requests no owner peer was scripted to answer; every test ends with none. */
  readonly unrouted: string[];
}
const peer: PeerState & typeof owners = {
  ...owners,
  exposeCommittedAckFact: true,
  fact: null,
  factReads: 0,
  gateway: [],
  hashes: [],
  order: [],
  selectedExecutor: null,
  unrouted: [],
};
const decodeGatewayRequest = Schema.decodeUnknownSync(Schema.fromJsonString(GatewayDelegatedContextRequestSchema));
const encodeGatewayResponse = Schema.encodeUnknownSync(GatewayContextResponseSchema);
/** The Shell issuer: a fresh operation-bound credential, plus original-invocation metadata only Core can prove. */
const issueDelegatedContext = (text: string) => {
  const request = decodeGatewayRequest(text);
  peer.gateway.push(request);
  const selected =
    'declarationKey' in request.subject && peer.selectedExecutor?.declarationKey === request.subject.declarationKey
      ? peer.selectedExecutor.context
      : undefined;
  const recovery = Match.value(request.subject).pipe(
    Match.tag('RegisteredRecovery', (subject) =>
      peer.fact === null
        ? {}
        : {
            recovery: {
              originalActionInvocationId: peer.fact.actionInvocationId,
              originalActionKey: subject.originalActionKey,
              originalAuthContextRef: fixtureAuthContextRef,
              originalIdempotencyKey: subject.originalIdempotencyKey,
              originalPrincipalId: subject.originalPrincipalId,
              originalRequestHash: subject.originalRequestHash,
              requestHash: subject.requestHash,
            },
          },
    ),
    Match.orElse(() => ({})),
  );
  return Response.json(
    encodeGatewayResponse({
      apiBaseUrl: `/${request.audience}-api`,
      compositionRevision: request.compositionRevision,
      expiresAt: 1_700_000_300,
      machineContext: {
        authContextRef: selected?.authContextRef ?? fixtureAuthContextRef,
        bindingIncarnation: '10000000-0000-4000-8000-000000000007',
        principalId: selected?.principalId ?? executorPrincipalId,
      },
      token: `internal-attempt-${peer.gateway.length}`,
      ...recovery,
    }),
  );
};
const answerPeer = (request: Request, text: string): Response => {
  const { pathname } = new URL(request.url);
  if (pathname === shellGatewayContextContract.issueDelegatedGatewayContextPath) {
    return issueDelegatedContext(text);
  }
  const endpoint = routedOwners.find((candidate) => pathname.endsWith(candidate.path));
  const reply = endpoint === undefined ? Option.none() : endpoint.receive(request, text);
  if (endpoint === undefined || Option.isNone(reply)) {
    peer.unrouted.push(pathname);
    return Response.json(
      { detail: `No scripted owner response for ${pathname}`, status: 500, title: 'Internal', type: 'about:blank' },
      { headers: { 'content-type': 'application/problem+json' }, status: 500 },
    );
  }
  const response = reply.value();
  // Published owner successes model the native Core commit separately from their DTO; production reads real facts.
  if (endpoint.write && response.ok && peer.exposeCommittedAckFact && peer.fact === null) {
    peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
  }
  return response;
};
const fetchPeer: typeof globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  return request
    .clone()
    .text()
    .then((text) => answerPeer(request, text));
};
const peerConfiguration = ConfigProvider.fromEnvRecord({
  ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test/shell-super-app-api',
});

const sellingLegalEntityId = '10000000-0000-4000-8000-000000000090';
const tenantId = '10000000-0000-4000-8000-000000000001';
const routeId = '10000000-0000-4000-8000-000000000002';
const effectId = '10000000-0000-4000-8000-000000000003';
const effect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
  effectKey: 'create-party',
  intent: {
    _tag: 'PartyCreate',
    payload: {
      candidate: {
        evidenceRefs: ['internal:customer-1'],
        firstName: 'Internal',
        lastName: 'Customer',
        officialIdentifiers: [],
        partyType: 'PERSON',
        provenance: { method: 'CLIENT_SOURCE_ASSERTION', source: 'internal-symmy' },
        subjectEvidence: [
          {
            kind: 'CLIENT_SOURCE_ASSERTION',
            observedSubject: 'PERSON',
            occurrenceId: 'occurrence-1',
            recordId: 'customer-1',
            source: { issuer: 'internal-symmy', namespace: 'customers', recordType: 'CUSTOMER', routeRef: routeId },
            sourceObservedAt: '2026-11-07T00:00:00.000Z',
            statement: 'The internal fixture asserts this person.',
            subjectKey: '10000000-0000-4000-8000-000000000004',
          },
        ],
        validFrom: '2026-11-07T00:00:00.000Z',
      },
    },
  },
  itemId: '10000000-0000-4000-8000-000000000005',
  ref: {
    effectId,
    mappingVersion: 'mapping-1',
    occurrence: {
      occurrenceId: 'occurrence-1',
      record: {
        entityKind: 'CUSTOMER',
        issuerId: 'internal-symmy',
        route: { integrationRouteId: routeId, tenantId },
        sourceNamespace: 'customers',
        sourceRecordId: 'customer-1',
      },
    },
    operation: { entrypointKey: 'party.registry.create-party', moduleId: 'party.registry', schemaVersion: '1' },
    routeRevision: 'route-1',
  },
});
const deliveryContext = (compositionRevision: string) =>
  attestOutboxWorkerHandlerContext({
    actorPrincipalId: '10000000-0000-4000-8000-000000000006',
    attemptNumber: 1,
    claimId: 'claim:internal',
    compositionRevision,
    consumerModuleKey: 'integration.symmy',
    deliveryId: '10000000-0000-4000-8000-000000000010',
    domainEventId: '10000000-0000-4000-8000-000000000011',
    legalEntityScope: 'forbidden',
    messageId: '10000000-0000-4000-8000-000000000012',
    originatorInvocationId: '10000000-0000-4000-8000-000000000013',
    producerModuleKey: 'integration.symmy',
    tenantId,
    tenantSequenceNo: 1n,
    topic: 'integration.symmy.job-admitted.v1',
    workerKey: 'integration.symmy.execute-symmy-job',
  });
const context = deliveryContext(symmyWorkerCompositionRevision);
const canonicalPartyRef = Schema.decodeUnknownSync(PartyRefSchema)({
  moduleId: 'party.registry',
  resourceId: '10000000-0000-4000-8000-000000000015',
  resourceType: 'party.registry.party',
  tenantId,
});
const created = Schema.decodeUnknownSync(CreatePartyResultSchema)({
  decisionRef: {
    moduleId: 'party.registry',
    resourceId: '10000000-0000-4000-8000-000000000014',
    resourceType: 'party.registry.party-match-decision',
    tenantId,
  },
  outcome: 'CREATED',
  partyRef: {
    moduleId: 'party.registry',
    resourceId: '10000000-0000-4000-8000-000000000015',
    resourceType: 'party.registry.party',
    tenantId,
  },
});
const input = (delivery = context): SymmyEffectAdapterInput => ({
  canExecuteNewEffects: true,
  context: delivery,
  dependencies: [],
  effect,
  readOriginalActionInvocation: () =>
    Effect.sync(() => {
      peer.factReads += 1;
      return Option.fromNullishOr(peer.fact);
    }),
  recordInvocationId: () => Effect.void,
  recordOwnerReceipt: () => Effect.void,
  recordOwnerRequest: ({ authContextRef, requestHash }) =>
    Effect.sync(() => {
      peer.hashes.push({ authContextRef, hash: requestHash });
      peer.order.push('pin-request');
    }),
  recordResolvedEffect: () => Effect.void,
});
const createAdapter = Effect.gen(function* createAdapter() {
  const adapters = yield* makeSymmyPartyCommerceAdapters;
  const adapter = adapters.find(
    (candidate) => candidate.operation.entrypointKey === effect.ref.operation.entrypointKey,
  );
  if (adapter === undefined) {
    return yield* symmyJobWorkerUnavailable();
  }
  return adapter;
});
const withOriginalRequest = Effect.fn('PartyCommerceAdapterFixture.originalRequest')(function* withOriginalRequest(
  original: SymmyEffectAdapterInput,
) {
  const intent = yield* Schema.decodeUnknownEffect(SymmyPartyCommerceIntentSchema)(original.effect.intent);
  const scope =
    original.legalEntityId === undefined
      ? { principalId: executorPrincipalId, tenantId }
      : { legalEntityId: original.legalEntityId, principalId: executorPrincipalId, tenantId };
  const originalRequestHash = yield* prepareSymmyPartyCommerceRequestHash(intent, scope);
  return {
    ...original,
    originalAuthContextRef: fixtureAuthContextRef,
    originalExecutorPrincipalId: executorPrincipalId,
    originalRequestHash,
  };
});

const reset = () => {
  for (const endpoint of routedOwners) {
    endpoint.reset();
  }
  peer.fact = null;
  peer.exposeCommittedAckFact = true;
  peer.selectedExecutor = null;
  peer.factReads = 0;
  peer.hashes.length = 0;
  peer.gateway.length = 0;
  peer.order.length = 0;
  peer.unrouted.length = 0;
};
/** Runs a test against the scripted owner peers without any worker delivery claim. */
const overSymmyPeers = <Value, Failure, Requirements>(program: Effect.Effect<Value, Failure, Requirements>) =>
  // The Symmy integration holds its own module key, handed over the way the host does.
  holdTestModuleCredentials({ 'symmy-integration': 'internal-module-key' }).pipe(
    Effect.andThen(program),
    Effect.tap(() =>
      Effect.sync(() => {
        expect(peer.unrouted).toEqual([]);
      }),
    ),
    Effect.provideService(ConfigProvider.ConfigProvider, peerConfiguration),
    Effect.provideService(FetchHttpClient.Fetch, fetchPeer),
  );
/** Makes Party refuse a create, single or in bulk, for these codes of its permission check. */
const refuseCreate = (reasons: readonly string[]) => {
  const problem = PartyCommandForbiddenProblemSchema.make({
    detail: 'Internal fixture',
    reasons,
    status: 403,
    title: 'Forbidden',
    type: 'about:blank',
  });
  peer.create.fail(PartyCommandForbiddenProblemSchema, problem);
  peer.bulkCreate.fail(PartyCommandForbiddenProblemSchema, problem);
};
/** Runs a test as the Symmy job worker of `context`'s delivery against the scripted owner peers. */
const asSymmyWorker = <Value, Failure>(program: Effect.Effect<Value, Failure, SecureRandom.SecureRandom>) =>
  overSymmyPeers(program.pipe(withSymmyWorkerClaim(context)));

const profile = {
  kind: 'RETAIL',
  moduleId: 'commerce.customer-context',
  resourceId: '10000000-0000-4000-8000-000000000021',
  resourceType: 'commerce.customer-context.retail-customer-profile',
  tenantId,
};
const priceGroupRef = {
  moduleId: 'pricing.price-group-catalog',
  resourceId: '10000000-0000-4000-8000-000000000022',
  resourceType: 'pricing.price-group-catalog.price-group',
  tenantId,
};
const assignmentEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
  ...effect,
  intent: {
    _tag: 'AssignCustomerPriceGroup',
    authorizationSubject: { kind: 'RETAIL' },
    payload: {
      effectiveFrom: '2026-11-07T00:00:00.000Z',
      expectedProfileRevision: 1,
      priceGroupRef,
      profile,
      reason: 'Explicit internal assignment',
      source: {
        effectId,
        issuer: 'internal-symmy',
        mappingRevision: 'mapping-1',
        namespace: 'customers',
        occurrenceId: 'occurrence-1',
        order: 1,
        recordId: 'customer-1',
        recordType: 'CUSTOMER',
        revision: 'source-1',
        route: { id: routeId, revision: 'route-1' },
      },
    },
  },
  ref: {
    ...effect.ref,
    operation: {
      entrypointKey: 'commerce.customer-context.assign-customer-price-group',
      moduleId: 'commerce.customer-context',
      schemaVersion: '1',
    },
    originalTarget: profile,
  },
});
const assignmentResult = Schema.decodeUnknownSync(AssignCustomerPriceGroupResultSchema)({
  assignment: {
    assignmentRef: {
      moduleId: 'commerce.customer-context',
      resourceId: '10000000-0000-4000-8000-000000000023',
      resourceType: 'commerce.customer-context.customer-price-group-assignment',
      tenantId,
    },
    effectiveFrom: '2026-11-07T00:00:00.000Z',
    effectiveTo: null,
    priceGroupRef,
    profile,
    reason: 'Explicit internal assignment',
    recordedAt: '2026-11-07T00:00:00.000Z',
    revision: 1,
    state: 'ACTIVE',
  },
  changed: true,
  replacedAssignmentRef: null,
});
const privacyDenied = Schema.decodeUnknownSync(SourceProcessingEligibilityResponseSchema)({
  evaluatedAt: '2026-11-07T00:00:00.000Z',
  outcome: 'DENIED',
  reason: 'PROCESSING_NOT_ALLOWED',
});
const assignmentAdapter = Effect.gen(function* assignmentAdapter() {
  const adapters = yield* makeSymmyPartyCommerceAdapters;
  const adapter = adapters.find(
    (candidate) => candidate.operation.entrypointKey === assignmentEffect.ref.operation.entrypointKey,
  );
  if (adapter === undefined) {
    return yield* symmyJobWorkerUnavailable();
  }
  return adapter;
});

const recordInto =
  <A>(values: A[]) =>
  (value: A) =>
    Effect.sync(() => {
      values.push(value);
    });

const ownerWork = () => ({
  calls: routedOwners.reduce((total, owner) => total + owner.sent.length, 0),
  credentials: peer.gateway.length,
});

const customerUuid = (kind: number, index: number) =>
  `20000000-0000-4000-8000-000${String(kind)}0000${String(index).padStart(4, '0')}`;

const customerNumber = (key: string) => Number(key.slice(-4));

const nameConflict = (detail: string) =>
  peer.updateParty.fail(
    PartyCommandConflictProblemSchema,
    PartyCommandConflictProblemSchema.make({
      code: 'party_lifecycle_conflict',
      detail,
      status: 409,
      title: 'Conflict',
      type: 'about:blank',
    }),
  );

it.layer(NodeCrypto.layer)((suite) => {
  describe('explicit Commerce assignment owner authority', () => {
    suite.effect('sends the exact source command to governed Commerce without impersonating its Privacy consumer', () =>
      Effect.gen(function* governedAssignment() {
        reset();
        peer.privacy.succeed(privacyDenied);
        peer.assignment.succeed(assignmentResult);
        const adapter = yield* assignmentAdapter;
        const original = {
          ...input(),
          effect: assignmentEffect,
          legalEntityId: '10000000-0000-4000-8000-000000000020',
        };
        const result = yield* adapter.execute(original);
        expect(result.status).toBe('accepted_change');
        expect(peer.assignment.sent).toHaveLength(1);
        expect(peer.assignment.bodies[0]).toMatchObject({
          expectedProfileRevision: 1,
          priceGroupRef,
          profile,
          source: {
            effectId,
            occurrenceId: 'occurrence-1',
            recordId: 'customer-1',
            route: { id: routeId, revision: 'route-1' },
          },
        });
        expect(peer.assignment.sent[0]?.headers.get('authorization')).toBe('Bearer internal-attempt-1');
        expect(peer.privacy.sent).toHaveLength(0);
        expect(peer.gateway).toHaveLength(1);
        expect(peer.gateway[0]?.audience).toBe('commerce-customer-context');
        const workload = Option.fromNullishOr(peer.gateway[0]).pipe(
          Option.flatMap(({ subject }) =>
            Match.value(subject).pipe(
              Match.tag('RegisteredWorkload', Option.some),
              Match.orElse(() => Option.none()),
            ),
          ),
        );
        expect(Option.getOrUndefined(workload)).toMatchObject({
          declarationKey: 'commerce.customer-context.customer-price-group.assign',
        });
        expect(peer.hashes).toHaveLength(1);
      }).pipe(asSymmyWorker),
    );

    suite.effect(
      'projects the current Commerce owner Privacy refusal even after an earlier successful assignment',
      () =>
        Effect.gen(function* ownerDeniedAssignment() {
          reset();
          peer.assignment.succeed(assignmentResult);
          const adapter = yield* assignmentAdapter;
          const original = {
            ...input(),
            effect: assignmentEffect,
            legalEntityId: '10000000-0000-4000-8000-000000000020',
          };
          const first = yield* adapter.execute(original);
          expect(first.status).toBe('accepted_change');
          peer.assignment.fail(
            AssignCustomerPriceGroupActionForbiddenProblemSchema,
            AssignCustomerPriceGroupActionForbiddenProblemSchema.make({
              code: 'customer_price_group_source_privacy_denied',
              detail: 'Current owner Privacy denies the original source',
              status: 403,
              title: 'Forbidden',
              type: 'about:blank',
            }),
          );
          const denied = yield* adapter.execute(original);
          expect(denied.status).toBe('denied');
          expect(peer.assignment.sent).toHaveLength(2);
          expect(peer.privacy.sent).toHaveLength(0);
          expect(peer.gateway).toHaveLength(2);
          expect(peer.gateway.every(({ audience }) => audience === 'commerce-customer-context')).toBe(true);
          expect(peer.factReads).toBe(1);
        }).pipe(asSymmyWorker),
    );

    suite.effect(
      'leaves recovery indeterminate when receiving owner current Privacy rejects its immutable source',
      () =>
        Effect.gen(function* deniedRecovery() {
          reset();
          peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
          peer.assignmentReceipt.fail(
            CustomerPriceGroupAssignmentReceiptForbiddenProblemSchema,
            CustomerPriceGroupAssignmentReceiptForbiddenProblemSchema.make({
              detail: 'Current owner Privacy denies the original source',
              status: 403,
              title: 'Forbidden',
              type: 'about:blank',
            }),
          );
          const adapter = yield* assignmentAdapter;
          const result = yield* adapter
            .recover(
              yield* withOriginalRequest({
                ...input(),
                effect: assignmentEffect,
                legalEntityId: '10000000-0000-4000-8000-000000000020',
                originalInvocationId: invocationId,
              }),
            )
            .pipe(Effect.result);
          expect(Result.isFailure(result)).toBe(true);
          expect(peer.assignmentReceipt.sent).toHaveLength(1);
          expect(peer.privacy.sent).toHaveLength(0);
          expect(peer.assignment.sent).toHaveLength(0);
        }).pipe(asSymmyWorker),
    );
  });

  const contactPointRef = {
    moduleId: 'party.registry',
    resourceId: '10000000-0000-4000-8000-000000000030',
    resourceType: 'party.registry.party-contact-point',
    tenantId,
  };
  const addContactEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    intent: {
      _tag: 'AddPartyContactPoint',
      payload: {
        contactPoint: { preferred: true, type: 'EMAIL', value: 'Grace.Hopper@Example.test' },
        partyRef: canonicalPartyRef,
        privacyClassification: 'PERSONAL',
        provenance: { authoritative: false, method: 'PROVIDER_OBSERVATION', source: 'EXTERNAL_EVIDENCE' },
        sourceReference: {
          occurrenceId: 'occurrence-1',
          recordId: 'customer-1',
          source: { issuer: 'internal-symmy', namespace: 'customers', recordType: 'CUSTOMER', routeRef: routeId },
        },
        validFrom: '2026-11-07T00:00:00.000Z',
      },
    },
    ref: {
      ...effect.ref,
      operation: { entrypointKey: 'party.registry.add-contact-point', moduleId: 'party.registry', schemaVersion: '1' },
      originalTarget: canonicalPartyRef,
    },
  });
  const endContactEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    intent: {
      _tag: 'EndPartyContactPoint',
      payload: {
        contactPointRef,
        effectiveEnd: '2026-11-07T00:00:00.000Z',
        provenance: { authoritative: false, method: 'PROVIDER_OBSERVATION', source: 'EXTERNAL_EVIDENCE' },
        reason: 'Explicit end from the internal source',
        sourceReference: {
          occurrenceId: 'occurrence-1',
          recordId: 'customer-1',
          source: { issuer: 'internal-symmy', namespace: 'customers', recordType: 'CUSTOMER', routeRef: routeId },
        },
        target: { type: 'WHOLE_CONTACT_POINT' },
      },
    },
    ref: {
      ...effect.ref,
      operation: { entrypointKey: 'party.registry.end-contact-point', moduleId: 'party.registry', schemaVersion: '1' },
      originalTarget: contactPointRef,
    },
  });

  const alreadyCommittedWithoutReply = () =>
    peer.create.fail(
      PartyCommandAlreadyCommittedProblemSchema,
      PartyCommandAlreadyCommittedProblemSchema.make({
        code: 'action_already_committed',
        detail: 'Internal commit without a saved reply',
        invocationId: Schema.decodeUnknownSync(PartyCommandAlreadyCommittedProblemSchema.fields.invocationId)(
          invocationId,
        ),
        resolution: 'REFRESH_GOVERNED_READS',
        retryCommand: false,
        status: 409,
        title: 'Already committed',
        type: 'https://ontos.dev/problems/internal-already-committed',
      }),
    );

  describe('governed internal Party adapter', () => {
    suite.effect.each(PartyCommandUnprocessableProblemSchema.fields.code.literals)(
      'settles native Party 422 refusal %s as denied without inventing a committed contact receipt',
      (code) =>
        Effect.gen(function* unprocessableContact() {
          reset();
          peer.fact = { actionInvocationId: invocationId, status: 'received' };
          peer.addContact.fail(
            PartyCommandUnprocessableProblemSchema,
            PartyCommandUnprocessableProblemSchema.make({
              code,
              detail: 'The command is not eligible for the requested operation.',
              status: 422,
              title: 'Party Registry command ineligible',
              type: 'https://ontos.dev/problems/party-command-ineligible',
            }),
          );
          const adapters = yield* makeSymmyPartyCommerceAdapters;
          const adapter = adapters.find(
            (candidate) => candidate.operation.entrypointKey === addContactEffect.ref.operation.entrypointKey,
          );
          if (adapter === undefined) {
            return yield* symmyJobWorkerUnavailable();
          }
          const receipts: unknown[] = [];
          const invocations: string[] = [];
          const result = yield* adapter.execute({
            ...input(),
            effect: addContactEffect,
            recordInvocationId: recordInto(invocations),
            recordOwnerReceipt: recordInto(receipts),
          });
          expect(result).toMatchObject({
            owner: 'party.registry',
            reasonCode: code.startsWith('party_relationship') ? 'party_command_denied' : code,
            status: 'denied',
          });
          expect(peer.addContact.sent).toHaveLength(1);
          expect(peer.addContact.sent[0]?.headers.get('idempotency-key')).toBe(effectId);
          expect(peer.gateway).toHaveLength(1);
          expect(peer.gateway[0]?.audience).toBe('party-registry');
          expect(peer.receipt.sent).toHaveLength(0);
          expect(peer.factReads).toBe(0);
          expect(receipts).toEqual([]);
          expect(invocations).toEqual([]);
          expect(peer.fact?.status).toBe('received');
          return yield* Effect.void;
        }).pipe(asSymmyWorker),
    );

    suite.effect('preserves the original Contact end no-change receipt instead of guessing from current state', () =>
      Effect.gen(function* contactNoChange() {
        reset();
        peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
        peer.receipt.succeed(
          yield* Schema.decodeUnknownEffect(PartySourceEffectReceiptResponseSchema)({
            actionInvocationId: invocationId,
            operation: 'END_CONTACT_POINT',
            outcome: 'COMMITTED',
            result: { changed: false, contactPointRef, partyRef: canonicalPartyRef, revision: 3 },
          }),
        );
        const adapters = yield* makeSymmyPartyCommerceAdapters;
        const adapter = adapters.find(
          (candidate) => candidate.operation.entrypointKey === endContactEffect.ref.operation.entrypointKey,
        );
        if (adapter === undefined) {
          return yield* symmyJobWorkerUnavailable();
        }
        const original = yield* withOriginalRequest({
          ...input(),
          effect: endContactEffect,
          originalInvocationId: invocationId,
        });
        const recovered = yield* adapter.recover(original);
        expect(recovered).toMatchObject({ outcome: { status: 'accepted_no_change' }, status: 'settled' });
        expect(peer.receipt.bodies[0]).toMatchObject({
          operation: 'END_CONTACT_POINT',
          payload: { contactPointRef },
        });
        peer.receipt.succeed(
          yield* Schema.decodeUnknownEffect(PartySourceEffectReceiptResponseSchema)({
            actionInvocationId: 'ad140000-0000-4000-8000-000000000037',
            operation: 'END_CONTACT_POINT',
            outcome: 'COMMITTED',
            result: { changed: false, contactPointRef, partyRef: canonicalPartyRef, revision: 3 },
          }),
        );
        expect(yield* adapter.recover(original)).toEqual({ status: 'unavailable' });
        return yield* Effect.void;
      }).pipe(asSymmyWorker),
    );

    suite.effect('does not invoke the owner if the complete request pin cannot be saved', () =>
      Effect.gen(function* cannotPin() {
        reset();
        peer.create.succeed(created);
        const adapter = yield* createAdapter;
        const result = yield* Effect.result(
          adapter.execute({ ...input(), recordOwnerRequest: () => Effect.fail(symmyJobWorkerUnavailable()) }),
        );
        expect(Result.isFailure(result)).toBe(true);
        expect(peer.create.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );

    suite.effect('reuses the pinned executor and exact original command key when no invocation was acknowledged', () =>
      Effect.gen(function* originalCommand() {
        reset();
        peer.receipt.succeed({ outcome: 'INDETERMINATE' });
        peer.create.succeed(created);
        const adapter = yield* createAdapter;
        const original = yield* withOriginalRequest(input());
        expect(yield* adapter.recover(original)).toEqual({ status: 'retry_original_key' });
        expect(peer.gateway).toHaveLength(0);
        const result = yield* adapter.execute(original);
        expect(result).toMatchObject({ status: 'accepted_change' });
        expect(peer.gateway).toHaveLength(1);
        expect(peer.gateway[0]?.subject).toMatchObject({
          operationRequirementKey: 'integration.symmy.requirement.worker.party.registry.create-party',
        });
        expect(peer.gateway[0]?.subject).toMatchObject({ expectedPrincipalId: '10000000-0000-4000-8000-000000000008' });
        expect(peer.create.sent[0]?.headers.get('idempotency-key')).toBe(effectId);
        expect(peer.create.sent[0]?.headers.get('authorization')).toBe('Bearer internal-attempt-1');
      }).pipe(asSymmyWorker),
    );

    suite.effect('keeps revoked new-effect authority from replaying an uncertain command', () =>
      Effect.gen(function* revoked() {
        reset();
        peer.receipt.succeed({ outcome: 'INDETERMINATE' });
        const adapter = yield* createAdapter;
        const result = yield* adapter.recover({
          ...input(),
          canExecuteNewEffects: false,
          originalExecutorPrincipalId: '10000000-0000-4000-8000-000000000008',
        });
        expect(result).toEqual({ status: 'unavailable' });
        expect(peer.create.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );

    suite.effect('never resends when Core identifies a different invocation than the recorded one', () =>
      Effect.gen(function* wrongInvocation() {
        reset();
        peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
        peer.create.succeed(created);
        const adapter = yield* createAdapter;
        const result = yield* adapter.recover(
          yield* withOriginalRequest({
            ...input(),
            originalInvocationId: '10000000-0000-4000-8000-000000000099',
          }),
        );
        expect(result).toEqual({ status: 'unavailable' });
        expect(peer.create.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );

    suite.effect('uses the committed synchronous admission without manufacturing a worker delivery', () =>
      Effect.gen(function* synchronousAdmission() {
        reset();
        peer.create.succeed(created);
        const adapter = yield* createAdapter;
        const initial = input();
        yield* adapter.execute({
          admission: {
            actionInvocationId: invocationId,
            compositionRevision: 'c'.repeat(64),
            sourceActionKey: 'integration.symmy.admit-symmy-sync',
            tenantId,
          },
          canExecuteNewEffects: true,
          dependencies: [],
          effect,
          readOriginalActionInvocation: initial.readOriginalActionInvocation,
          recordInvocationId: initial.recordInvocationId,
          recordOwnerReceipt: initial.recordOwnerReceipt,
          recordOwnerRequest: initial.recordOwnerRequest,
          recordResolvedEffect: initial.recordResolvedEffect,
        });
        expect(
          peer.gateway.some((request) =>
            Match.value(request.subject).pipe(
              Match.tag('RegisteredAdmission', () => true),
              Match.orElse(() => false),
            ),
          ),
        ).toBe(true);
        expect(peer.gateway[0]?.subject).toMatchObject({
          actionInvocationId: invocationId,
          sourceActionKey: 'integration.symmy.admit-symmy-sync',
        });
      }).pipe(overSymmyPeers),
    );

    suite.effect('pins the actual executor before the native write and uses a fresh operation-bound credential', () =>
      Effect.gen(function* execute() {
        reset();
        peer.create.answer(() => {
          peer.order.push('owner-write');
          return created;
        });
        const adapter = yield* createAdapter;
        const result = yield* adapter.execute(input());
        expect(result.status).toBe('accepted_change');
        expect(peer.order).toEqual(['pin-request', 'owner-write']);
        expect(peer.hashes[0]?.hash).toMatch(/^[a-f0-9]{64}$/u);
        expect(peer.hashes[0]?.authContextRef).toBe(fixtureAuthContextRef);
        // Shell receives the delivery the worker holds by its verified identity, never the in-process context.
        expect(peer.gateway[0]).toMatchObject({
          audience: 'party-registry',
          compositionRevision: context.compositionRevision,
          subject: {
            _tag: 'RegisteredWorkload',
            claimId: context.claimId,
            declarationKey: 'party.registry.party.create',
            deliveryId: context.deliveryId,
            tenantId: context.tenantId,
            workerKey: context.workerKey,
          },
        });
        expect(peer.create.sent[0]?.headers.get('authorization')).toBe('Bearer internal-attempt-1');
        expect(peer.create.sent[0]?.headers.get('idempotency-key')).toBe(effectId);
      }).pipe(asSymmyWorker),
    );

    suite.effect('settles a committed create-party with the reply Core saved for the pinned request', () =>
      Effect.gen(function* replaySavedReply() {
        reset();
        peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
        // Core answers the same key, principal and request hash with the reply it saved at commit.
        peer.create.succeed(created);
        const receipts: unknown[] = [];
        const invocations: string[] = [];
        const adapter = yield* createAdapter;
        const original = yield* withOriginalRequest(input());
        const result = yield* adapter.recover({
          ...original,
          recordInvocationId: recordInto(invocations),
          recordOwnerReceipt: recordInto(receipts),
        });
        expect(result).toMatchObject({ outcome: { status: 'accepted_change' }, status: 'settled' });
        expect(invocations).toEqual([invocationId]);
        expect(receipts).toEqual([
          yield* Schema.decodeUnknownEffect(SymmyPartyCommerceOwnerReceiptSchema)({
            _tag: 'PartyCreated',
            actionInvocationId: invocationId,
            partyRef: canonicalPartyRef,
          }),
        ]);
        // The resend is the persisted request: same key, pinned executor, same request hash, write credential.
        expect(peer.create.sent).toHaveLength(1);
        expect(peer.create.sent[0]?.headers.get('idempotency-key')).toBe(effectId);
        expect(peer.create.bodies).toEqual([
          yield* Schema.decodeUnknownEffect(CreatePartyPayloadSchema)(
            (yield* Schema.decodeUnknownEffect(SymmyPartyCommerceIntentSchema)(effect.intent)).payload,
          ),
        ]);
        expect(peer.hashes).toEqual([{ authContextRef: fixtureAuthContextRef, hash: original.originalRequestHash }]);
        expect(peer.gateway).toHaveLength(1);
        expect(peer.gateway[0]?.subject).toMatchObject({
          declarationKey: 'party.registry.party.create',
          expectedPrincipalId: executorPrincipalId,
          operationRequirementKey: 'integration.symmy.requirement.worker.party.registry.create-party',
        });
        // No receipt Read: the recovery needs no Privacy source processing context.
        expect(peer.receipt.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );

    suite.effect('settles a committed create-party even after new-effect authority was revoked', () =>
      Effect.gen(function* replayWithoutNewAuthority() {
        reset();
        peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
        peer.create.succeed(created);
        const adapter = yield* createAdapter;
        const original = yield* withOriginalRequest({ ...input(), canExecuteNewEffects: false });
        expect(yield* adapter.recover(original)).toMatchObject({
          outcome: { status: 'accepted_change' },
          status: 'settled',
        });
        expect(peer.create.sent).toHaveLength(1);
        expect(peer.receipt.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );

    suite.effect('settles a committed create-party without a saved reply from its Party receipt', () =>
      Effect.gen(function* replayWithoutSavedReply() {
        reset();
        peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
        // A commit made before Core saved replies, past the recovery window, with an unstorable reply, or whose
        // replay Core refuses answers ActionAlreadyCommitted; the receipt of the pinned invocation settles it.
        alreadyCommittedWithoutReply();
        peer.receipt.succeed(
          yield* Schema.decodeUnknownEffect(PartySourceEffectReceiptResponseSchema)({
            actionInvocationId: invocationId,
            operation: 'CREATE',
            outcome: 'COMMITTED',
            result: created,
          }),
        );
        const receipts: unknown[] = [];
        const adapter = yield* createAdapter;
        const result = yield* adapter.recover({
          ...(yield* withOriginalRequest(input())),
          recordOwnerReceipt: recordInto(receipts),
        });
        expect(peer.gateway[1]?.subject).toMatchObject({
          declarationKey: 'party.registry.party-source-effect-receipt.read',
          operationRequirementKey:
            'integration.symmy.requirement.worker.party.registry.api.party-source-effect-receipt',
        });
        expect(result).toMatchObject({ outcome: { status: 'accepted_change' }, status: 'settled' });
        expect(receipts).toEqual([
          yield* Schema.decodeUnknownEffect(SymmyPartyCommerceOwnerReceiptSchema)({
            _tag: 'PartyCreated',
            actionInvocationId: invocationId,
            partyRef: canonicalPartyRef,
          }),
        ]);
        expect(peer.create.sent).toHaveLength(1);
        expect(peer.receipt.bodies).toEqual([expect.objectContaining({ operation: 'CREATE' })]);
      }).pipe(asSymmyWorker),
    );

    suite.effect.each(['forbidden resend', 'no saved reply and a denied receipt Read'] as const)(
      'keeps a committed create-party uncertain, never denied or conflicting, on %s',
      (refusal) =>
        Effect.gen(function* replayRefused() {
          reset();
          peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
          if (refusal === 'forbidden resend') {
            peer.create.fail(
              PartyCommandForbiddenProblemSchema,
              PartyCommandForbiddenProblemSchema.make({
                detail: 'Internal current authority revoked',
                status: 403,
                title: 'Forbidden',
                type: 'about:blank',
              }),
            );
          } else {
            alreadyCommittedWithoutReply();
            peer.receipt.fail(
              PartySourceEffectReceiptForbiddenProblemSchema,
              PartySourceEffectReceiptForbiddenProblemSchema.make({
                detail: 'Internal current authority revoked',
                status: 403,
                title: 'Forbidden',
                type: 'about:blank',
              }),
            );
          }
          const receipts: unknown[] = [];
          const adapter = yield* createAdapter;
          const recovered = yield* adapter
            .recover({
              ...(yield* withOriginalRequest(input())),
              recordOwnerReceipt: recordInto(receipts),
            })
            .pipe(Effect.result);
          if (refusal === 'no saved reply and a denied receipt Read') {
            expect(peer.gateway[1]?.subject).toMatchObject({
              originalActionKey: 'party.registry.create-party',
              originalIdempotencyKey: effectId,
              originalPrincipalId: executorPrincipalId,
            });
          }
          expect(Result.isFailure(recovered)).toBe(true);
          expect(receipts).toEqual([]);
          expect(peer.create.sent).toHaveLength(1);
          expect(peer.receipt.sent).toHaveLength(refusal === 'forbidden resend' ? 0 : 1);
        }).pipe(asSymmyWorker),
    );

    suite.effect('never resends a committed create-party whose pinned request no longer matches', () =>
      Effect.gen(function* replayHashMismatch() {
        reset();
        peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
        peer.create.succeed(created);
        const adapter = yield* createAdapter;
        const recovered = yield* adapter
          .recover({
            ...input(),
            originalAuthContextRef: fixtureAuthContextRef,
            originalExecutorPrincipalId: executorPrincipalId,
            originalRequestHash: 'f'.repeat(64),
          })
          .pipe(Effect.result);
        expect(Result.isFailure(recovered)).toBe(true);
        expect(peer.create.sent).toHaveLength(0);
        expect(peer.hashes).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );

    suite.effect('records a native indeterminate invocation before returning uncertainty', () =>
      Effect.gen(function* indeterminate() {
        reset();
        peer.create.fail(
          PartyCommandCommitIndeterminateProblemSchema,
          PartyCommandCommitIndeterminateProblemSchema.make({
            detail: 'Internal lost acknowledgement fixture',
            invocationId: yield* Schema.decodeUnknownEffect(
              PartyCommandCommitIndeterminateProblemSchema.fields.invocationId,
            )(invocationId),
            resolution: 'RESOLVE_COMMIT',
            retryCommand: false,
            status: 503,
            title: 'Indeterminate',
            type: 'https://ontos.dev/problems/internal-lost-ack',
          }),
        );
        const invocations: string[] = [];
        const adapter = yield* createAdapter;
        const result = yield* Effect.result(
          adapter.execute({
            ...input(),
            recordInvocationId: recordInto(invocations),
          }),
        );
        expect(Result.isFailure(result)).toBe(true);
        expect(invocations).toEqual([invocationId]);
      }).pipe(asSymmyWorker),
    );

    suite.effect('allows a new exact attempt after interruption before any owner request was pinned', () =>
      Effect.gen(function* absent() {
        reset();
        peer.receipt.succeed({ outcome: 'INDETERMINATE' });
        const adapter = yield* createAdapter;
        const result = yield* adapter.recover(input());
        expect(result).toEqual({ status: 'not_committed' });
        expect(peer.create.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );
    suite.effect('keeps the pinned executor when recovering an old interruption between owner pins', () =>
      Effect.gen(function* partialPin() {
        reset();
        const adapter = yield* createAdapter;
        const legacy = { ...input(), originalExecutorPrincipalId: executorPrincipalId };
        expect(yield* adapter.recover(legacy)).toEqual({ status: 'retry_original_key' });
        expect(yield* adapter.recover({ ...legacy, originalInvocationId: invocationId })).toEqual({
          status: 'unavailable',
        });
        expect(peer.factReads).toBe(0);
        expect(peer.gateway).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );
  });
  describe('original native invocation recovery authority', () => {
    suite.effect('settles an exactly rejected create-party without sending it again or claiming success', () =>
      Effect.gen(function* rejectedCreate() {
        reset();
        peer.fact = { actionInvocationId: invocationId, status: 'rejected' };
        const adapter = yield* createAdapter;
        const pinned = yield* withOriginalRequest({ ...input(), legalEntityId: sellingLegalEntityId });
        expect(yield* adapter.recover(pinned)).toEqual({
          outcome: { effectId, owner: 'party.registry', reasonCode: 'party_command_denied', status: 'denied' },
          status: 'settled',
        });
        expect(peer.factReads).toBe(1);
        expect(peer.create.sent).toHaveLength(0);
        expect(peer.receipt.sent).toHaveLength(0);
        expect(peer.gateway).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );
    suite.effect('keeps failure, conflicting evidence and an unpinned create-party distinct from a rejection', () =>
      Effect.gen(function* uncertainCreate() {
        reset();
        const adapter = yield* createAdapter;
        const pinned = yield* withOriginalRequest(input());
        const unavailable = { status: 'unavailable' };
        peer.fact = { actionInvocationId: invocationId, status: 'failed' };
        expect(yield* adapter.recover(pinned)).toEqual(unavailable);
        peer.fact = { actionInvocationId: invocationId, status: 'rejected' };
        expect(
          yield* adapter.recover({ ...pinned, originalInvocationId: '10000000-0000-4000-8000-000000000099' }),
        ).toEqual(unavailable);
        const originalOwnerReceipt = yield* Schema.decodeUnknownEffect(SymmyPartyCommerceOwnerReceiptSchema)({
          _tag: 'PartyCreated',
          actionInvocationId: invocationId,
          partyRef: canonicalPartyRef,
        });
        expect(yield* adapter.recover({ ...pinned, originalOwnerReceipt })).toEqual(unavailable);
        expect(yield* adapter.recover({ ...pinned, originalRequestHash: '0'.repeat(64) })).toEqual(unavailable);
        expect(yield* adapter.recover({ ...input(), canExecuteNewEffects: false })).toEqual(unavailable);
        peer.fact = null;
        expect(yield* adapter.recover({ ...pinned, canExecuteNewEffects: false })).toEqual(unavailable);
        expect(peer.create.sent).toHaveLength(0);
        expect(peer.receipt.sent).toHaveLength(0);
        expect(peer.gateway).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );
    suite.effect.each(['received', 'running'])(
      'lets the worker retry a kernel invocation in %s using only current exact write authority',
      (status) =>
        Effect.gen(function* openFact() {
          reset();
          peer.fact = { actionInvocationId: invocationId, status };
          const adapter = yield* createAdapter;
          const original = yield* withOriginalRequest({ ...input(), originalInvocationId: invocationId });
          expect(yield* adapter.recover(original)).toEqual({ status: 'retry_original_key' });
          expect(yield* adapter.recover({ ...original, canExecuteNewEffects: false })).toEqual({
            status: 'unavailable',
          });
          expect(peer.create.sent).toHaveLength(0);
          expect(peer.receipt.sent).toHaveLength(0);
          expect(peer.gateway).toHaveLength(0);
          peer.create.answer(() => {
            peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
            return created;
          });
          expect(yield* adapter.execute(original)).toMatchObject({ status: 'accepted_change' });
          // Once committed, the same request under the same key is answered with Core's saved reply.
          expect(yield* adapter.recover({ ...original, canExecuteNewEffects: false })).toMatchObject({
            outcome: { status: 'accepted_change' },
            status: 'settled',
          });
          expect(peer.create.sent.map((request) => request.headers.get('idempotency-key'))).toEqual([
            effectId,
            effectId,
          ]);
          expect(new Set(peer.hashes.map(({ hash }) => hash))).toEqual(new Set([original.originalRequestHash]));
          expect(peer.receipt.sent).toHaveLength(0);
        }).pipe(asSymmyWorker),
    );
    suite.effect(
      'fails before the owner call when an original command no longer matches its persisted request hash',
      () =>
        Effect.gen(function* hashMismatch() {
          reset();
          peer.create.succeed(created);
          const adapter = yield* createAdapter;
          const result = yield* adapter
            .execute({
              ...input(),
              originalAuthContextRef: fixtureAuthContextRef,
              originalExecutorPrincipalId: executorPrincipalId,
              originalRequestHash: 'f'.repeat(64),
            })
            .pipe(Effect.result);
          expect(Result.isFailure(result)).toBe(true);
          expect(peer.create.sent).toHaveLength(0);
          expect(peer.hashes).toHaveLength(0);
        }).pipe(asSymmyWorker),
    );
  });
  const retailDependencyEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    dependsOn: [{ effectKey: 'create-party', itemKey: 'customer-1' }],
    effectKey: 'ensure-profile',
    intent: {
      _tag: 'EnsureRetailProfileFromParty',
      fromPartyEffect: { effectKey: 'create-party', itemKey: 'customer-1' },
      payload: {
        effectiveAt: '2026-11-07T00:00:00.000Z',
        partySourceReference: {
          occurrenceId: 'occurrence-1',
          recordId: 'customer-1',
          source: { issuer: 'internal-symmy', namespace: 'customers', recordType: 'CUSTOMER', routeRef: routeId },
        },
        source: {
          effectId,
          issuer: 'internal-symmy',
          mappingRevision: 'mapping-1',
          namespace: 'customers',
          occurrenceId: 'occurrence-1',
          order: 1,
          recordId: 'customer-1',
          recordType: 'CUSTOMER',
          revision: 'source-1',
          route: { id: routeId, revision: 'route-1' },
        },
        subject: {
          kind: 'RETAIL',
          sellingLegalEntityRef: {
            moduleId: 'core.identity',
            resourceId: sellingLegalEntityId,
            resourceType: 'core.identity.legal-entity',
            tenantId,
          },
        },
        trigger: 'AUTHORIZED_ONBOARDING',
      },
    },
    ref: {
      ...effect.ref,
      operation: {
        entrypointKey: 'commerce.customer-context.ensure-retail-customer-profile',
        moduleId: 'commerce.customer-context',
        schemaVersion: '1',
      },
    },
  });
  const retailParent = (): SymmyEffectAdapterInput['dependencies'][number] => ({
    effect,
    itemKey: 'customer-1',
    outcome: Option.some({ effectId: effect.ref.effectId, owner: 'party.registry', status: 'accepted_change' }),
    ownerReceipt: Option.some({ _tag: 'PartyCreated', partyRef: canonicalPartyRef }),
    state: 'settled',
    version: 1,
  });
  const retailDependencyAdapter = Effect.gen(function* retailDependencyAdapter() {
    const adapters = yield* makeSymmyPartyCommerceAdapters;
    const adapter = adapters.find(
      (value) => value.operation.entrypointKey === retailDependencyEffect.ref.operation.entrypointKey,
    );
    if (adapter === undefined) {
      return yield* symmyJobWorkerUnavailable();
    }
    return adapter;
  });
  describe('immutable canonical dependency resolution', () => {
    suite.effect('persists the actual resolved Party before pinning the executor or writing a native profile', () =>
      Effect.gen(function* resolvedBeforeWrite() {
        reset();
        peer.retail.answer(() => {
          peer.order.push('owner-write');
          return Schema.decodeUnknownSync(EnsureRetailCustomerProfileResultSchema)({
            outcome: 'PROFILE_CREATED',
            profileRef: profile,
            revision: 1,
            state: 'ACTIVE',
          });
        });
        const adapter = yield* retailDependencyAdapter;
        const recorded: unknown[] = [];
        const result = yield* adapter.execute({
          ...input(),
          dependencies: [retailParent()],
          effect: retailDependencyEffect,
          legalEntityId: sellingLegalEntityId,
          recordResolvedEffect: (value) =>
            Effect.sync(() => {
              recorded.push(value);
              peer.order.push('resolve');
            }),
        });
        expect(result.status).toBe('accepted_change');
        expect(peer.order).toEqual(['resolve', 'pin-request', 'owner-write']);
        expect(recorded).toMatchObject([
          {
            intent: {
              _tag: 'EnsureRetailProfile',
              payload: { source: { effectId, occurrenceId: 'occurrence-1' }, subject: { partyRef: canonicalPartyRef } },
            },
          },
        ]);
        const [retailRequest] = peer.retail.bodies;
        assert.isDefined(retailRequest);
        expect(retailRequest.subject.partyRef).toEqual(canonicalPartyRef);
      }).pipe(asSymmyWorker),
    );
    suite.effect('does not resolve an undeclared parent or retry resolution after authority is revoked', () =>
      Effect.gen(function* unresolvedDenied() {
        reset();
        const adapter = yield* retailDependencyAdapter;
        const undeclared = yield* adapter
          .execute({
            ...input(),
            dependencies: [retailParent()],
            effect: { ...retailDependencyEffect, dependsOn: [] },
            legalEntityId: sellingLegalEntityId,
          })
          .pipe(Effect.result);
        const revoked = yield* adapter.recover({
          ...input(),
          canExecuteNewEffects: false,
          dependencies: [retailParent()],
          effect: retailDependencyEffect,
          legalEntityId: sellingLegalEntityId,
        });
        expect(Result.isFailure(undeclared)).toBe(true);
        expect(revoked).toEqual({ status: 'unavailable' });
        expect(peer.retail.sent).toHaveLength(0);
        expect(peer.gateway).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );
  });
  const nameSource = { issuer: 'internal-symmy', namespace: 'customers', recordType: 'CUSTOMER', routeRef: routeId };
  const ownedName = Schema.decodeUnknownSync(OrganizationSourceNameOwnershipSchema.members[0])({
    acceptedByActionInvocationId: invocationId,
    assertionId: '10000000-0000-4000-8000-000000000091',
    assertionRevision: 'a'.repeat(64),
    outcome: 'SOURCE_OWNED',
    sourceRecord: { recordId: 'customer-1', source: nameSource },
  });
  const nameSelector = { assertionId: ownedName.assertionId, assertionRevision: ownedName.assertionRevision };
  const unprovenNameOutcome = OrganizationSourceNameOwnershipSchema.members[1].fields.outcome.literal;
  const nameAssertion = {
    kind: 'CLIENT_SOURCE_ASSERTION',
    observedSubject: 'ORGANIZATION',
    occurrenceId: 'name-occurrence-1',
    recordId: 'customer-1',
    source: nameSource,
    sourceObservedAt: '2026-11-07T00:00:00.000Z',
    statement: OrganizationBusinessSourceStatement,
    subjectKey: 'customer-1',
  };
  const nameParentEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    intent: {
      _tag: 'PartyCreate',
      payload: {
        candidate: {
          businessName: 'Original company',
          evidenceRefs: [],
          officialIdentifiers: [],
          partyType: 'ORGANIZATION',
          provenance: { method: 'CLIENT_SOURCE_ASSERTION', source: routeId },
          subjectEvidence: [{ ...nameAssertion, occurrenceId: 'occurrence-1' }],
          validFrom: '2026-11-07T00:00:00.000Z',
        },
      },
    },
  });
  const pendingNameEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    dependsOn: [{ effectKey: effect.effectKey, itemKey: 'customer-1' }],
    effectKey: 'organization-name-update',
    intent: {
      _tag: 'UpdateOrganizationNameFromParty',
      fromPartyEffect: { effectKey: effect.effectKey, itemKey: 'customer-1' },
      payload: {
        businessName: 'Renamed company',
        provenanceMethod: 'CLIENT_SOURCE_ASSERTION',
        provenanceSource: routeId,
        subjectEvidence: [nameAssertion],
        validFrom: '2026-11-07T00:00:00.000Z',
      },
    },
    itemId: '10000000-0000-4000-8000-000000000092',
    ref: {
      ...effect.ref,
      effectId: '10000000-0000-4000-8000-000000000093',
      occurrence: { ...effect.ref.occurrence, occurrenceId: 'name-occurrence-1' },
      operation: { entrypointKey: 'party.registry.update-party', moduleId: 'party.registry', schemaVersion: '1' },
    },
  });
  const namePlan = Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
    items: [
      { effects: [nameParentEffect], itemId: nameParentEffect.itemId, itemKey: 'customer-1' },
      { effects: [pendingNameEffect], itemId: pendingNameEffect.itemId, itemKey: 'customer-name-1' },
    ],
  });
  const nameInput = (): SymmyEffectAdapterInput => ({
    ...input(),
    acceptedPlan: namePlan,
    dependencies: [{ ...retailParent(), effect: nameParentEffect }],
    effect: pendingNameEffect,
    legalEntityId: sellingLegalEntityId,
  });
  /** The name step of a first import: the create of the same row gave the new Party the very name the step states. */
  const firstImportNameInput = (): SymmyEffectAdapterInput => {
    const parent = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
      ...nameParentEffect,
      intent: {
        _tag: 'PartyCreate',
        payload: {
          candidate: {
            businessName: 'Renamed company',
            evidenceRefs: [],
            officialIdentifiers: [],
            partyType: 'ORGANIZATION',
            provenance: { method: 'CLIENT_SOURCE_ASSERTION', source: routeId },
            subjectEvidence: [{ ...nameAssertion, occurrenceId: 'occurrence-1' }],
            validFrom: '2026-11-07T00:00:00.000Z',
          },
        },
      },
    });
    return {
      ...nameInput(),
      acceptedPlan: Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
        items: [
          { effects: [parent], itemId: parent.itemId, itemKey: 'customer-1' },
          { effects: [pendingNameEffect], itemId: pendingNameEffect.itemId, itemKey: 'customer-name-1' },
        ],
      }),
      dependencies: [{ ...retailParent(), effect: parent }],
    };
  };
  const nameFacts = (ownership: typeof OrganizationSourceNameOwnershipSchema.Type = ownedName) =>
    Schema.decodeUnknownSync(OrganizationRecordFactsResponseSchema)({
      outcome: 'CURRENT_ORGANIZATION',
      partyRef: canonicalPartyRef,
      partyRevision: 7,
      sourceCitation: {
        originalOccurrenceId: 'occurrence-1',
        sourceActionInvocationId: invocationId,
        sourceDecisionRef: created.decisionRef,
      },
      sourceNameOwnership: ownership,
      typeAssertionId: '10000000-0000-4000-8000-000000000094',
      typeAssertionRevision: 'b'.repeat(64),
      typeRecordedAt: '2026-11-07T00:00:00.000Z',
      typeValidFrom: '2026-11-07T00:00:00.000Z',
      typeValidTo: null,
    });
  const nameResult = (revision: number) =>
    Schema.decodeUnknownSync(UpdatePartyResultSchema)({
      _tag: 'OrganizationBusinessPartyUpdated',
      partyRef: canonicalPartyRef,
      revision,
    });
  const nameAdapter = Effect.gen(function* nameAdapter() {
    const adapters = yield* makeSymmyPartyCommerceAdapters;
    const adapter = adapters.find((candidate) => candidate.operation.entrypointKey === 'party.registry.update-party');
    if (adapter === undefined) {
      return yield* symmyJobWorkerUnavailable();
    }
    return adapter;
  });

  describe('source-owned organization name dependency', () => {
    suite.effect('pins the acknowledged Party, fresh revision and exact name selector before the native write', () =>
      Effect.gen(function* exactNameWrite() {
        reset();
        peer.organizationFacts.answer(() => {
          peer.order.push('name-facts');
          return nameFacts();
        });
        peer.updateParty.answer(() => {
          peer.order.push('name-write');
          return nameResult(8);
        });
        const recorded: (typeof SymmyPinnedEffectSchema.Type)[] = [];
        const adapter = yield* nameAdapter;
        const result = yield* adapter.execute({
          ...nameInput(),
          recordResolvedEffect: (resolved) =>
            Effect.sync(() => {
              recorded.push(resolved);
              peer.order.push('resolve-name');
            }),
        });
        expect(result.status).toBe('accepted_change');
        expect(peer.order).toEqual(['name-facts', 'resolve-name', 'pin-request', 'name-write']);
        expect(peer.organizationFacts.bodies).toEqual([
          {
            includeSourceNameOwnership: true,
            partyRef: canonicalPartyRef,
            sourceRecord: { recordId: 'customer-1', source: nameSource },
            target: 'PARTY',
          },
        ]);
        expect(recorded).toMatchObject([
          {
            intent: {
              _tag: 'PartyUpdate',
              payload: {
                businessName: 'Renamed company',
                expectedRevision: 7,
                expectedSourceNameAssertion: nameSelector,
                partyRef: canonicalPartyRef,
              },
            },
            ref: { originalTarget: canonicalPartyRef },
          },
        ]);
        expect(peer.updateParty.bodies[0]?.expectedSourceNameAssertion).toEqual(nameSelector);
        expect(peer.privacy.sent).toHaveLength(0);
        expect(peer.create.sent).toHaveLength(0);
        const [resolved] = recorded;
        assert.isDefined(resolved);
        const pinned = yield* withOriginalRequest({ ...nameInput(), effect: resolved });
        peer.receipt.succeed(
          yield* Schema.decodeUnknownEffect(PartySourceEffectReceiptResponseSchema)({
            actionInvocationId: invocationId,
            operation: 'UPDATE',
            outcome: 'COMMITTED',
            result: { partyRef: canonicalPartyRef, revision: 8 },
          }),
        );
        const recovered = yield* adapter.recover({ ...pinned, originalInvocationId: invocationId });
        expect(recovered).toMatchObject({ outcome: { status: 'accepted_change' }, status: 'settled' });
        expect(peer.organizationFacts.sent).toHaveLength(1);
        expect(peer.updateParty.sent).toHaveLength(1);
      }).pipe(asSymmyWorker),
    );

    suite.effect('asks no owner about the name its own create has just given the Party', () =>
      Effect.gen(function* firstImportName() {
        reset();
        const adapter = yield* nameAdapter;
        const fresh = firstImportNameInput();
        expect(yield* adapter.execute(fresh)).toEqual({
          effectId: pendingNameEffect.ref.effectId,
          owner: 'party.registry',
          status: 'accepted_no_change',
        });
        // A delivery that ended before it stored the outcome settles the same way, and still asks nobody.
        peer.factReads = 0;
        expect(yield* adapter.recover(fresh)).toEqual({ status: 'not_committed' });
        expect(peer.gateway).toHaveLength(0);
        expect(peer.organizationFacts.sent).toHaveLength(0);
        expect(peer.updateParty.sent).toHaveLength(0);
        // Revoked authority settles nothing, not even a step that would call no owner.
        const revoked = yield* adapter.execute({ ...fresh, canExecuteNewEffects: false }).pipe(Effect.result);
        expect(Result.isFailure(revoked)).toBe(true);
      }).pipe(asSymmyWorker),
    );

    suite.effect('still asks Party about the name of a customer its create only matched', () =>
      Effect.gen(function* reimportedName() {
        const adapter = yield* nameAdapter;
        const matched = {
          ...firstImportNameInput(),
          dependencies: firstImportNameInput().dependencies.map((parent) => ({
            ...parent,
            outcome: Option.some({
              effectId: effect.ref.effectId,
              owner: 'party.registry' as const,
              status: 'accepted_no_change' as const,
            }),
            ownerReceipt: Option.some({ _tag: 'PartyMatched' as const, partyRef: canonicalPartyRef }),
          })),
        };
        reset();
        peer.organizationFacts.succeed(nameFacts());
        peer.updateParty.succeed(nameResult(8));
        expect(yield* adapter.execute(matched)).toMatchObject({ status: 'accepted_change' });
        expect(peer.updateParty.bodies[0]?.expectedSourceNameAssertion).toEqual(nameSelector);
        // Staff renamed the company since: Party refuses the old value, and the resend does not overwrite it.
        reset();
        peer.organizationFacts.succeed(nameFacts({ currentAssertion: nameSelector, outcome: unprovenNameOutcome }));
        nameConflict('Current name cannot be changed by this source');
        expect(yield* adapter.execute(matched)).toMatchObject({ status: 'conflict' });
      }).pipe(asSymmyWorker),
    );

    suite.effect('leaves an unowned equal-name decision to the native no-op without claiming ownership', () =>
      Effect.gen(function* nativeSameNameNoop() {
        reset();
        peer.organizationFacts.succeed(nameFacts({ currentAssertion: nameSelector, outcome: unprovenNameOutcome }));
        peer.updateParty.succeed(nameResult(7));
        const recorded: (typeof SymmyPinnedEffectSchema.Type)[] = [];
        const adapter = yield* nameAdapter;
        const result = yield* adapter.execute({
          ...nameInput(),
          recordResolvedEffect: (resolved) =>
            Effect.sync(() => {
              recorded.push(resolved);
            }),
        });
        expect(result.status).toBe('accepted_no_change');
        expect(peer.updateParty.bodies[0]?.expectedSourceNameAssertion).toEqual(nameSelector);
        expect(peer.privacy.sent).toHaveLength(0);
        const [resolved] = recorded;
        assert.isDefined(resolved);
        peer.receipt.succeed(
          yield* Schema.decodeUnknownEffect(PartySourceEffectReceiptResponseSchema)({
            actionInvocationId: invocationId,
            operation: 'UPDATE',
            outcome: 'COMMITTED',
            result: { partyRef: canonicalPartyRef, revision: 7 },
          }),
        );
        const pinned = yield* withOriginalRequest({ ...nameInput(), effect: resolved });
        expect(yield* adapter.recover({ ...pinned, originalInvocationId: invocationId })).toMatchObject({
          outcome: { status: 'accepted_no_change' },
          status: 'settled',
        });
        expect(peer.organizationFacts.sent).toHaveLength(1);
        expect(peer.updateParty.sent).toHaveLength(1);
      }).pipe(asSymmyWorker),
    );

    suite.effect('preserves the native non-owned different-name conflict without broadening authority', () =>
      Effect.gen(function* nativeNameConflict() {
        reset();
        peer.organizationFacts.succeed(nameFacts({ currentAssertion: nameSelector, outcome: unprovenNameOutcome }));
        nameConflict('Current name cannot be changed by this source');
        const adapter = yield* nameAdapter;
        const result = yield* adapter.execute(nameInput());
        expect(result.status).toBe('conflict');
        expect(peer.updateParty.sent).toHaveLength(1);
        expect(peer.create.sent).toHaveLength(0);
        expect(peer.privacy.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );

    suite.effect('never refreshes the resolved revision or selector for an exact pinned retry', () =>
      Effect.gen(function* noNameRepinning() {
        reset();
        peer.organizationFacts.succeed(nameFacts());
        nameConflict('Pinned revision is stale');
        const recorded: (typeof SymmyPinnedEffectSchema.Type)[] = [];
        const adapter = yield* nameAdapter;
        const first = yield* adapter.execute({
          ...nameInput(),
          recordResolvedEffect: (resolved) =>
            Effect.sync(() => {
              recorded.push(resolved);
            }),
        });
        expect(first.status).toBe('conflict');
        const [resolved] = recorded;
        assert.isDefined(resolved);
        const pinned = yield* withOriginalRequest({ ...nameInput(), effect: resolved });
        const result = yield* adapter.execute({ ...pinned, recordResolvedEffect: () => Effect.die('Must not repin') });
        expect(result.status).toBe('conflict');
        expect(peer.organizationFacts.sent).toHaveLength(1);
        expect(peer.updateParty.bodies.map((body) => body.expectedRevision)).toEqual([7, 7]);
        expect(peer.updateParty.bodies.map((body) => body.expectedSourceNameAssertion)).toEqual([
          nameSelector,
          nameSelector,
        ]);
        const intent = yield* Schema.decodeUnknownEffect(
          SymmyPartyCommerceIntentSchema.pipe(Schema.toTaggedUnion('_tag')).cases.PartyUpdate,
        )(resolved.intent);
        const changedPayload = {
          ...resolved,
          intent: { ...intent, payload: { ...intent.payload, businessName: 'Different payload on the same key' } },
        };
        const rejected = yield* adapter.execute({ ...pinned, effect: changedPayload }).pipe(Effect.result);
        expect(Result.isFailure(rejected)).toBe(true);
        expect(peer.updateParty.sent).toHaveLength(2);
        expect(peer.organizationFacts.sent).toHaveLength(1);
      }).pipe(asSymmyWorker),
    );

    suite.effect('settles a name Party definitively cannot take, instead of retrying the delivery for ever', () =>
      Effect.gen(function* settledName() {
        const adapter = yield* nameAdapter;
        for (const [facts, status] of [
          [{ outcome: 'NOT_CURRENT_ORGANIZATION' as const }, 'denied'],
          [nameFacts({ currentAssertion: null, outcome: unprovenNameOutcome }), 'conflict'],
        ] as const) {
          reset();
          peer.organizationFacts.succeed(facts);
          expect(yield* adapter.execute(nameInput())).toMatchObject({ status });
          expect(peer.organizationFacts.sent).toHaveLength(1);
          expect(peer.updateParty.sent).toHaveLength(0);
          expect(peer.hashes).toHaveLength(0);
        }
      }).pipe(asSymmyWorker),
    );

    suite.effect('rejects missing parent, revoked authority and uncertain ownership before any name write', () =>
      Effect.gen(function* rejectUnboundName() {
        reset();
        const adapter = yield* nameAdapter;
        for (const candidate of [
          { ...nameInput(), dependencies: [] },
          { ...nameInput(), dependencies: [retailParent()] },
          { ...nameInput(), canExecuteNewEffects: false },
          { ...nameInput(), effect: { ...pendingNameEffect, dependsOn: [] } },
        ]) {
          expect(Result.isFailure(yield* adapter.execute(candidate).pipe(Effect.result))).toBe(true);
        }
        expect(peer.organizationFacts.sent).toHaveLength(0);
        const wrongTenant = yield* Schema.decodeUnknownEffect(OrganizationRecordFactsResponseSchema)({
          ...(yield* Schema.encodeEffect(OrganizationRecordFactsResponseSchema)(nameFacts())),
          partyRef: { ...canonicalPartyRef, tenantId: '10000000-0000-4000-8000-000000000099' },
        });
        peer.organizationFacts.succeed(wrongTenant);
        expect(Result.isFailure(yield* adapter.execute(nameInput()).pipe(Effect.result))).toBe(true);
        peer.organizationFacts.succeed(
          nameFacts({
            ...ownedName,
            sourceRecord: { ...ownedName.sourceRecord, recordId: 'another-customer' },
          }),
        );
        expect(Result.isFailure(yield* adapter.execute(nameInput()).pipe(Effect.result))).toBe(true);
        expect(peer.updateParty.sent).toHaveLength(0);
        expect(peer.hashes).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );
  });

  const addressSource = {
    effectId,
    identity: {
      issuer: 'internal-symmy',
      namespace: 'customers',
      occurrenceId: 'occurrence-1',
      recordId: 'customer-1',
      recordType: 'CUSTOMER',
      routeRef: routeId,
    },
    mappingRevision: 'mapping-1',
    order: 1,
    purposes: ['DELIVERY'],
    revision: 'source-1',
    routeRevision: 'route-1',
  };
  const savedAddressRef = {
    moduleId: 'commerce.customer-context',
    resourceId: '10000000-0000-4000-8000-000000000095',
    resourceType: 'commerce.customer-context.saved-address',
    tenantId,
  };
  const savedAddressEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    intent: {
      _tag: 'AddSavedAddress',
      payload: {
        origin: {
          kind: 'COMMERCE_ONLY',
          postalAddress: { addressLine1: 'Fixture Street 1', city: 'Prague', countryCode: 'CZ', postalCode: '11000' },
        },
        profile: { kind: 'RETAIL', profileRef: profile },
        purposes: ['DELIVERY'],
        reason: 'Explicit qualified delivery address',
        source: addressSource,
      },
    },
    ref: {
      ...effect.ref,
      operation: {
        entrypointKey: 'commerce.customer-context.add-saved-address',
        moduleId: 'commerce.customer-context',
        schemaVersion: '1',
      },
    },
  });
  const savedAddressAdapter = Effect.gen(function* savedAddressAdapter() {
    const adapters = yield* makeSymmyPartyCommerceAdapters;
    const adapter = adapters.find(
      (value) => value.operation.entrypointKey === savedAddressEffect.ref.operation.entrypointKey,
    );
    if (adapter === undefined) {
      return yield* symmyJobWorkerUnavailable();
    }
    return adapter;
  });
  describe('finite Saved Address owner dispatch', () => {
    suite.effect('writes the explicit purpose and source locator without inventing a native address ID', () =>
      Effect.gen(function* addAddress() {
        reset();
        peer.address.succeed(
          yield* Schema.decodeUnknownEffect(AddSavedAddressResultSchema)({
            address: {
              lifecycle: 'ACTIVE',
              origin: {
                kind: 'COMMERCE_ONLY',
                postalAddress: {
                  addressLine1: 'Fixture Street 1',
                  city: 'Prague',
                  countryCode: 'CZ',
                  postalCode: '11000',
                },
              },
              profile: { kind: 'RETAIL', profileRef: profile },
              purposes: ['DELIVERY'],
              revision: 1,
              savedAddressRef,
            },
            outcome: 'ADDED',
          }),
        );
        const adapter = yield* savedAddressAdapter;
        const result = yield* adapter.execute({
          ...input(),
          effect: savedAddressEffect,
          legalEntityId: sellingLegalEntityId,
        });
        expect(result.status).toBe('accepted_change');
        expect(peer.address.bodies[0]).toMatchObject({
          purposes: ['DELIVERY'],
          source: { effectId, identity: { occurrenceId: 'occurrence-1', recordId: 'customer-1' } },
        });
        const [addressRequest] = peer.address.bodies;
        assert.isDefined(addressRequest);
        expect(addressRequest.source?.nativeAddressId).toBeUndefined();
        expect(peer.order).toEqual(['pin-request']);
      }).pipe(asSymmyWorker),
    );
    suite.effect('recovers an original reused result without creating another address', () =>
      Effect.gen(function* recoveredAddress() {
        reset();
        peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
        const original = yield* withOriginalRequest({
          ...input(),
          effect: savedAddressEffect,
          legalEntityId: sellingLegalEntityId,
        });
        peer.addressReceipt.succeed(
          yield* Schema.decodeUnknownEffect(SavedAddressSourceReceiptResponseSchema)({
            _tag: 'RECEIPT',
            receipt: {
              actionInvocationId: invocationId,
              clearedDefaults: [],
              operation: 'ADD',
              outcome: 'REUSED',
              profile: { kind: 'RETAIL', profileRef: profile },
              requestHash: original.originalRequestHash,
              revision: 1,
              savedAddressRef,
            },
          }),
        );
        const adapter = yield* savedAddressAdapter;
        const result = yield* adapter.recover(original);
        expect(result).toMatchObject({ outcome: { status: 'accepted_no_change' }, status: 'settled' });
        expect(peer.address.sent).toHaveLength(0);
        expect(peer.addressReceipt.bodies[0]).toMatchObject({
          actionInvocationId: invocationId,
          actionKey: 'commerce.customer-context.add-saved-address',
          requestHash: original.originalRequestHash,
          source: { identity: { recordId: 'customer-1' } },
        });
      }).pipe(asSymmyWorker),
    );
  });

  const commerceOnlyPostalAddress = {
    addressLine1: 'Fixture Street 1',
    city: 'Prague',
    countryCode: 'CZ',
    postalCode: '11000',
  };
  const profileAddressEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    dependsOn: [{ effectKey: 'ensure-profile', itemKey: 'customer-1' }],
    effectKey: 'address-add',
    intent: {
      _tag: 'AddSavedRetailAddressFromProfileEffect',
      fromProfileEffect: { effectKey: 'ensure-profile', itemKey: 'customer-1' },
      payload: {
        postalAddress: commerceOnlyPostalAddress,
        purposes: ['DELIVERY'],
        reason: 'Explicit qualified delivery address',
        source: addressSource,
      },
    },
    ref: { ...effect.ref, operation: savedAddressEffect.ref.operation },
  });
  const profileParent = (
    status: 'accepted_change' | 'accepted_no_change' | 'conflict',
  ): SymmyEffectAdapterInput['dependencies'][number] => ({
    effect: retailDependencyEffect,
    itemKey: 'customer-1',
    outcome: Option.some({ effectId: effect.ref.effectId, owner: 'commerce.customer-context', status }),
    ownerReceipt: Option.some(
      Schema.decodeUnknownSync(SymmyPartyCommerceOwnerReceiptSchema)({
        _tag: 'RetailProfileEnsured',
        partyRef: canonicalPartyRef,
        profileRef: profile,
      }),
    ),
    state: 'settled',
    version: 1,
  });
  describe('Commerce-only Saved Address resolved from its profile effect', () => {
    suite.effect('persists the AddSavedAddress it resolved from the profile receipt before the native write', () =>
      Effect.gen(function* resolvedAddress() {
        reset();
        peer.address.succeed(
          yield* Schema.decodeUnknownEffect(AddSavedAddressResultSchema)({
            address: {
              lifecycle: 'ACTIVE',
              origin: { kind: 'COMMERCE_ONLY', postalAddress: commerceOnlyPostalAddress },
              profile: { kind: 'RETAIL', profileRef: profile },
              purposes: ['DELIVERY'],
              revision: 1,
              savedAddressRef,
            },
            outcome: 'ADDED',
          }),
        );
        const adapter = yield* savedAddressAdapter;
        const recorded: unknown[] = [];
        // An existing profile ends accepted without change: the address still goes to it, never to a second profile.
        const result = yield* adapter.execute({
          ...input(),
          dependencies: [profileParent('accepted_no_change')],
          effect: profileAddressEffect,
          legalEntityId: sellingLegalEntityId,
          recordResolvedEffect: (value) =>
            Effect.sync(() => {
              recorded.push(value);
            }),
        });
        expect(result.status).toBe('accepted_change');
        expect(recorded).toMatchObject([
          {
            intent: {
              _tag: 'AddSavedAddress',
              payload: {
                origin: { kind: 'COMMERCE_ONLY', postalAddress: commerceOnlyPostalAddress },
                profile: { kind: 'RETAIL', profileRef: { resourceId: profile.resourceId } },
                source: { effectId, identity: { occurrenceId: 'occurrence-1', recordId: 'customer-1' } },
              },
            },
          },
        ]);
        expect(peer.address.bodies[0]).toMatchObject({
          origin: { kind: 'COMMERCE_ONLY' },
          profile: { kind: 'RETAIL', profileRef: { resourceId: profile.resourceId } },
        });
      }).pipe(asSymmyWorker),
    );

    suite.effect('writes nothing when the profile effect was not accepted', () =>
      Effect.gen(function* unacceptedProfile() {
        reset();
        const adapter = yield* savedAddressAdapter;
        const result = yield* adapter
          .execute({
            ...input(),
            dependencies: [profileParent('conflict')],
            effect: profileAddressEffect,
            legalEntityId: sellingLegalEntityId,
          })
          .pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(true);
        expect(peer.address.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );

    suite.effect('finds nothing committed for an unresolved address and never recovers by itself', () =>
      Effect.gen(function* noRecovery() {
        reset();
        const adapter = yield* savedAddressAdapter;
        const result = yield* adapter.recover({
          ...input(),
          dependencies: [profileParent('accepted_change')],
          effect: profileAddressEffect,
          legalEntityId: sellingLegalEntityId,
        });
        expect(result).toEqual({ status: 'not_committed' });
        const revoked = yield* adapter.recover({
          ...input(),
          canExecuteNewEffects: false,
          dependencies: [profileParent('accepted_change')],
          effect: profileAddressEffect,
          legalEntityId: sellingLegalEntityId,
        });
        expect(revoked).toEqual({ status: 'unavailable' });
        expect(peer.address.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );
  });

  /** Each entry is one tenant-scoped ledger transaction of the real worker, in the order it is made. */
  const contactLedger = () => {
    const calls: string[] = [];
    const note = (call: string) =>
      Effect.sync(() => {
        calls.push(call);
      });
    const base = input();
    const ledgerInput: SymmyEffectAdapterInput = {
      ...base,
      effect: addContactEffect,
      readOriginalActionInvocation: (query) =>
        note('read').pipe(Effect.andThen(base.readOriginalActionInvocation(query))),
      recordInvocationId: (id) => note(`invocation:${id}`),
      recordOwnerReceipt: (receipt) => note('actionInvocationId' in receipt ? 'receipt:proven' : 'receipt:reply'),
      recordOwnerRequest: () => note('pin'),
    };
    return { calls, ledgerInput };
  };
  describe('contact point ledger round trips', () => {
    const contactReply = Schema.decodeUnknownSync(AddContactPointResultSchema)({
      contactPointRef,
      current: true,
      end: null,
      partyRef: canonicalPartyRef,
      privacyClassification: 'PERSONAL',
      provenance: { authoritative: false, method: 'PROVIDER_OBSERVATION', source: 'EXTERNAL_EVIDENCE' },
      recordedAt: '2026-11-07T00:00:00.000Z',
      revision: 1,
      sourceChanged: false,
      state: 'ACTIVE',
      storedPartyRef: canonicalPartyRef,
      validFrom: '2026-11-07T00:00:00.000Z',
      validTo: null,
      value: {
        displayValue: 'Grace.Hopper@Example.test',
        lookupValue: 'grace.hopper@example.test',
        preferred: true,
        type: 'EMAIL',
      },
    });
    const contactReceipt = (actionInvocationId: string) =>
      Schema.decodeUnknownSync(PartySourceEffectReceiptResponseSchema)({
        actionInvocationId,
        operation: 'ADD_CONTACT_POINT',
        outcome: 'COMMITTED',
        result: { changed: false, contactPointRef, partyRef: canonicalPartyRef, revision: 1 },
      });
    const contactAdapter = makeSymmyPartyCommerceAdapters.pipe(
      Effect.flatMap((adapters) =>
        Effect.fromNullishOr(
          adapters.find(
            (candidate) => candidate.operation.entrypointKey === addContactEffect.ref.operation.entrypointKey,
          ),
        ),
      ),
    );
    suite.effect('settles an acknowledged identical contact after proving its invocation once', () =>
      Effect.gen(function* acknowledgedContact() {
        reset();
        const { calls, ledgerInput } = contactLedger();
        const adapter = yield* contactAdapter;
        for (const [sourceChanged, status] of [
          [false, 'accepted_no_change'],
          [true, 'accepted_change'],
        ] as const) {
          calls.length = 0;
          peer.addContact.succeed({ ...contactReply, sourceChanged });
          expect(yield* adapter.execute(ledgerInput)).toMatchObject({ status });
          expect(calls).toEqual(['pin', 'receipt:reply', 'read', `invocation:${invocationId}`]);
        }
        // One Gateway credential and one write per contact; reading the receipt back made it four calls.
        expect(peer.addContact.sent).toHaveLength(2);
        expect(peer.gateway).toHaveLength(2);
        expect(peer.receipt.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );

    suite.effect('leaves a saved reply that does not say what changed to recovery from the committed receipt', () =>
      Effect.gen(function* earlierContactReply() {
        reset();
        const { sourceChanged: _sourceChanged, ...earlierReply } = contactReply;
        peer.addContact.succeed(earlierReply);
        const { calls, ledgerInput } = contactLedger();
        const adapter = yield* contactAdapter;
        expect(Result.isFailure(yield* adapter.execute(ledgerInput).pipe(Effect.result))).toBe(true);
        expect(calls).toEqual(['pin', 'receipt:reply', 'read', `invocation:${invocationId}`]);
        expect(peer.receipt.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );

    suite.effect('recovers a committed contact after proving its invocation once, without another write', () =>
      Effect.gen(function* recoveredContact() {
        reset();
        peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
        peer.receipt.succeed(contactReceipt(invocationId));
        const { calls, ledgerInput } = contactLedger();
        const adapter = yield* contactAdapter;
        const original = yield* withOriginalRequest(ledgerInput);
        expect(yield* adapter.recover(original)).toMatchObject({
          outcome: { status: 'accepted_no_change' },
          status: 'settled',
        });
        expect(calls).toEqual(['read', `invocation:${invocationId}`, 'receipt:proven']);
        expect(peer.addContact.sent).toHaveLength(0);
        expect(peer.receipt.sent).toHaveLength(1);
        expect(peer.gateway).toHaveLength(1);
      }).pipe(asSymmyWorker),
    );

    suite.effect.each(['running', 'other invocation'] as const)(
      'keeps an acknowledged contact uncertain on %s',
      (mismatch) =>
        Effect.gen(function* unprovenContact() {
          reset();
          peer.fact = { actionInvocationId: invocationId, status: mismatch === 'running' ? 'running' : 'succeeded' };
          peer.addContact.succeed(contactReply);
          const otherInvocationId = '10000000-0000-4000-8000-000000000099';
          const { calls, ledgerInput } = contactLedger();
          const adapter = yield* contactAdapter;
          const result = yield* adapter
            .execute(
              mismatch === 'other invocation'
                ? { ...ledgerInput, originalInvocationId: otherInvocationId }
                : ledgerInput,
            )
            .pipe(Effect.result);
          expect(Result.isFailure(result)).toBe(true);
          expect(calls).toContain('receipt:reply');
          expect(calls).not.toContain(`invocation:${invocationId}`);
          expect(peer.receipt.sent).toHaveLength(0);
        }).pipe(asSymmyWorker),
    );
  });

  suite.effect('settles an ended Contact from its reply and reads no receipt', () =>
    Effect.gen(function* acknowledgedContactEnd() {
      reset();
      peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
      peer.endContact.succeed(
        yield* Schema.decodeUnknownEffect(EndContactPointResultSchema)({
          contactPointRef,
          current: false,
          end: {
            effectiveEnd: '2026-11-07T00:00:00.000Z',
            endedByActionInvocationId: invocationId,
            endedByPrincipalId: executorPrincipalId,
            provenance: { evidenceReferences: [], method: 'PROVIDER_OBSERVATION', source: 'EXTERNAL_EVIDENCE' },
            reason: 'Explicit end',
            recordedAt: '2026-11-07T00:00:00.000Z',
          },
          partyRef: canonicalPartyRef,
          privacyClassification: 'PERSONAL',
          provenance: { authoritative: false, method: 'PROVIDER_OBSERVATION', source: 'EXTERNAL_EVIDENCE' },
          recordedAt: '2026-11-07T00:00:00.000Z',
          revision: 2,
          sourceChanged: true,
          state: 'ENDED',
          storedPartyRef: canonicalPartyRef,
          validFrom: '2026-11-06T00:00:00.000Z',
          validTo: '2026-11-07T00:00:00.000Z',
          value: {
            displayValue: 'fixture@example.test',
            lookupValue: 'fixture@example.test',
            preferred: false,
            type: 'EMAIL',
          },
        }),
      );
      const adapters = yield* makeSymmyPartyCommerceAdapters;
      const adapter = adapters.find(
        (value) => value.operation.entrypointKey === endContactEffect.ref.operation.entrypointKey,
      );
      if (adapter === undefined) {
        return yield* symmyJobWorkerUnavailable();
      }
      expect(yield* adapter.execute({ ...input(), effect: endContactEffect })).toMatchObject({
        status: 'accepted_change',
      });
      expect(peer.endContact.sent).toHaveLength(1);
      expect(peer.gateway).toHaveLength(1);
      expect(peer.receipt.sent).toHaveLength(0);
      return yield* Effect.void;
    }).pipe(asSymmyWorker),
  );

  suite.effect(
    'does not acquire a credential or execute an already normalized new effect after admission authority is revoked',
    () =>
      Effect.gen(function* nativeRevoked() {
        reset();
        const adapter = yield* createAdapter;
        const result = yield* adapter.execute({ ...input(), canExecuteNewEffects: false }).pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(true);
        expect(peer.gateway).toHaveLength(0);
        expect(peer.create.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
  );

  const resolvedRetailEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...retailDependencyEffect,
    dependsOn: [],
    intent: Match.value(Schema.decodeUnknownSync(SymmyPartyCommerceIntentSchema)(retailDependencyEffect.intent)).pipe(
      Match.tag('EnsureRetailProfileFromParty', (intent) => ({
        _tag: 'EnsureRetailProfile',
        payload: { ...intent.payload, subject: { ...intent.payload.subject, partyRef: canonicalPartyRef } },
      })),
      Match.orElse(() => {}),
    ),
  });
  suite.effect(
    'uses only independently guarded minimal Retail creation receipt after a forbidden full profile Read',
    () =>
      Effect.gen(function* minimalCreationRecovery() {
        reset();
        peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
        const nativeIntent = yield* Schema.decodeUnknownEffect(SymmyPartyCommerceIntentSchema)(
          resolvedRetailEffect.intent,
        );
        const originalIntent = Match.value(nativeIntent).pipe(
          Match.tag('EnsureRetailProfile', (intent) => intent.payload),
          Match.orElse(() => {}),
        );
        const minimalReceipt = CustomerProfileSourceResponseSchema.pipe(Schema.toTaggedUnion('_tag')).cases
          .MINIMAL_RECEIPT;
        const decodeMinimalReceipt = Schema.decodeUnknownEffect(minimalReceipt);
        const minimal = yield* decodeMinimalReceipt({
          _tag: 'MINIMAL_RECEIPT',
          currentAdmission: {
            outcome: 'SOURCE_PERSON_CURRENT',
            partyRef: canonicalPartyRef,
            partyRevision: 1,
            sourceActionInvocationId: '10000000-0000-4000-8000-000000000097',
            sourceDecisionRef: created.decisionRef,
            sourceReference: {
              occurrenceId: 'occurrence-1',
              recordId: 'customer-1',
              source: { issuer: 'internal-symmy', namespace: 'customers', recordType: 'CUSTOMER', routeRef: routeId },
            },
          },
          receipt: {
            actionInvocationId: invocationId,
            actorPrincipalId: executorPrincipalId,
            intent: originalIntent,
            profileKind: 'RETAIL',
            recordedAt: '2026-11-07T00:00:00.000Z',
            result: {
              outcome: 'PROFILE_CREATED',
              profileRef: profile,
              revision: 1,
              sourceEffect: { effectId, replayed: false },
              state: 'ACTIVE',
            },
          },
        });
        const forbidFull = () =>
          peer.profileReceipt.failOnce(
            CustomerProfileSourceForbiddenProblemSchema,
            CustomerProfileSourceForbiddenProblemSchema.make({
              detail: 'Exact full profile read currently forbidden',
              status: 403,
              title: 'Forbidden',
              type: 'about:blank',
            }),
          );
        forbidFull().succeedOnce(minimal);
        const adapter = yield* retailDependencyAdapter;
        const result = yield* adapter.recover(
          yield* withOriginalRequest({ ...input(), effect: resolvedRetailEffect, legalEntityId: sellingLegalEntityId }),
        );
        expect(result).toMatchObject({ outcome: { status: 'accepted_change' }, status: 'settled' });
        expect(peer.retail.sent).toHaveLength(0);
        expect(peer.profileReceipt.bodies.map((body) => body.mode)).toEqual(['RECEIPT', 'MINIMAL_RECEIPT']);
        forbidFull().succeedOnce(
          yield* decodeMinimalReceipt({
            ...minimal,
            receipt: { ...minimal.receipt, actionInvocationId: '10000000-0000-4000-8000-000000000097' },
          }),
        );
        expect(
          yield* adapter.recover(
            yield* withOriginalRequest({
              ...input(),
              effect: resolvedRetailEffect,
              legalEntityId: sellingLegalEntityId,
            }),
          ),
        ).toMatchObject({ status: 'unavailable' });
      }).pipe(asSymmyWorker),
  );
  suite.effect('does not treat an unavailable full profile receipt as absence or issue another write', () =>
    Effect.gen(function* unavailableProfileRecovery() {
      reset();
      peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
      peer.profileReceipt.fail(
        CustomerProfileSourceUnavailableProblemSchema,
        CustomerProfileSourceUnavailableProblemSchema.make({
          detail: 'Owner context unavailable',
          retryable: true,
          status: 503,
          title: 'Unavailable',
          type: 'about:blank',
        }),
      );
      const adapter = yield* retailDependencyAdapter;
      const result = yield* adapter
        .recover(
          yield* withOriginalRequest({ ...input(), effect: resolvedRetailEffect, legalEntityId: sellingLegalEntityId }),
        )
        .pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
      expect(peer.profileReceipt.sent).toHaveLength(1);
      expect(peer.retail.sent).toHaveLength(0);
    }).pipe(asSymmyWorker),
  );

  suite.effect('settles the native group meaning-change refusal as conflict without retry or receipt lookup', () =>
    Effect.gen(function* definiteMeaningConflict() {
      reset();
      peer.updateGroup.fail(
        UpdateCustomerGroupActionIneligibleProblemSchema,
        UpdateCustomerGroupActionIneligibleProblemSchema.make({
          code: 'customer_group_definition_change_requires_new_group',
          detail: 'A changed group meaning requires a new group',
          status: 422,
          title: 'Ineligible',
          type: 'about:blank',
        }),
      );
      const groupRef = {
        moduleId: 'commerce.customer-context',
        resourceId: '10000000-0000-4000-8000-000000000098',
        resourceType: 'commerce.customer-context.customer-group',
        tenantId,
      };
      const selected = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
        ...effect,
        intent: {
          _tag: 'CustomerGroupUpdate',
          payload: {
            description: 'Explicit fixture group',
            expectedRevision: 1,
            groupRef,
            membershipCriteria: 'Changed source membership rule',
            name: 'Fixture group',
            purpose: 'Internal fixture classification',
            reason: 'Source changed the meaning',
            source: {
              definitionEvidence: { kind: 'SOURCE_RECORD', reference: 'internal:group-source', revision: 'source-2' },
              effectId,
              issuer: 'internal-symmy',
              mappingRevision: 'mapping-1',
              namespace: 'customers',
              order: 1,
              recordId: 'customer-1',
              revision: 'source-2',
              route: { id: routeId, revision: 'route-1' },
              sourceCode: 'FIXTURE_GROUP',
            },
          },
        },
        ref: {
          ...effect.ref,
          operation: {
            entrypointKey: 'commerce.customer-context.update-customer-group',
            moduleId: 'commerce.customer-context',
            schemaVersion: '1',
          },
          originalTarget: groupRef,
        },
      });
      const adapters = yield* makeSymmyPartyCommerceAdapters;
      const adapter = adapters.find((value) => value.operation.entrypointKey === selected.ref.operation.entrypointKey);
      if (adapter === undefined) {
        return yield* symmyJobWorkerUnavailable();
      }
      const result = yield* adapter.execute({ ...input(), effect: selected, legalEntityId: sellingLegalEntityId });
      expect(result.status).toBe('conflict');
      expect(peer.updateGroup.sent).toHaveLength(1);
      expect(peer.factReads).toBe(0);
      return yield* Effect.void;
    }).pipe(asSymmyWorker),
  );

  const groupReplayEffectId = '10000000-0000-4000-8000-000000000031';
  const groupReplayItemId = '10000000-0000-4000-8000-000000000033';
  const groupReplayPayload = {
    businessCode: 'INTERNAL_SYNC_GROUP',
    description: 'Explicit internal group',
    initialState: 'ACTIVE',
    meaningKey: 'internal.sync-group',
    membershipCriteria: 'Explicitly named internal customers',
    name: 'Internal sync group',
    purpose: 'Internal classification',
    reason: 'Explicit source definition',
    source: {
      definitionEvidence: { kind: 'SOURCE_RECORD', reference: 'group-1', revision: 'source-1' },
      effectId: groupReplayEffectId,
      issuer: 'internal-symmy',
      mappingRevision: 'mapping-1',
      namespace: 'groups',
      order: 1,
      recordId: 'group-1',
      revision: 'source-1',
      route: { id: routeId, revision: 'route-1' },
      sourceCode: 'group-1',
    },
  };
  /** The exact retry of a synchronous group admission whose create committed. */
  const replayedGroupAdmission = Schema.decodeUnknownSync(AdmitSymmySyncResultSchema)({
    admissionId: '10000000-0000-4000-8000-000000000032',
    legalEntityId: sellingLegalEntityId,
    plan: {
      items: [
        {
          effects: [
            {
              authContextRef: fixtureAuthContextRef,
              effectKey: 'customer-group-create',
              executorBindingIncarnation: '10000000-0000-4000-8000-000000000007',
              executorPrincipalId,
              intent: { _tag: 'CustomerGroupCreate', payload: groupReplayPayload },
              itemId: groupReplayItemId,
              ref: {
                effectId: groupReplayEffectId,
                mappingVersion: 'mapping-1',
                occurrence: {
                  occurrenceId: 'group-occurrence-1',
                  record: {
                    entityKind: 'CUSTOMER_GROUP',
                    issuerId: 'internal-symmy',
                    route: { integrationRouteId: routeId, tenantId },
                    sourceNamespace: 'groups',
                    sourceRecordId: 'group-1',
                  },
                },
                operation: {
                  entrypointKey: 'commerce.customer-context.create-customer-group',
                  moduleId: 'commerce.customer-context',
                  schemaVersion: '1',
                },
                routeRevision: 'route-1',
              },
              requestHash: 'a'.repeat(64),
            },
          ],
          itemId: groupReplayItemId,
          itemKey: 'customer-group-0',
          unsupportedBranches: [],
        },
      ],
    },
    replayed: true,
    tenantId,
  });
  const groupReplayGroup = {
    businessCode: groupReplayPayload.businessCode,
    currentDefinition: {
      changeKind: 'CREATED',
      description: groupReplayPayload.description,
      membershipCriteria: groupReplayPayload.membershipCriteria,
      name: groupReplayPayload.name,
      purpose: groupReplayPayload.purpose,
      reason: groupReplayPayload.reason,
      recordedAt: '2026-11-07T00:00:00.000Z',
      revision: 1,
    },
    currentState: 'ACTIVE',
    definitionHistory: [],
    groupRef: {
      moduleId: 'commerce.customer-context',
      resourceId: '10000000-0000-4000-8000-000000000034',
      resourceType: 'commerce.customer-context.customer-group',
      tenantId,
    },
    lifecycleHistory: [],
    meaningKey: groupReplayPayload.meaningKey,
    revision: 1,
  };
  const groupReplayReceipt = Schema.decodeUnknownSync(CustomerGroupDefinitionSourceResponseSchema)({
    _tag: 'RECEIPT',
    created: true,
    group: groupReplayGroup,
    operation: 'CREATE',
    originalIntent: groupReplayPayload,
    source: groupReplayPayload.source,
  });
  /** What a current definition read would answer for the same group: never the answer to an exact retry. */
  const groupReplayCurrent = Schema.decodeUnknownSync(CustomerGroupDefinitionSourceResponseSchema)({
    _tag: 'CURRENT',
    group: groupReplayGroup,
    source: groupReplayPayload.source,
  });
  const replayGroupAdmission = Effect.gen(function* replayGroupAdmission() {
    const adapters = yield* makeSymmyPartyCommerceAdapters;
    return yield* executeSymmySyncAdmission(replayedGroupAdmission, symmyWorkerCompositionRevision).pipe(
      Effect.provideService(SymmyEffectAdapters, { adapters }),
      Effect.provideService(SymmySyncOriginalInvocationFacts, {
        read: () => Effect.succeed(Option.some({ actionInvocationId: invocationId, status: 'succeeded' })),
      }),
    );
  });
  const definitionsUnavailable = problemReply(
    CustomerGroupDefinitionSourceUnavailableProblemSchema,
    CustomerGroupDefinitionSourceUnavailableProblemSchema.make({
      detail: 'Group definitions unavailable',
      retryable: true,
      status: 503,
      title: 'Unavailable',
      type: 'about:blank',
    }),
  );
  // A synchronous admission stores no effect outcome: its exact retry asks Commerce for the receipt of each effect.
  describe('exact synchronous Group retry', () => {
    suite.effect('is answered from the Commerce receipt while a current definition read would be unavailable', () =>
      Effect.gen(function* receiptWithoutCurrentRead() {
        reset();
        peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
        // Commerce answers each read by its mode: the receipt read answers, a current definition read is unavailable.
        peer.groupDefinition.answerBy(({ mode }) =>
          mode === 'RECEIPT' ? peer.groupDefinition.success(groupReplayReceipt) : definitionsUnavailable,
        );
        const result = yield* replayGroupAdmission;
        expect(result.items[0].effects).toEqual([
          { effectId: groupReplayEffectId, owner: 'commerce.customer-context', status: 'accepted_change' },
        ]);
        expect(peer.groupDefinition.bodies.map(({ mode }) => mode)).toEqual(['RECEIPT']);
      }).pipe(overSymmyPeers),
    );
    suite.effect('answers indeterminate, never a wrong result, while the Commerce receipt read is unavailable', () =>
      Effect.gen(function* receiptUnavailable() {
        reset();
        peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
        // The receipt read is unavailable; a current definition read would answer the group as it now stands.
        peer.groupDefinition.answerBy(({ mode }) =>
          mode === 'RECEIPT' ? definitionsUnavailable : peer.groupDefinition.success(groupReplayCurrent),
        );
        const result = yield* replayGroupAdmission;
        expect(result.items[0].effects).toEqual([
          { effectId: groupReplayEffectId, owner: 'commerce.customer-context', status: 'indeterminate' },
        ]);
        expect(peer.groupDefinition.bodies.map(({ mode }) => mode)).toEqual(['RECEIPT']);
      }).pipe(overSymmyPeers),
    );
  });

  suite.effect('never settles a successful native ACK without the actual succeeded Core identity', () =>
    Effect.gen(function* absentNativeFact() {
      reset();
      peer.exposeCommittedAckFact = false;
      peer.create.succeed(created);
      const adapter = yield* createAdapter;
      const result = yield* adapter.execute(input()).pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
      expect(peer.create.sent).toHaveLength(1);
      expect(peer.receipt.sent).toHaveLength(0);
      expect(peer.factReads).toBe(1);
    }).pipe(asSymmyWorker),
  );

  suite.effect(
    'pins the accepted company semantic witness before CAS, executor identity, hash and native Onboard',
    () =>
      Effect.gen(function* companyWitnessBeforeNativeWrite() {
        reset();
        const source = { issuer: 'internal-symmy', namespace: 'customers', recordType: 'CUSTOMER', routeRef: routeId };
        const party = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
          ...effect,
          intent: {
            _tag: 'PartyCreate',
            payload: {
              candidate: {
                businessName: 'Internal Company',
                evidenceRefs: [],
                officialIdentifiers: [],
                partyType: 'ORGANIZATION',
                provenance: { method: 'CLIENT_SOURCE_ASSERTION', source: routeId },
                subjectEvidence: [
                  {
                    kind: 'CLIENT_SOURCE_ASSERTION',
                    observedSubject: 'ORGANIZATION',
                    occurrenceId: 'occurrence-1',
                    recordId: 'customer-1',
                    source,
                    sourceObservedAt: '2026-11-07T00:00:00.000Z',
                    statement: OrganizationBusinessSourceStatement,
                    subjectKey: 'customer-1',
                  },
                ],
                validFrom: '2026-11-07T00:00:00.000Z',
              },
            },
          },
        });
        const onboard = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
          ...effect,
          dependsOn: [{ effectKey: effect.effectKey, itemKey: 'customer-1' }],
          effectKey: 'onboard',
          intent: {
            _tag: 'OnboardCounterpartyCustomerFromParty',
            fromPartyEffect: { effectKey: effect.effectKey, itemKey: 'customer-1' },
            payload: {
              counterpartyProvenance: {
                evidenceReference: 'customer-1',
                method: 'APPROVED_COMMERCIAL_RELATIONSHIP',
                reason: OrganizationBusinessCounterpartyContextReason,
                source: routeId,
              },
              customerEvidence: {
                evidenceReference: 'customer-1',
                method: 'APPROVED_PURCHASING_RELATIONSHIP',
                reason: OrganizationBusinessCustomerRoleReason,
                source: routeId,
              },
              sourceReference: { occurrenceId: 'occurrence-1', recordId: 'customer-1', source },
              validFrom: '2026-11-07T00:00:00.000Z',
            },
          },
          ref: {
            ...effect.ref,
            effectId: '10000000-0000-4000-8000-000000000099',
            operation: {
              entrypointKey: 'party.registry.counterparty-customer-onboard',
              moduleId: 'party.registry',
              schemaVersion: '1',
            },
          },
        });
        const plan = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({
          items: [{ effects: [party, onboard], itemId: effect.itemId, itemKey: 'customer-1' }],
        });
        const counterpartyRef = {
          moduleId: 'party.registry',
          resourceId: '10000000-0000-4000-8000-000000000097',
          resourceType: 'party.registry.counterparty',
          tenantId,
        };
        const nativeResult = yield* Schema.decodeUnknownEffect(CounterpartyCustomerOnboardResultSchema)({
          counterpartyCreated: true,
          counterpartyRef,
          legalEntityRef: {
            moduleId: 'core.identity',
            resourceId: sellingLegalEntityId,
            resourceType: 'core.identity.legal-entity',
            tenantId,
          },
          partyRef: canonicalPartyRef,
          rolePeriodCreated: true,
          rolePeriodRef: {
            moduleId: 'party.registry',
            resourceId: '10000000-0000-4000-8000-000000000096',
            resourceType: 'party.registry.counterparty-role-period',
            tenantId,
          },
          roleType: 'CUSTOMER',
          validFrom: '2026-11-07T00:00:00.000Z',
          validTo: null,
        });
        peer.onboard.answer(() => {
          peer.order.push('owner-write');
          return nativeResult;
        });
        const adapters = yield* makeSymmyPartyCommerceAdapters;
        const adapter = adapters.find(
          (candidate) => candidate.operation.entrypointKey === onboard.ref.operation.entrypointKey,
        );
        if (adapter === undefined) {
          return yield* symmyJobWorkerUnavailable();
        }
        const recorded: unknown[] = [];
        const result = yield* adapter.execute({
          ...input(),
          acceptedPlan: plan,
          dependencies: [
            {
              ...retailParent(),
              effect: party,
              outcome: Option.some({
                effectId: party.ref.effectId,
                owner: 'party.registry',
                status: 'accepted_no_change',
              }),
              ownerReceipt: Option.some({ _tag: 'PartyMatched', partyRef: canonicalPartyRef }),
            },
          ],
          effect: onboard,
          legalEntityId: sellingLegalEntityId,
          recordResolvedEffect: (value) =>
            Effect.sync(() => {
              recorded.push(value);
              peer.order.push('resolve');
            }),
        });
        expect(result.status).toBe('accepted_change');
        expect(peer.order).toEqual(['resolve', 'pin-request', 'owner-write']);
        expect(recorded).toMatchObject([
          {
            intent: {
              _tag: 'OnboardCounterpartyCustomer',
              payload: {
                partyRef: canonicalPartyRef,
                sourceOrganizationWitness: {
                  effectId: onboard.ref.effectId,
                  originalAdmissionInvocationId: context.originatorInvocationId,
                  semanticProjectionVersion: OrganizationBusinessOnboardTemplateProjectionVersion,
                },
              },
            },
          },
        ]);
        const [onboardRequest] = peer.onboard.bodies;
        assert.isDefined(onboardRequest);
        expect(onboardRequest.sourceOrganizationWitness?.semanticInputDigest).toMatch(/^[a-f0-9]{64}$/u);
        peer.receipt.succeed(
          yield* Schema.decodeUnknownEffect(PartySourceEffectReceiptResponseSchema)({
            actionInvocationId: invocationId,
            operation: 'ONBOARD_COUNTERPARTY_CUSTOMER',
            outcome: 'COMMITTED',
            result: yield* Schema.encodeEffect(CounterpartyCustomerOnboardResultSchema)(nativeResult),
          }),
        );
        const resolved = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)(recorded[0]);
        for (const priorRefs of [
          {},
          { legalEntityRef: nativeResult.legalEntityRef },
          { rolePeriodRef: nativeResult.rolePeriodRef },
        ]) {
          const originalOwnerReceipt = yield* Schema.decodeUnknownEffect(SymmyPartyCommerceOwnerReceiptSchema)({
            _tag: 'CounterpartyCustomerOnboarded',
            counterpartyRef,
            partyRef: canonicalPartyRef,
            ...priorRefs,
          });
          const receipts: unknown[] = [];
          const recovered = yield* adapter.recover(
            yield* withOriginalRequest({
              ...input(),
              effect: resolved,
              legalEntityId: sellingLegalEntityId,
              originalOwnerReceipt,
              recordOwnerReceipt: recordInto(receipts),
            }),
          );
          expect(recovered.status).toBe('settled');
          expect(receipts).toHaveLength(1);
          expect(receipts[0]).toEqual({ ...originalOwnerReceipt, actionInvocationId: invocationId });
          expect(Object.hasOwn(receipts[0] ?? {}, 'rolePeriodRef')).toBe(Object.hasOwn(priorRefs, 'rolePeriodRef'));
        }
        expect(peer.onboard.sent).toHaveLength(1);
        return yield* Effect.void;
      }).pipe(asSymmyWorker),
  );

  const customerOnboardEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    dependsOn: [effect.effectKey],
    effectKey: 'onboard-customer',
    intent: {
      _tag: 'OnboardCounterpartyCustomerFromParty',
      fromPartyEffect: { effectKey: effect.effectKey, itemKey: 'customer-1' },
      payload: {
        counterpartyProvenance: {
          evidenceReference: 'customer-1',
          method: 'SIGNED_CONTRACT',
          reason: 'Internal commercial agreement',
          source: routeId,
        },
        customerEvidence: { evidenceReference: 'customer-1', method: 'BINDING_ORDER', source: routeId },
        sourceReference: {
          occurrenceId: 'occurrence-1',
          recordId: 'customer-1',
          source: { issuer: 'internal-symmy', namespace: 'customers', recordType: 'CUSTOMER', routeRef: routeId },
        },
        validFrom: '2026-11-07T00:00:00.000Z',
      },
    },
    ref: {
      ...effect.ref,
      operation: {
        entrypointKey: 'party.registry.counterparty-customer-onboard',
        moduleId: 'party.registry',
        schemaVersion: '1',
      },
    },
  });
  const requests = (
    adapters: Effect.Success<typeof makeSymmyPartyCommerceAdapters>,
    effectInput: SymmyEffectAdapterInput,
    status = 'accepted_change',
  ) =>
    Effect.gen(function* effectRequests() {
      reset();
      peer.create.succeed(created);
      peer.organizationFacts.succeed(nameFacts());
      peer.updateParty.succeed(nameResult(8));
      peer.onboard.succeed(
        yield* Schema.decodeUnknownEffect(CounterpartyCustomerOnboardResultSchema)({
          counterpartyCreated: true,
          counterpartyRef: { ...canonicalPartyRef, resourceType: 'party.registry.counterparty' },
          legalEntityRef: {
            moduleId: 'core.identity',
            resourceId: sellingLegalEntityId,
            resourceType: 'core.identity.legal-entity',
            tenantId,
          },
          partyRef: canonicalPartyRef,
          rolePeriodCreated: true,
          rolePeriodRef: { ...canonicalPartyRef, resourceType: 'party.registry.counterparty-role-period' },
          roleType: 'CUSTOMER',
          validFrom: '2026-11-07T00:00:00.000Z',
          validTo: null,
        }),
      );
      peer.retail.succeed(
        yield* Schema.decodeUnknownEffect(EnsureRetailCustomerProfileResultSchema)({
          outcome: 'PROFILE_CREATED',
          profileRef: profile,
          revision: 1,
          state: 'ACTIVE',
        }),
      );
      peer.addContact.succeed(
        yield* Schema.decodeUnknownEffect(AddContactPointResultSchema)({
          contactPointRef,
          current: true,
          end: null,
          partyRef: canonicalPartyRef,
          privacyClassification: 'PERSONAL',
          provenance: { authoritative: false, method: 'PROVIDER_OBSERVATION', source: 'EXTERNAL_EVIDENCE' },
          recordedAt: '2026-11-07T00:00:00.000Z',
          revision: 1,
          sourceChanged: true,
          state: 'ACTIVE',
          storedPartyRef: canonicalPartyRef,
          validFrom: '2026-11-07T00:00:00.000Z',
          validTo: null,
          value: {
            displayValue: 'a@example.test',
            lookupValue: 'a@example.test',
            preferred: false,
            type: 'EMAIL',
          },
        }),
      );
      peer.address.succeed(
        yield* Schema.decodeUnknownEffect(AddSavedAddressResultSchema)({
          address: {
            lifecycle: 'ACTIVE',
            origin: {
              kind: 'COMMERCE_ONLY',
              postalAddress: {
                addressLine1: 'Fixture Street 1',
                city: 'Prague',
                countryCode: 'CZ',
                postalCode: '11000',
              },
            },
            profile: { kind: 'RETAIL', profileRef: profile },
            purposes: ['DELIVERY'],
            revision: 1,
            savedAddressRef,
          },
          outcome: 'ADDED',
        }),
      );
      const adapter = yield* Effect.fromNullishOr(
        adapters.find(
          (candidate) => candidate.operation.entrypointKey === effectInput.effect.ref.operation.entrypointKey,
        ),
      );
      expect(yield* adapter.execute(effectInput), effectInput.effect.effectKey).toMatchObject({ status });
      const { calls, credentials } = ownerWork();
      return credentials + calls;
    });
  const customerRequestCounts = Effect.gen(function* customerRequests() {
    const adapters = yield* makeSymmyPartyCommerceAdapters;
    const customer = { ...input(), dependencies: [retailParent()], legalEntityId: sellingLegalEntityId };
    const cost = {
      address: yield* requests(adapters, { ...customer, dependencies: [], effect: savedAddressEffect }),
      contact: yield* requests(adapters, { ...input(), effect: addContactEffect }),
      create: yield* requests(adapters, input()),
      firstName: yield* requests(adapters, firstImportNameInput(), 'accepted_no_change'),
      name: yield* requests(adapters, nameInput()),
      onboard: yield* requests(adapters, { ...customer, effect: customerOnboardEffect }),
      profile: yield* requests(adapters, { ...customer, effect: retailDependencyEffect }),
    };
    // Every effect is one Gateway credential and one owner write; a corrected name first reads the revision it
    // corrects. The name of a company this job has just created is the name it was created with, so it costs nothing.
    expect(cost).toEqual({ address: 2, contact: 2, create: 2, firstName: 0, name: 4, onboard: 2, profile: 2 });
    const company = (name: number) =>
      cost.create + name + cost.onboard + cost.profile + 2 * cost.contact + 2 * cost.address;
    expect({ firstImport: company(cost.firstName), reimport: company(cost.name) }).toEqual({
      firstImport: 14,
      reimport: 18,
    });
  });

  suite.effect(
    'one new company with two contacts and two addresses costs its owners fourteen requests, not eighteen',
    () => customerRequestCounts.pipe(asSymmyWorker),
  );

  const selectedMembershipGroup = {
    moduleId: 'commerce.customer-context',
    resourceId: '10000000-0000-4000-8000-000000000091',
    resourceType: 'commerce.customer-context.customer-group',
    tenantId,
  };
  const membershipSelector = Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema.fields.selector)({
    kind: 'CUSTOMER_GROUP',
    source: {
      entityKind: 'CUSTOMER_GROUP',
      issuerId: 'group-definition-issuer',
      route: { integrationRouteId: routeId, tenantId },
      sourceNamespace: 'group-definitions',
      sourceRecordId: 'group-record-1',
    },
    target: selectedMembershipGroup,
  });
  const membershipEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    intent: {
      _tag: 'CustomerGroupMembership',
      payload: {
        effectiveAt: '2026-11-07T00:00:00.000Z',
        groupRef: selectedMembershipGroup,
        manager: {
          factFamily: 'CUSTOMER_GROUP_MEMBERSHIP',
          issuer: 'internal-symmy',
          sourceNamespace: 'customers',
          tenantId,
        },
        operation: 'ASSIGN',
        profile: { profileKind: 'RETAIL', profileRef: profile },
        reason: 'Explicit selected source membership',
        route: { id: routeId, revision: 'route-1' },
        source: { assertionId: 'occurrence-1', effectId, order: 1, sourceRecordId: 'customer-1' },
      },
    },
    ref: {
      ...effect.ref,
      operation: {
        entrypointKey: 'commerce.customer-context.apply-customer-group-membership-source',
        moduleId: 'commerce.customer-context',
        schemaVersion: '1',
      },
      originalTarget: profile,
    },
  });
  const membershipCurrentGroup = Schema.decodeUnknownSync(CustomerGroupDefinitionSourceResponseSchema)({
    _tag: 'CURRENT',
    group: {
      businessCode: 'NATIVE_GROUP_CODE',
      currentDefinition: {
        changeKind: 'CREATED',
        description: 'Fixture definition',
        membershipCriteria: 'Explicit source meaning',
        name: 'Internal selected group',
        purpose: 'Internal source meaning',
        reason: 'Explicit source definition',
        recordedAt: '2026-11-07T00:00:00.000Z',
        revision: 1,
      },
      currentState: 'ACTIVE',
      definitionHistory: [],
      groupRef: selectedMembershipGroup,
      lifecycleHistory: [],
      meaningKey: 'internal.qualified-group',
      revision: 1,
    },
    source: {
      definitionEvidence: { kind: 'SOURCE_RECORD', reference: 'group-record-1', revision: 'source-group-1' },
      effectId: 'original-group-definition-effect',
      issuer: 'group-definition-issuer',
      mappingRevision: 'mapping-1',
      namespace: 'group-definitions',
      order: 0,
      recordId: 'group-record-1',
      revision: 'source-group-1',
      route: { id: routeId, revision: 'route-1' },
      sourceCode: 'RAW_GROUP_CODE',
    },
  });
  const membershipPayload = Match.value(membershipEffect.intent).pipe(
    Match.when({ _tag: 'CustomerGroupMembership' }, (value) => value.payload),
    Match.orElse(() => {
      throw new Error('Membership fixture invalid');
    }),
  );
  const membershipResult = Schema.decodeUnknownSync(ApplyCustomerGroupMembershipSourceResultSchema)({
    items: [{ groupRef: selectedMembershipGroup, outcome: 'ALREADY_MANAGED' }],
    source: membershipPayload.source,
  });
  const organizationMembershipProfile = {
    moduleId: 'commerce.customer-context',
    resourceId: '10000000-0000-4000-8000-000000000031',
    resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
    tenantId,
  };
  /** The same assignment of an organization's profile, stated under the organization's business processing. */
  const organizationMembershipEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...membershipEffect,
    intent: {
      _tag: 'CustomerGroupMembership',
      payload: {
        effectiveAt: membershipPayload.effectiveAt,
        groupRef: selectedMembershipGroup,
        manager: membershipPayload.manager,
        operation: 'ASSIGN',
        processingKind: 'ORG_BUSINESS_REFERENCE',
        profile: { profileKind: 'COUNTERPARTY', profileRef: organizationMembershipProfile },
        reasonCode: 'SOURCE_MEMBERSHIP_ASSERTED',
        route: membershipPayload.route,
        source: membershipPayload.source,
      },
    },
    ref: { ...membershipEffect.ref, originalTarget: organizationMembershipProfile },
  });
  const organizationMembershipReceipt = Schema.decodeUnknownSync(ApplyCustomerGroupMembershipSourceResultSchema)({
    items: [{ groupRef: selectedMembershipGroup, outcome: 'ALREADY_MANAGED' }],
    processingKind: 'ORG_BUSINESS_REFERENCE',
    reasonCode: 'SOURCE_MEMBERSHIP_ASSERTED',
    source: membershipPayload.source,
  });
  const membershipAdapter = Effect.gen(function* membershipAdapter() {
    const adapters = yield* makeSymmyPartyCommerceAdapters;
    const selected = adapters.find(
      (value) => value.operation.entrypointKey === membershipEffect.ref.operation.entrypointKey,
    );
    if (selected === undefined) {
      return yield* symmyJobWorkerUnavailable();
    }
    return selected;
  });
  describe('current qualified Group Definition before first Membership write', () => {
    suite.effect(
      'reads the real selector record and pins the native Group, not the membership source record or an equal code',
      () =>
        Effect.gen(function* currentQualifiedDefinition() {
          reset();
          peer.groupDefinition.succeed(membershipCurrentGroup);
          peer.membership.succeed(membershipResult);
          const adapter = yield* membershipAdapter;
          const result = yield* adapter.execute({
            ...input(),
            effect: membershipEffect,
            legalEntityId: sellingLegalEntityId,
            routeKey: 'customerGroupCustomersBatch',
            selector: membershipSelector,
          });
          expect(result.status).toBe('accepted_no_change');
          expect(peer.groupDefinition.sent).toHaveLength(1);
          expect(peer.groupDefinition.bodies[0]).toEqual({
            issuer: 'group-definition-issuer',
            mappingRevision: 'mapping-1',
            mode: 'CURRENT',
            namespace: 'group-definitions',
            recordId: 'group-record-1',
            route: { id: routeId, revision: 'route-1' },
          });
          expect(peer.gateway[0]?.subject).toMatchObject({
            operationRequirementKey:
              'integration.symmy.requirement.worker.commerce.customer-context.api.customer-group-definition-source',
          });
          expect(peer.membership.sent).toHaveLength(1);
        }).pipe(asSymmyWorker),
    );
    suite.effect('never writes for absent, retargeted, stale or unavailable current definition', () =>
      Effect.gen(function* rejectedCurrentDefinition() {
        const current = Match.value(membershipCurrentGroup).pipe(
          Match.tag('CURRENT', (value) => value),
          Match.orElse(() => {
            throw new Error('CURRENT fixture invalid');
          }),
        );
        for (const response of [
          { _tag: 'ABSENT' },
          {
            ...current,
            group: {
              ...current.group,
              groupRef: { ...selectedMembershipGroup, resourceId: '10000000-0000-4000-8000-000000000092' },
            },
          },
          { ...current, source: { ...current.source, mappingRevision: 'stale-mapping' } },
          { ...current, source: { ...current.source, issuer: 'different-issuer' } },
          { ...current, source: { ...current.source, namespace: 'different-namespace' } },
          { ...current, source: { ...current.source, recordId: 'membership-row-is-not-group-record' } },
          { ...current, source: { ...current.source, route: { ...current.source.route, revision: 'stale-route' } } },
          {
            ...current,
            source: {
              ...current.source,
              route: { ...current.source.route, id: '10000000-0000-4000-8000-000000000093' },
            },
          },
        ]) {
          reset();
          peer.groupDefinition.succeed(
            yield* Schema.decodeUnknownEffect(CustomerGroupDefinitionSourceResponseSchema)(response),
          );
          const adapter = yield* membershipAdapter;
          yield* adapter
            .execute({
              ...input(),
              effect: membershipEffect,
              legalEntityId: sellingLegalEntityId,
              routeKey: 'customerGroupCustomersBatch',
              selector: membershipSelector,
            })
            .pipe(Effect.result);
          expect(peer.membership.sent).toHaveLength(0);
          expect(peer.hashes).toHaveLength(0);
        }
        reset();
        peer.groupDefinition.fail(
          CustomerGroupDefinitionSourceUnavailableProblemSchema,
          CustomerGroupDefinitionSourceUnavailableProblemSchema.make({
            detail: 'Current source unavailable',
            retryable: true,
            status: 503,
            title: 'Unavailable',
            type: 'about:blank',
          }),
        );
        const adapter = yield* membershipAdapter;
        yield* adapter
          .execute({
            ...input(),
            effect: membershipEffect,
            legalEntityId: sellingLegalEntityId,
            routeKey: 'customerGroupCustomersBatch',
            selector: membershipSelector,
          })
          .pipe(Effect.result);
        expect(peer.membership.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );
    suite.effect(
      'uses the exact accepted Membership receipt without retargeting through the current Group selector',
      () =>
        Effect.gen(function* originalReceiptOnly() {
          reset();
          peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
          peer.membershipReceipt.succeed(membershipResult);
          const adapter = yield* membershipAdapter;
          const recovered = yield* adapter.recover(
            yield* withOriginalRequest({
              ...input(),
              effect: membershipEffect,
              legalEntityId: sellingLegalEntityId,
              routeKey: 'customerGroupCustomersBatch',
            }),
          );
          expect(recovered.status).toBe('settled');
          expect(peer.membershipReceipt.sent).toHaveLength(1);
          expect(peer.membershipReceipt.bodies[0]).not.toHaveProperty('processingKind');
          expect(peer.groupDefinition.sent).toHaveLength(0);
          expect(peer.membership.sent).toHaveLength(0);
        }).pipe(asSymmyWorker),
    );
    suite.effect('preserves organization business processing when recovering the original Membership receipt', () =>
      Effect.gen(function* organizationMembershipRecovery() {
        reset();
        const profileRef = {
          moduleId: 'commerce.customer-context',
          resourceId: '10000000-0000-4000-8000-000000000071',
          resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
          tenantId,
        };
        const { reason: _reason, ...assertion } = membershipPayload;
        const organizationEffect = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
          ...membershipEffect,
          intent: {
            _tag: 'CustomerGroupMembership',
            payload: {
              ...assertion,
              processingKind: 'ORG_BUSINESS_REFERENCE',
              profile: { profileKind: 'COUNTERPARTY', profileRef },
              reasonCode: 'SOURCE_MEMBERSHIP_ASSERTED',
            },
          },
          ref: { ...membershipEffect.ref, originalTarget: profileRef },
        });
        peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
        peer.membershipReceipt.succeed(
          yield* Schema.decodeUnknownEffect(CustomerGroupMembershipSourceReceiptResponseSchema)({
            // The receipt of an assignment records exactly the group it names.
            items: [{ groupRef: selectedMembershipGroup, outcome: 'ALREADY_MANAGED' }],
            processingKind: 'ORG_BUSINESS_REFERENCE',
            reasonCode: 'SOURCE_MEMBERSHIP_ASSERTED',
            source: membershipPayload.source,
          }),
        );
        const adapter = yield* membershipAdapter;
        const recovered = yield* adapter.recover(
          yield* withOriginalRequest({
            ...input(),
            effect: organizationEffect,
            legalEntityId: sellingLegalEntityId,
            routeKey: 'customerGroupCustomersBatch',
          }),
        );
        expect(recovered.status).toBe('settled');
        expect(peer.membershipReceipt.bodies).toEqual([
          {
            effectId: membershipPayload.source.effectId,
            manager: membershipPayload.manager,
            processingKind: 'ORG_BUSINESS_REFERENCE',
            profile: { profileKind: 'COUNTERPARTY', profileRef },
            route: membershipPayload.route,
          },
        ]);
        expect(peer.groupDefinition.sent).toHaveLength(0);
        expect(peer.membership.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );
    suite.effect('settles nothing from a receipt of another group, order or source record', () =>
      Effect.gen(function* foreignReceipt() {
        const otherGroup = { ...selectedMembershipGroup, resourceId: '10000000-0000-4000-8000-000000000092' };
        for (const receipt of [
          { ...membershipResult, items: [{ groupRef: otherGroup, outcome: 'ALREADY_MANAGED' as const }] },
          { ...membershipResult, items: [] },
          { ...membershipResult, source: { ...membershipResult.source, order: membershipPayload.source.order + 1 } },
          { ...membershipResult, source: { ...membershipResult.source, sourceRecordId: 'another-membership-record' } },
        ]) {
          reset();
          peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
          peer.membershipReceipt.succeed(
            yield* Schema.decodeUnknownEffect(ApplyCustomerGroupMembershipSourceResultSchema)(receipt),
          );
          const adapter = yield* membershipAdapter;
          const recovered = yield* adapter.recover(
            yield* withOriginalRequest({
              ...input(),
              effect: membershipEffect,
              legalEntityId: sellingLegalEntityId,
              routeKey: 'customerGroupCustomersBatch',
            }),
          );
          expect(recovered.status).toBe('unavailable');
          expect(peer.membership.sent).toHaveLength(0);
        }
      }).pipe(asSymmyWorker),
    );
    suite.effect('reads no receipt for a pinned command whose request hash is not the original one', () =>
      Effect.gen(function* foreignIntentHash() {
        reset();
        peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
        peer.membershipReceipt.succeed(membershipResult);
        const adapter = yield* membershipAdapter;
        const original = yield* withOriginalRequest({
          ...input(),
          effect: membershipEffect,
          legalEntityId: sellingLegalEntityId,
          routeKey: 'customerGroupCustomersBatch',
        });
        const recovered = yield* adapter.recover({ ...original, originalRequestHash: 'a'.repeat(64) });
        expect(recovered.status).toBe('unavailable');
        expect(peer.membershipReceipt.sent).toHaveLength(0);
        expect(peer.membership.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );
    suite.effect('recovers an organization membership under its business processing, never as a person', () =>
      Effect.gen(function* organizationRecovery() {
        reset();
        peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
        peer.membershipReceipt.succeed(organizationMembershipReceipt);
        const adapter = yield* membershipAdapter;
        const recovered = yield* adapter.recover(
          yield* withOriginalRequest({
            ...input(),
            effect: organizationMembershipEffect,
            legalEntityId: sellingLegalEntityId,
            routeKey: 'customerGroupCustomersBatch',
          }),
        );
        expect(recovered.status).toBe('settled');
        expect(peer.membershipReceipt.bodies).toEqual([
          {
            effectId: membershipPayload.source.effectId,
            manager: membershipPayload.manager,
            processingKind: 'ORG_BUSINESS_REFERENCE',
            profile: { profileKind: 'COUNTERPARTY', profileRef: organizationMembershipProfile },
            route: membershipPayload.route,
          },
        ]);
        expect(peer.membership.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );
    suite.effect('settles as stale a membership the owner already holds a later one of', () =>
      Effect.gen(function* staleMembership() {
        reset();
        peer.groupDefinition.succeed(membershipCurrentGroup);
        peer.membership.fail(
          ApplyCustomerGroupMembershipSourceActionConflictProblemSchema,
          ApplyCustomerGroupMembershipSourceActionConflictProblemSchema.make({
            code: 'SOURCE_STALE',
            detail: 'A newer Membership operation has already been accepted for this source and Profile',
            status: 409,
            title: 'Conflict',
            type: 'about:blank',
          }),
        );
        const adapter = yield* membershipAdapter;
        const result = yield* adapter.execute({
          ...input(),
          effect: membershipEffect,
          legalEntityId: sellingLegalEntityId,
          routeKey: 'customerGroupCustomersBatch',
          selector: membershipSelector,
        });
        expect(result.status).toBe('stale');
        expect(peer.membership.sent).toHaveLength(1);
      }).pipe(asSymmyWorker),
    );
  });

  suite.effect(
    'keeps native complete sets on the genuine generic route and refuses selected-route COMPLETE before any owner call',
    () =>
      Effect.gen(function* scopeCorrectComplete() {
        const complete = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
          ...membershipEffect,
          intent: {
            _tag: 'CustomerGroupMembership',
            payload: {
              completenessProofRef: 'explicit.complete.source-proof',
              effectiveAt: membershipPayload.effectiveAt,
              groupRefs: [],
              manager: membershipPayload.manager,
              operation: 'COMPLETE',
              profile: membershipPayload.profile,
              reason: membershipPayload.reason,
              route: membershipPayload.route,
              source: membershipPayload.source,
            },
          },
        });
        reset();
        const adapter = yield* membershipAdapter;
        const selected = yield* adapter.execute({
          ...input(),
          effect: complete,
          legalEntityId: sellingLegalEntityId,
          routeKey: 'customerGroupCustomersBatch',
          selector: membershipSelector,
        });
        expect(selected).toEqual({
          owner: 'commerce.customer-context',
          reason: 'missing_context',
          status: 'unsupported',
        });
        expect(peer.membership.sent).toHaveLength(0);
        expect(peer.groupDefinition.sent).toHaveLength(0);
        expect(peer.gateway).toHaveLength(0);
        reset();
        peer.membership.succeed(membershipResult);
        const generic = yield* adapter.execute({
          ...input(),
          effect: complete,
          legalEntityId: sellingLegalEntityId,
          routeKey: 'customersBatch',
        });
        expect(generic.status).toBe('accepted_no_change');
        expect(peer.membership.sent).toHaveLength(1);
        expect(peer.groupDefinition.sent).toHaveLength(0);
        reset();
        const uncertain = yield* adapter
          .execute({
            ...input(),
            effect: complete,
            legalEntityId: sellingLegalEntityId,
            originalExecutorPrincipalId: executorPrincipalId,
            routeKey: 'customerGroupCustomersBatch',
            selector: membershipSelector,
          })
          .pipe(Effect.result);
        expect(Result.isFailure(uncertain)).toBe(true);
        expect(peer.membership.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
  );

  suite.effect(
    'requires the genuine selected route, selector, native target and Tenant before any current binding request',
    () =>
      Effect.gen(function* selectorScopeOnly() {
        const mismatched = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
          ...membershipEffect,
          intent: {
            _tag: 'CustomerGroupMembership',
            payload: {
              ...membershipPayload,
              groupRef: { ...selectedMembershipGroup, resourceId: '10000000-0000-4000-8000-000000000092' },
            },
          },
        });
        const foreignSelector = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema.fields.selector)({
          ...membershipSelector,
          source: {
            ...membershipSelector?.source,
            route: { integrationRouteId: routeId, tenantId: '10000000-0000-4000-8000-000000000094' },
          },
        });
        const adapter = yield* membershipAdapter;
        for (const variant of [
          { effect: membershipEffect, routeKey: 'customerGroupCustomersBatch' as const },
          { effect: mismatched, routeKey: 'customerGroupCustomersBatch' as const, selector: membershipSelector },
          { effect: membershipEffect, routeKey: 'customerGroupCustomersBatch' as const, selector: foreignSelector },
          { effect: membershipEffect, selector: membershipSelector },
        ]) {
          reset();
          const result = yield* adapter
            .execute({ ...input(), ...variant, legalEntityId: sellingLegalEntityId })
            .pipe(Effect.result);
          expect(Result.isFailure(result)).toBe(true);
          expect(peer.membership.sent).toHaveLength(0);
          expect(peer.groupDefinition.sent).toHaveLength(0);
          expect(peer.gateway).toHaveLength(0);
        }
      }).pipe(asSymmyWorker),
  );

  const organizationIcoProfile = {
    moduleId: 'commerce.customer-context',
    resourceId: '10000000-0000-4000-8000-000000000071',
    resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
    tenantId,
  };
  const organizationIcoEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    intent: {
      _tag: 'OrganizationCustomerProfileIco',
      payload: {
        countryCode: 'CZ',
        effectId,
        effectiveAt: '2026-11-07T00:00:00.000Z',
        expectedRevision: 0,
        identifier: { identifierType: 'ICO', value: '27074358' },
        operation: 'SET',
        originalInput: '27074358',
        profileRef: organizationIcoProfile,
      },
      sourceReference: {
        occurrenceId: 'occurrence-1',
        recordId: 'customer-1',
        source: { issuer: 'internal-symmy', namespace: 'customers', recordType: 'CUSTOMER', routeRef: routeId },
      },
    },
    ref: {
      ...effect.ref,
      operation: {
        entrypointKey: 'commerce.customer-context.change-organization-customer-profile-ico',
        moduleId: 'commerce.customer-context',
        schemaVersion: '1',
      },
      originalTarget: organizationIcoProfile,
    },
  });
  const organizationIcoCurrentProfile = Schema.decodeUnknownSync(CustomerProfileSourceResponseSchema)({
    _tag: 'CURRENT',
    item: {
      icoAuthority: 'ORGANIZATION',
      partyRef: canonicalPartyRef,
      partySourceReference: {
        occurrenceId: 'original-party-occurrence',
        recordId: 'party-record-1',
        source: {
          issuer: 'independent-party-issuer',
          namespace: 'party-citation',
          recordType: 'CUSTOMER',
          routeRef: routeId,
        },
      },
      profile: {
        profileRef: { ...organizationIcoProfile, kind: 'COUNTERPARTY' },
        revision: 1,
        state: 'ACTIVE',
        subject: {
          counterpartyRef: {
            moduleId: 'party.registry',
            resourceId: '10000000-0000-4000-8000-000000000072',
            resourceType: 'party.registry.counterparty',
            tenantId,
          },
          kind: 'COUNTERPARTY',
        },
      },
      source: {
        effectId: 'original-profile-effect',
        issuer: 'internal-symmy',
        mappingRevision: 'mapping-1',
        namespace: 'customers',
        occurrenceId: 'original-profile-creation-occurrence',
        order: 0,
        recordId: 'customer-1',
        recordType: 'CUSTOMER',
        revision: 'source-1',
        route: { id: routeId, revision: 'route-1' },
      },
    },
  });
  suite.effect(
    'settles only what the owner answers about the ERP customer; an access failure of the read stays retryable',
    () =>
      Effect.gen(function* recheckCustomer() {
        const ownerCurrent = yield* Schema.decodeUnknownEffect(CustomerProfileSourceResponseSchema.members[1])(
          organizationIcoCurrentProfile,
        );
        const pinned = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
          ...membershipEffect,
          intent: {
            _tag: 'CustomerGroupMembership',
            payload: { ...membershipPayload, customerSource: ownerCurrent.item.source },
          },
        });
        const adapter = yield* membershipAdapter;
        const execute = adapter.execute({
          ...input(),
          effect: pinned,
          legalEntityId: sellingLegalEntityId,
          routeKey: 'customerGroupCustomersBatch',
          selector: membershipSelector,
        });
        for (const mode of ['forbidden', 'refused', 'absent', 'rebound', 'inactive', 'unavailable'] as const) {
          reset();
          peer.groupDefinition.succeed(membershipCurrentGroup);
          if (mode === 'forbidden') {
            // The endpoint's 403 is what a missing permission, module, operation context, deployment binding or source
            // route authority answers too: it is no evidence about this customer.
            peer.profileReceipt.fail(
              CustomerProfileSourceForbiddenProblemSchema,
              CustomerProfileSourceForbiddenProblemSchema.make({
                detail: 'Customer source processing is denied',
                status: 403,
                title: 'Forbidden',
                type: 'about:blank',
              }),
            );
          } else if (mode === 'unavailable') {
            peer.profileReceipt.fail(
              CustomerProfileSourceUnavailableProblemSchema,
              CustomerProfileSourceUnavailableProblemSchema.make({
                detail: 'Owner unavailable',
                retryable: true,
                status: 503,
                title: 'Unavailable',
                type: 'about:blank',
              }),
            );
          } else if (mode === 'absent') {
            peer.profileReceipt.succeed({ _tag: 'ABSENT' });
          } else if (mode === 'refused') {
            // Privacy's own refusal of this exact customer source, as the owner's distinct result.
            peer.profileReceipt.succeed({ _tag: 'REFUSED' });
          } else {
            peer.profileReceipt.succeed({
              ...ownerCurrent,
              item: {
                ...ownerCurrent.item,
                profile: { ...ownerCurrent.item.profile, state: mode === 'inactive' ? 'SUSPENDED' : 'ACTIVE' },
              },
            });
          }
          if (mode === 'unavailable' || mode === 'forbidden') {
            expect(yield* execute.pipe(Effect.flip), mode).toMatchObject({ code: 'symmy_job_worker_unavailable' });
          } else {
            expect(yield* execute, mode).toMatchObject({ status: 'denied' });
          }
          expect(peer.profileReceipt.sent).toHaveLength(1);
          expect(peer.membership.sent).toHaveLength(0);
          expect(peer.hashes).toHaveLength(0);
        }
      }).pipe(asSymmyWorker),
  );

  suite.effect('settles reclaimed ERP work only from its exact fenced terminal fact', () =>
    Effect.gen(function* reconcileErp() {
      const owner = yield* Schema.decodeUnknownEffect(CustomerProfileSourceResponseSchema.members[1])(
        organizationIcoCurrentProfile,
      );
      const erpEffect = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
        ...membershipEffect,
        intent: {
          _tag: 'CustomerGroupMembership',
          payload: { ...membershipPayload, customerSource: owner.item.source },
        },
      });
      const adapter = yield* membershipAdapter;
      const claimed = {
        ...input(),
        effect: erpEffect,
        legalEntityId: sellingLegalEntityId,
        routeKey: 'customerGroupCustomersBatch' as const,
        selector: membershipSelector,
      };
      const pinned = yield* withOriginalRequest(claimed);
      reset();
      expect(yield* adapter.recover({ ...claimed, canExecuteNewEffects: false })).toMatchObject({
        outcome: { status: 'denied' },
        status: 'settled',
      });
      expect(yield* adapter.recover({ ...pinned, canExecuteNewEffects: false })).toEqual({ status: 'unavailable' });
      for (const status of ['rejected', 'failed']) {
        peer.fact = { actionInvocationId: invocationId, status };
        expect(yield* adapter.recover({ ...pinned, canExecuteNewEffects: false })).toMatchObject({
          outcome: { status: 'denied' },
          status: 'settled',
        });
      }
      for (const terminal of ['changed', 'unchanged', 'rejected', undefined] as const) {
        reset();
        // The request was pinned, but the first worker did not reach Commerce.
        peer.fact = null;
        expect(yield* adapter.recover(pinned)).toEqual({ status: 'retry_original_key' });
        // No independent definition response is available; the exact native write owns that check now.
        peer.membership.answerBy(() => {
          if (terminal !== undefined) {
            peer.fact = { actionInvocationId: invocationId, sourceEffectOutcome: terminal, status: 'succeeded' };
          }
          return problemReply(
            ApplyCustomerGroupMembershipSourceActionForbiddenProblemSchema,
            ApplyCustomerGroupMembershipSourceActionForbiddenProblemSchema.make({
              code: 'SOURCE_AUTHORITY_DENIED',
              detail: 'Current authority denied',
              status: 403,
              title: 'Forbidden',
              type: 'about:blank',
            }),
          );
        });
        if (terminal === undefined) {
          expect(yield* adapter.execute(pinned).pipe(Effect.flip)).toMatchObject({
            code: 'symmy_job_worker_unavailable',
          });
        } else {
          expect(yield* adapter.execute(pinned)).toMatchObject({
            status: ({ changed: 'accepted_change', rejected: 'denied', unchanged: 'accepted_no_change' } as const)[
              terminal
            ],
          });
        }
        expect(peer.factReads).toBe(2);
        expect(peer.groupDefinition.sent).toHaveLength(0);
        expect(peer.profileReceipt.sent).toHaveLength(0);
        expect(peer.membership.sent).toHaveLength(1);
        expect(peer.membership.sent[0]?.headers.get('idempotency-key')).toBe(erpEffect.ref.effectId);
        expect(peer.membershipReceipt.sent).toHaveLength(0);
      }
    }).pipe(asSymmyWorker),
  );

  const organizationIcoNative = Schema.decodeUnknownSync(ChangeOrganizationCustomerProfileIcoResultSchema)({
    assertion: {
      effectiveAt: '2026-11-07T00:00:00.000Z',
      effectiveTo: null,
      isCurrent: true,
      normalizedValue: '27074358',
      normalizerVersion: 'CZ:ICO:party-v1',
      operation: 'SET',
      originalInput: { digits: '27074358', kind: 'KNOWN' },
      partyRef: canonicalPartyRef,
      profileRef: organizationIcoProfile,
      provenance: { ownerReceiptRef: { _tag: 'CORE_ACTION_INVOCATION', actionInvocationId: invocationId } },
      recordedAt: '2026-11-07T00:00:00.000Z',
      revision: 1,
    },
    outcome: 'APPLIED',
  });
  const organizationIcoAdapter = Effect.gen(function* organizationIcoAdapter() {
    const adapters = yield* makeSymmyPartyCommerceAdapters;
    const adapter = adapters.find(
      (value) => value.operation.entrypointKey === organizationIcoEffect.ref.operation.entrypointKey,
    );
    if (adapter === undefined) {
      return yield* symmyJobWorkerUnavailable();
    }
    return adapter;
  });
  describe('explicit organization contextual ICO native path', () => {
    suite.effect(
      'uses exact current source-to-profile binding and the explicit company Action without personal fallback',
      () =>
        Effect.gen(function* organizationIcoWrite() {
          reset();
          peer.profileReceipt.succeed(organizationIcoCurrentProfile);
          peer.organizationIco.succeed(organizationIcoNative);
          const adapter = yield* organizationIcoAdapter;
          const result = yield* adapter.execute({
            ...input(),
            effect: organizationIcoEffect,
            legalEntityId: sellingLegalEntityId,
          });
          expect(result.status).toBe('accepted_change');
          expect(peer.organizationIco.sent).toHaveLength(1);
          expect(peer.profileReceipt.bodies[0]).toEqual({
            issuer: 'internal-symmy',
            mappingRevision: 'mapping-1',
            mode: 'CURRENT',
            namespace: 'customers',
            recordId: 'customer-1',
            recordType: 'CUSTOMER',
            route: { id: routeId, revision: 'route-1' },
          });
          expect(peer.privacy.sent).toHaveLength(0);
          expect(peer.hashes).toHaveLength(1);
          expect(peer.gateway[0]?.subject).toMatchObject({
            operationRequirementKey:
              'integration.symmy.requirement.worker.commerce.customer-context.api.customer-profile-source',
          });
          expect(peer.gateway[1]?.subject).toMatchObject({
            operationRequirementKey:
              'integration.symmy.requirement.worker.commerce.customer-context.change-organization-customer-profile-ico',
          });
        }).pipe(asSymmyWorker),
    );
    suite.effect('writes the company ICO when the owner reads the profile under source-sync processing', () =>
      Effect.gen(function* organizationIcoSourceSync() {
        const current = Match.value(organizationIcoCurrentProfile).pipe(
          Match.tag('CURRENT', (value) => value),
          Match.orElse(() => {
            throw new Error('CURRENT fixture invalid');
          }),
        );
        const { icoAuthority: _classification, ...unclassified } = current.item;
        reset();
        peer.profileReceipt.succeed(
          yield* Schema.decodeUnknownEffect(CustomerProfileSourceResponseSchema)({
            ...current,
            item: { ...unclassified, sourceProcessingMode: 'SOURCE_SYNC' },
          }),
        );
        peer.organizationIco.succeed(organizationIcoNative);
        const adapter = yield* organizationIcoAdapter;
        const result = yield* adapter.execute({
          ...input(),
          effect: organizationIcoEffect,
          legalEntityId: sellingLegalEntityId,
        });
        expect(result.status).toBe('accepted_change');
        expect(peer.organizationIco.sent).toHaveLength(1);
      }).pipe(asSymmyWorker),
    );
    suite.effect('does not write or switch to personal handling for an absent or retargeted source profile', () =>
      Effect.gen(function* organizationSourceRefusal() {
        const current = Match.value(organizationIcoCurrentProfile).pipe(
          Match.tag('CURRENT', (value) => value),
          Match.orElse(() => {
            throw new Error('CURRENT fixture invalid');
          }),
        );
        for (const response of [
          { _tag: 'ABSENT' },
          { ...current, item: { ...current.item, icoAuthority: 'PERSONAL' } },
          { ...current, item: { ...current.item, icoAuthority: 'PERSONAL', sourceProcessingMode: 'SOURCE_SYNC' } },
          {
            ...current,
            item: {
              ...current.item,
              profile: {
                ...current.item.profile,
                profileRef: { ...current.item.profile.profileRef, resourceId: '10000000-0000-4000-8000-000000000073' },
              },
            },
          },
        ]) {
          reset();
          peer.profileReceipt.succeed(yield* Schema.decodeUnknownEffect(CustomerProfileSourceResponseSchema)(response));
          const adapter = yield* organizationIcoAdapter;
          const result = yield* adapter
            .execute({ ...input(), effect: organizationIcoEffect, legalEntityId: sellingLegalEntityId })
            .pipe(Effect.result);
          expect(Result.isFailure(result)).toBe(true);
          expect(peer.organizationIco.sent).toHaveLength(0);
          expect(peer.privacy.sent).toHaveLength(0);
          expect(peer.hashes).toHaveLength(0);
        }
      }).pipe(asSymmyWorker),
    );
    suite.effect(
      'recovers only the exact original native company ICO receipt without rechecking source targeting or rewriting',
      () =>
        Effect.gen(function* organizationExactReceipt() {
          reset();
          peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
          peer.organizationIcoRead.succeed(
            yield* Schema.decodeUnknownEffect(OrganizationCustomerProfileIcoResponseSchema)({
              _tag: 'RECEIPT',
              assertion: organizationIcoNative.assertion,
            }),
          );
          const adapter = yield* organizationIcoAdapter;
          const recovered = yield* adapter.recover(
            yield* withOriginalRequest({
              ...input(),
              effect: organizationIcoEffect,
              legalEntityId: sellingLegalEntityId,
            }),
          );
          expect(recovered.status).toBe('settled');
          expect(peer.organizationIcoRead.bodies[0]).toEqual({
            actionInvocationId: invocationId,
            profileRef: organizationIcoProfile,
          });
          expect(peer.profileReceipt.sent).toHaveLength(0);
          expect(peer.organizationIco.sent).toHaveLength(0);
          expect(peer.privacy.sent).toHaveLength(0);
        }).pipe(asSymmyWorker),
    );
  });

  const organizationCounterpartyProfileOperation = {
    entrypointKey: 'commerce.customer-context.create-counterparty-purchasing-profile',
    moduleId: 'commerce.customer-context',
    schemaVersion: '1',
  } as const;
  const profileIcoEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...organizationIcoEffect,
    dependsOn: ['counterparty-profile'],
    effectKey: 'ico-set',
    intent: {
      _tag: 'OrganizationCustomerProfileIcoFromProfileEffect',
      fromProfileEffect: { effectKey: 'counterparty-profile', itemKey: 'customer-1' },
      payload: {
        countryCode: 'CZ',
        effectiveAt: '2026-11-07T00:00:00.000Z',
        expectedRevision: 0,
        identifier: { identifierType: 'ICO', value: '27074358' },
        operation: 'SET',
        originalInput: '27074358',
      },
      sourceReference: {
        occurrenceId: 'occurrence-1',
        recordId: 'customer-1',
        source: { issuer: 'internal-symmy', namespace: 'customers', recordType: 'CUSTOMER', routeRef: routeId },
      },
    },
    ref: Struct.omit(organizationIcoEffect.ref, ['originalTarget']),
  });
  const counterpartyProfileParent = (
    status: 'accepted_change' | 'accepted_no_change' | 'conflict',
  ): SymmyEffectAdapterInput['dependencies'][number] => ({
    effect: Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
      ...retailDependencyEffect,
      effectKey: 'counterparty-profile',
      ref: { ...retailDependencyEffect.ref, operation: organizationCounterpartyProfileOperation },
    }),
    itemKey: 'customer-1',
    outcome: Option.some({ effectId: effect.ref.effectId, owner: 'commerce.customer-context', status }),
    ownerReceipt: Option.some(
      Schema.decodeUnknownSync(SymmyPartyCommerceOwnerReceiptSchema)({
        _tag: 'CounterpartyProfileCreated',
        counterpartyRef: {
          moduleId: 'party.registry',
          resourceId: '10000000-0000-4000-8000-000000000072',
          resourceType: 'party.registry.counterparty',
          tenantId,
        },
        profileRef: organizationIcoProfile,
        revision: 3,
      }),
    ),
    state: 'settled',
    version: 1,
  });
  describe('company ICO resolved from the profile effect of the same job', () => {
    suite.effect('records the explicit ICO change on the profile the parent returned, then writes it', () =>
      Effect.gen(function* resolvedProfileIco() {
        reset();
        peer.profileReceipt.succeed(organizationIcoCurrentProfile);
        peer.organizationIco.succeed(organizationIcoNative);
        const adapter = yield* organizationIcoAdapter;
        const recorded: unknown[] = [];
        // An existing profile ends accepted without change: the ICO still goes to it, never to a second profile.
        const result = yield* adapter.execute({
          ...input(),
          dependencies: [counterpartyProfileParent('accepted_no_change')],
          effect: profileIcoEffect,
          legalEntityId: sellingLegalEntityId,
          recordResolvedEffect: (value) =>
            Effect.sync(() => {
              recorded.push(value);
            }),
        });
        expect(result.status).toBe('accepted_change');
        expect(recorded).toMatchObject([
          {
            intent: {
              _tag: 'OrganizationCustomerProfileIco',
              payload: { effectId, operation: 'SET', profileRef: { resourceId: organizationIcoProfile.resourceId } },
              sourceReference: { occurrenceId: 'occurrence-1', recordId: 'customer-1' },
            },
            ref: { originalTarget: { resourceId: organizationIcoProfile.resourceId, tenantId } },
          },
        ]);
        expect(JSON.stringify(recorded)).not.toContain('fromProfileEffect');
        expect(peer.organizationIco.sent).toHaveLength(1);
        expect(peer.organizationIco.bodies[0]).toMatchObject({
          effectId,
          expectedRevision: 0,
          identifier: { identifierType: 'ICO', value: '27074358' },
          profileRef: { resourceId: organizationIcoProfile.resourceId },
        });
        expect(peer.profileReceipt.sent).toHaveLength(1);
      }).pipe(asSymmyWorker),
    );

    suite.effect('writes nothing when the profile effect was not accepted', () =>
      Effect.gen(function* unacceptedProfile() {
        reset();
        const adapter = yield* organizationIcoAdapter;
        const result = yield* adapter
          .execute({
            ...input(),
            dependencies: [counterpartyProfileParent('conflict')],
            effect: profileIcoEffect,
            legalEntityId: sellingLegalEntityId,
          })
          .pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(true);
        expect(peer.organizationIco.sent).toHaveLength(0);
        expect(peer.profileReceipt.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );

    suite.effect('names no profile of a Retail effect and never writes through the unresolved intent', () =>
      Effect.gen(function* wrongParent() {
        reset();
        const adapter = yield* organizationIcoAdapter;
        const result = yield* adapter
          .execute({
            ...input(),
            dependencies: [{ ...profileParent('accepted_change'), itemKey: 'customer-1' }],
            effect: profileIcoEffect,
            legalEntityId: sellingLegalEntityId,
          })
          .pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(true);
        expect(peer.organizationIco.sent).toHaveLength(0);
        const unresolved = yield* adapter
          .recover({
            ...input(),
            dependencies: [counterpartyProfileParent('accepted_change')],
            effect: profileIcoEffect,
          })
          .pipe(Effect.result);
        expect(Result.isFailure(unresolved) || unresolved.success.status !== 'settled').toBe(true);
        expect(peer.organizationIco.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );
  });

  suite.effect(
    'keeps explicit company Privacy denial terminal and does not switch to a personal action or migration',
    () =>
      Effect.gen(function* companyPrivacyDenied() {
        reset();
        peer.profileReceipt.succeed(organizationIcoCurrentProfile);
        peer.organizationIco.fail(
          ChangeOrganizationCustomerProfileIcoActionIneligibleProblemSchema,
          ChangeOrganizationCustomerProfileIcoActionIneligibleProblemSchema.make({
            code: 'PRIVACY_DENIED',
            detail: 'Current company policy denies the native fields',
            status: 422,
            title: 'Ineligible',
            type: 'about:blank',
          }),
        );
        const adapter = yield* organizationIcoAdapter;
        const result = yield* adapter.execute({
          ...input(),
          effect: organizationIcoEffect,
          legalEntityId: sellingLegalEntityId,
        });
        expect(result.status).toBe('denied');
        expect(peer.organizationIco.sent).toHaveLength(1);
        expect(peer.organizationIcoRead.sent).toHaveLength(0);
        expect(peer.privacy.sent).toHaveLength(0);
        expect(peer.create.sent).toHaveLength(0);
        expect(peer.factReads).toBe(0);
      }).pipe(asSymmyWorker),
  );
  suite.effect(
    'does not settle a mismatched company ICO receipt or reinterpret forbidden recovery as a new rejection',
    () =>
      Effect.gen(function* exactCompanyRecoveryRefusal() {
        const adapter = yield* organizationIcoAdapter;
        for (const assertion of [
          { ...organizationIcoNative.assertion, originalInput: { digits: '12345678', kind: 'KNOWN' } },
          {
            ...organizationIcoNative.assertion,
            provenance: {
              ownerReceiptRef: {
                _tag: 'CORE_ACTION_INVOCATION',
                actionInvocationId: '10000000-0000-4000-8000-000000000075',
              },
            },
          },
        ]) {
          reset();
          peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
          peer.organizationIcoRead.succeed(
            yield* Schema.decodeUnknownEffect(OrganizationCustomerProfileIcoResponseSchema)({
              _tag: 'RECEIPT',
              assertion,
            }),
          );
          const result = yield* adapter.recover(
            yield* withOriginalRequest({
              ...input(),
              effect: organizationIcoEffect,
              legalEntityId: sellingLegalEntityId,
            }),
          );
          expect(result.status).toBe('unavailable');
          expect(peer.organizationIco.sent).toHaveLength(0);
          expect(peer.profileReceipt.sent).toHaveLength(0);
        }
        reset();
        peer.fact = { actionInvocationId: invocationId, status: 'succeeded' };
        peer.organizationIcoRead.fail(
          OrganizationCustomerProfileIcoForbiddenProblemSchema,
          OrganizationCustomerProfileIcoForbiddenProblemSchema.make({
            detail: 'Current original-receipt policy denies disclosure',
            status: 403,
            title: 'Forbidden',
            type: 'about:blank',
          }),
        );
        const result = yield* adapter
          .recover(
            yield* withOriginalRequest({
              ...input(),
              effect: organizationIcoEffect,
              legalEntityId: sellingLegalEntityId,
            }),
          )
          .pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(true);
        expect(peer.organizationIco.sent).toHaveLength(0);
        expect(peer.profileReceipt.sent).toHaveLength(0);
        expect(peer.privacy.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
  );

  suite.effect(
    'reports the explicit organization migration fence prerequisite without automatic cutover or a personal fallback',
    () =>
      Effect.gen(function* companyFenceRequired() {
        reset();
        peer.profileReceipt.succeed(organizationIcoCurrentProfile);
        peer.organizationIco.fail(
          ChangeOrganizationCustomerProfileIcoActionIneligibleProblemSchema,
          ChangeOrganizationCustomerProfileIcoActionIneligibleProblemSchema.make({
            code: 'MIGRATION_REQUIRED',
            detail: 'Native owner requires the explicit operator fence',
            status: 422,
            title: 'Ineligible',
            type: 'about:blank',
          }),
        );
        const adapter = yield* organizationIcoAdapter;
        const result = yield* adapter.execute({
          ...input(),
          effect: organizationIcoEffect,
          legalEntityId: sellingLegalEntityId,
        });
        expect(result).toEqual({
          owner: 'commerce.customer-context',
          reason: 'missing_context',
          status: 'unsupported',
        });
        expect(peer.organizationIco.sent).toHaveLength(1);
        expect(peer.organizationIcoRead.sent).toHaveLength(0);
        expect(peer.privacy.sent).toHaveLength(0);
        expect(peer.create.sent).toHaveLength(0);
        expect(peer.factReads).toBe(0);
      }).pipe(asSymmyWorker),
  );

  const organizationAssignmentCounterparty = {
    moduleId: 'party.registry',
    resourceId: '10000000-0000-4000-8000-000000000081',
    resourceType: 'party.registry.counterparty',
    tenantId,
  };
  const organizationAssignmentProfile = { ...organizationIcoProfile, kind: 'COUNTERPARTY' };
  const organizationAssignmentIntent = Schema.decodeUnknownSync(SymmyPartyCommerceIntentSchema)({
    _tag: 'AssignCounterpartyPriceGroup',
    authorizationSubject: { counterpartyRef: organizationAssignmentCounterparty, kind: 'COUNTERPARTY' },
    payload: {
      counterpartyRef: organizationAssignmentCounterparty,
      effectiveFrom: '2026-11-07T00:00:00.000Z',
      expectedProfileRevision: 1,
      priceGroupRef,
      processingKind: 'ORGANIZATION_BUSINESS',
      profile: organizationAssignmentProfile,
      source: {
        effectId,
        issuer: 'internal-symmy',
        mappingRevision: 'mapping-1',
        namespace: 'customers',
        occurrenceId: 'occurrence-1',
        order: 1,
        recordId: 'customer-1',
        recordType: 'CUSTOMER',
        revision: 'source-1',
        route: { id: routeId, revision: 'route-1' },
      },
    },
  });
  const organizationAssignmentEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    intent: organizationAssignmentIntent,
    ref: {
      ...effect.ref,
      operation: {
        entrypointKey: 'commerce.customer-context.assign-counterparty-price-group',
        moduleId: 'commerce.customer-context',
        schemaVersion: '1',
      },
      originalTarget: organizationAssignmentProfile,
    },
  });
  const organizationAssignmentResult = Schema.decodeUnknownSync(AssignCounterpartyPriceGroupResultSchema)({
    assignment: {
      assignmentRef: assignmentResult.assignment.assignmentRef,
      effectiveFrom: '2026-11-07T00:00:00.000Z',
      effectiveTo: null,
      priceGroupRef,
      profile: organizationAssignmentProfile,
      recordedAt: '2026-11-07T00:00:00.000Z',
      revision: 1,
      state: 'ACTIVE',
    },
    changed: true,
    processingKind: 'ORGANIZATION_BUSINESS',
    replacedAssignmentRef: null,
  });
  const counterpartyAssignmentAdapter = Effect.gen(function* counterpartyAssignmentAdapter() {
    const adapters = yield* makeSymmyPartyCommerceAdapters;
    const adapter = adapters.find(
      (candidate) => candidate.operation.entrypointKey === organizationAssignmentEffect.ref.operation.entrypointKey,
    );
    if (adapter === undefined) {
      return yield* symmyJobWorkerUnavailable();
    }
    return adapter;
  });
  describe('explicit company price assignment processing branch', () => {
    suite.effect('sends the validated company command to its native owner without the personal-data checker', () =>
      Effect.gen(function* organizationNativeBranch() {
        reset();
        peer.counterpartyAssignment.succeed(organizationAssignmentResult);
        const adapter = yield* counterpartyAssignmentAdapter;
        const result = yield* adapter.execute({
          ...input(),
          effect: organizationAssignmentEffect,
          legalEntityId: sellingLegalEntityId,
        });
        expect(result.status).toBe('accepted_change');
        expect(peer.counterpartyAssignment.sent).toHaveLength(1);
        expect(peer.privacy.sent).toHaveLength(0);
        expect(peer.gateway).toHaveLength(1);
        expect(peer.gateway[0]?.audience).toBe('commerce-customer-context');
        expect(peer.gateway[0]?.subject).toMatchObject({
          declarationKey: 'commerce.customer-context.counterparty-price-group.assign',
        });
      }).pipe(asSymmyWorker),
    );
    suite.effect(
      'projects the personal Counterparty owner policy refusal without impersonating its Privacy consumer',
      () =>
        Effect.gen(function* personalCounterpartyDenied() {
          reset();
          peer.counterpartyAssignment.fail(
            AssignCounterpartyPriceGroupActionForbiddenProblemSchema,
            AssignCounterpartyPriceGroupActionForbiddenProblemSchema.make({
              code: 'customer_price_group_source_privacy_denied',
              detail: 'Current personal processing is denied',
              status: 403,
              title: 'Forbidden',
              type: 'about:blank',
            }),
          );
          const personal = Match.value(organizationAssignmentIntent).pipe(
            Match.tag('AssignCounterpartyPriceGroup', (value) => ({
              ...value,
              payload: { ...value.payload, processingKind: 'PERSONAL_DATA', reason: 'Explicit personal assignment' },
            })),
            Match.orElse(() => {
              throw new Error('Counterparty assignment fixture invalid');
            }),
          );
          const selected = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
            ...organizationAssignmentEffect,
            intent: personal,
          });
          const adapter = yield* counterpartyAssignmentAdapter;
          const result = yield* adapter.execute({ ...input(), effect: selected, legalEntityId: sellingLegalEntityId });
          expect(result.status).toBe('denied');
          expect(peer.privacy.sent).toHaveLength(0);
          expect(peer.counterpartyAssignment.sent).toHaveLength(1);
          expect(peer.counterpartyAssignment.bodies[0]).toMatchObject({
            processingKind: 'PERSONAL_DATA',
            profile: organizationAssignmentProfile,
            source: { effectId, occurrenceId: 'occurrence-1', recordId: 'customer-1' },
          });
          expect(peer.gateway).toHaveLength(1);
          expect(peer.gateway[0]?.audience).toBe('commerce-customer-context');
          const workload = Option.fromNullishOr(peer.gateway[0]).pipe(
            Option.flatMap(({ subject }) =>
              Match.value(subject).pipe(
                Match.tag('RegisteredWorkload', Option.some),
                Match.orElse(() => Option.none()),
              ),
            ),
          );
          expect(Option.getOrUndefined(workload)).toMatchObject({
            declarationKey: 'commerce.customer-context.counterparty-price-group.assign',
          });
          expect(peer.hashes).toHaveLength(1);
          expect(peer.factReads).toBe(0);
        }).pipe(asSymmyWorker),
    );
    suite.effect('assigns the class of the ERP record to the exact profile and revision the same job returned', () =>
      Effect.gen(function* resolvedPriceClass() {
        reset();
        peer.counterpartyAssignment.succeed(organizationAssignmentResult);
        const adapter = yield* counterpartyAssignmentAdapter;
        const { payload } = yield* Schema.decodeUnknownEffect(
          SymmyPartyCommerceIntentSchema.pipe(Schema.toTaggedUnion('_tag')).cases.AssignCounterpartyPriceGroup,
        )(organizationAssignmentIntent);
        const { source } = payload;
        const pending = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
          ...organizationAssignmentEffect,
          dependsOn: ['counterparty-profile'],
          intent: {
            _tag: 'AssignCounterpartyPriceGroupFromProfileEffect',
            fromProfileEffect: { effectKey: 'counterparty-profile', itemKey: 'customer-1' },
            payload: { priceGroupRef, reason: 'ERP price class', source },
          },
          ref: Struct.omit(organizationAssignmentEffect.ref, ['originalTarget']),
        });
        const recorded: unknown[] = [];
        const result = yield* adapter.execute({
          ...input(),
          dependencies: [counterpartyProfileParent('accepted_no_change')],
          effect: pending,
          legalEntityId: sellingLegalEntityId,
          recordResolvedEffect: (value) =>
            Effect.sync(() => {
              recorded.push(value);
            }),
        });
        expect(result.status).toBe('accepted_change');
        expect(recorded).toMatchObject([
          {
            intent: { _tag: 'AssignCounterpartyPriceGroup' },
            ref: { originalTarget: organizationIcoProfile },
          },
        ]);
        expect(peer.counterpartyAssignment.bodies[0]).toMatchObject({
          counterpartyRef: { resourceId: '10000000-0000-4000-8000-000000000072' },
          expectedProfileRevision: 3,
          priceGroupRef,
          profile: organizationAssignmentProfile,
          source: { effectId, recordId: 'customer-1' },
        });
      }).pipe(asSymmyWorker),
    );
    suite.effect('validates malformed company commands before any credential or owner HTTP call', () =>
      Effect.gen(function* malformedCompanyBoundary() {
        const adapter = yield* counterpartyAssignmentAdapter;
        for (const reason of ['unbounded narrative', null]) {
          reset();
          const malformed = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)(organizationAssignmentEffect);
          // Deliberately corrupt a decoded fixture to exercise the adapter's runtime input boundary.
          const invalid = Match.value(organizationAssignmentIntent).pipe(
            Match.tag('AssignCounterpartyPriceGroup', (value) => ({ ...value, payload: { ...value.payload, reason } })),
            Match.orElse(() => {
              throw new Error('Counterparty assignment fixture invalid');
            }),
          );
          Object.defineProperty(malformed, 'intent', { value: invalid });
          const result = yield* adapter
            .execute({ ...input(), effect: malformed, legalEntityId: sellingLegalEntityId })
            .pipe(Effect.result);
          expect(Result.isFailure(result)).toBe(true);
          expect(peer.gateway).toHaveLength(0);
          expect(peer.privacy.sent).toHaveLength(0);
          expect(peer.counterpartyAssignment.sent).toHaveLength(0);
        }
      }).pipe(asSymmyWorker),
    );
    suite.effect('retains native company refusal without retrying through personal processing', () =>
      Effect.gen(function* noDenialFallback() {
        reset();
        peer.counterpartyAssignment.fail(
          AssignCounterpartyPriceGroupActionForbiddenProblemSchema,
          AssignCounterpartyPriceGroupActionForbiddenProblemSchema.make({
            code: 'customer_price_group_source_privacy_denied',
            detail: 'Current company processing is denied',
            status: 403,
            title: 'Forbidden',
            type: 'about:blank',
          }),
        );
        const adapter = yield* counterpartyAssignmentAdapter;
        const result = yield* adapter.execute({
          ...input(),
          effect: organizationAssignmentEffect,
          legalEntityId: sellingLegalEntityId,
        });
        expect(result.status).toBe('denied');
        expect(peer.counterpartyAssignment.sent).toHaveLength(1);
        expect(peer.privacy.sent).toHaveLength(0);
        expect(peer.gateway).toHaveLength(1);
        expect(peer.factReads).toBe(0);
      }).pipe(asSymmyWorker),
    );
  });

  describe('company source-writer executor kinds', () => {
    for (const kind of ['service', 'system'] as const) {
      for (const sourceJob of ['party.registry.source-write', 'commerce.customer-context.source-write'] as const) {
        suite.effect(`executes the native ${sourceJob} owner call with its selected ${kind} principal`, () =>
          Effect.gen(function* selectedSourceWriterExecutes() {
            reset();
            const partyWrite = sourceJob === 'party.registry.source-write';
            const principalId =
              kind === 'service'
                ? internalWorkloadPrincipalId({ legalEntityId: sellingLegalEntityId, tenantId, workloadKey: sourceJob })
                : executorPrincipalId;
            const resolver = systemPrincipalContextResolverFromRepository({
              load: () =>
                Effect.succeed(
                  Option.some({ kind, principalStatus: 'active' as const, tenantStatus: 'active' as const }),
                ),
            });
            // The source writer is not the integration.symmy worker. Only its exact registration admits SERVICE.
            const selected = yield* resolver.resolve({
              principalId,
              registration: registerSystemWorkload({ allowServicePrincipal: true, jobKey: sourceJob }),
              runReference: context.deliveryId,
              tenantId,
            });
            const declarationKey = partyWrite
              ? 'party.registry.party.create'
              : 'commerce.customer-context.customer-group-membership-source.apply';
            peer.selectedExecutor = { context: selected, declarationKey };
            if (partyWrite) {
              peer.create.succeed(created);
            } else {
              peer.groupDefinition.succeed(membershipCurrentGroup);
              peer.membership.succeed(membershipResult);
            }
            const selectedEffect = partyWrite ? effect : membershipEffect;
            const adapter = yield* partyWrite ? createAdapter : membershipAdapter;
            const pins: Parameters<SymmyEffectAdapterInput['recordOwnerRequest']>[0][] = [];
            const original = input();
            const execution: SymmyEffectAdapterInput = {
              ...original,
              effect: selectedEffect,
              legalEntityId: sellingLegalEntityId,
              recordOwnerRequest: (pin) => original.recordOwnerRequest(pin).pipe(Effect.tap(recordInto(pins)(pin))),
            };
            const result = yield* adapter.execute(
              partyWrite
                ? execution
                : { ...execution, routeKey: 'customerGroupCustomersBatch', selector: membershipSelector },
            );
            expect(result.status).toBe(partyWrite ? 'accepted_change' : 'accepted_no_change');
            const sent = partyWrite ? peer.create.sent : peer.membership.sent;
            expect(sent).toHaveLength(1);
            expect(sent[0]?.headers.get('idempotency-key')).toBe(selectedEffect.ref.effectId);
            expect(pins).toHaveLength(1);
            expect(pins[0]).toMatchObject({
              authContextRef: selected.authContextRef,
              executorPrincipalId: principalId,
            });
            const intent = yield* Schema.decodeUnknownEffect(SymmyPartyCommerceIntentSchema)(selectedEffect.intent);
            expect(pins[0]?.requestHash).toBe(
              yield* prepareSymmyPartyCommerceRequestHash(intent, {
                legalEntityId: sellingLegalEntityId,
                principalId,
                tenantId,
              }),
            );
            const delegation = peer.gateway.find(
              (request) => 'declarationKey' in request.subject && request.subject.declarationKey === declarationKey,
            );
            const subject = delegation?.subject;
            expect(Schema.is(GatewayRegisteredWorkloadSubjectSchema)(subject)).toBe(true);
            expect(subject).toMatchObject({
              deliveryId: context.deliveryId,
              legalEntityId: sellingLegalEntityId,
              tenantId,
              workerKey: 'integration.symmy.execute-symmy-job',
            });
          }).pipe(asSymmyWorker),
        );
      }
    }
  });

  const ref = (moduleId: string, resource: string, resourceId: string) => ({
    moduleId,
    resourceId,
    resourceType: `${moduleId}.${resource}`,
    tenantId,
  });
  const assortmentRuleEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    effectKey: 'assortment-rule',
    intent: {
      _tag: 'AssortmentRuleFixture',
      source: {
        audience: {
          groupRef: ref('commerce.customer-context', 'customer-group', 'fixture-wholesale'),
          kind: 'COMMERCE_CUSTOMER_GROUP',
        },
        commercialScope: {
          channelRef: ref('commerce.channel', 'channel', 'fixture-wholesale'),
          commerceMarketRef: ref('commerce.market', 'market', 'fixture-market'),
          sellingLegalEntityRef: ref('party.registry', 'legal-entity', sellingLegalEntityId),
          storefrontRef: ref('commerce.storefront', 'storefront', 'fixture-storefront'),
        },
        contractVersion: 'INTERNAL_C14_ASSORTMENT_RULE_V1',
        effect: 'DENY',
        effectiveFrom: '2026-10-01T00:00:00.000Z',
        purpose: 'PURCHASE',
        reason: 'An explicit fixture policy restricts the group',
        selector: { kind: 'PRODUCT', productRef: ref('commerce.catalog', 'product', 'fixture-product') },
        sourceRecordId: 'source-rule-1',
      },
    },
    ref: {
      ...effect.ref,
      mappingVersion: 'INTERNAL_C14_ASSORTMENT_RULE_V1',
      occurrence: {
        occurrenceId: 'occurrence-1',
        record: {
          ...effect.ref.occurrence.record,
          entityKind: 'ASSORTMENT_RULE',
          sourceNamespace: 'policy',
          sourceRecordId: 'source-rule-1',
        },
      },
      operation: {
        entrypointKey: 'commerce.assortment.import-symmy-rule',
        moduleId: 'commerce.assortment',
        schemaVersion: '1',
      },
    },
  });
  const policyClaim = symmyWorkerClaimFor(symmyIntegrationRegistration, [
    { appId: 'assortment', moduleId: 'commerce.assortment' },
  ]);
  const policyContext = deliveryContext(policyClaim.revision);
  const policyProblemSchema = Schema.Struct({
    _tag: Schema.String,
    code: Schema.String,
    detail: Schema.String,
    retryable: Schema.optionalKey(Schema.Boolean),
    status: Schema.Int,
    title: Schema.String,
    type: Schema.String,
  });

  const policyImportRefusal = Effect.gen(function* refusedPolicyImport() {
    reset();
    const { adapters } = yield* SymmyPolicyFixtureAdapters;
    const adapter = adapters.find(
      ({ operation }) => operation.entrypointKey === assortmentRuleEffect.ref.operation.entrypointKey,
    );
    assert.isDefined(adapter);
    const execute = adapter.execute({
      ...input(policyContext),
      effect: assortmentRuleEffect,
      legalEntityId: sellingLegalEntityId,
      routeKey: 'assortmentRulesFixtureBatch',
    });
    const problem = { detail: 'The owner did not import the rule', title: 'Refused', type: 'about:blank' };
    peer.assortmentRule.fail(policyProblemSchema, {
      ...problem,
      _tag: 'ImportSymmyRuleActionIneligibleProblem',
      code: 'action_policy_denied',
      status: 422,
    });
    expect(yield* execute).toMatchObject({ owner: 'commerce.assortment', status: 'denied' });
    peer.assortmentRule.fail(policyProblemSchema, {
      ...problem,
      _tag: 'ImportSymmyRuleActionUnavailableProblem',
      code: 'action_transaction_failed',
      retryable: true,
      status: 503,
    });
    expect(yield* Effect.flip(execute)).toMatchObject({ code: 'symmy_job_worker_unavailable' });
    expect(peer.assortmentRule.bodies).toHaveLength(2);
  });

  suite.layer(SymmyPolicyFixtureAdaptersLive)((policySuite) => {
    policySuite.effect(
      'denies a policy import its owner refuses for good, and retries only an outage of that owner',
      () => policyImportRefusal.pipe(policyClaim.withClaim(policyContext), overSymmyPeers),
    );
  });

  const bulkLegalEntityRef = {
    moduleId: 'core.identity',
    resourceId: sellingLegalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId,
  };
  const customerRef = (resource: string, kind: number, key: string) => ({
    moduleId: 'party.registry',
    resourceId: customerUuid(kind, customerNumber(key)),
    resourceType: `party.registry.${resource}`,
    tenantId,
  });
  const profileRefOf = (kind: 'COUNTERPARTY' | 'RETAIL', key: string) => ({
    ...(kind === 'RETAIL' ? profile : { ...organizationIcoProfile, kind }),
    resourceId: customerUuid(8, customerNumber(key)),
  });
  const createdFor = (key: string) =>
    Schema.decodeUnknownSync(CreatePartyResultSchema)({
      decisionRef: customerRef('party-match-decision', 5, key),
      outcome: 'CREATED',
      partyRef: customerRef('party', 4, key),
    });
  const onboardedFor = (key: string) =>
    Schema.decodeUnknownSync(CounterpartyCustomerOnboardResultSchema)({
      counterpartyCreated: true,
      counterpartyRef: customerRef('counterparty', 6, key),
      legalEntityRef: bulkLegalEntityRef,
      partyRef: customerRef('party', 4, key),
      rolePeriodCreated: true,
      rolePeriodRef: customerRef('counterparty-role-period', 7, key),
      roleType: 'CUSTOMER',
      validFrom: '2026-11-07T00:00:00.000Z',
      validTo: null,
    });
  const profileOutcome = { outcome: 'PROFILE_CREATED', revision: 1, state: 'ACTIVE' };
  const counterpartyProfileFor = (key: string) =>
    Schema.decodeUnknownSync(CreateCounterpartyPurchasingProfileResultSchema)({
      ...profileOutcome,
      profileRef: profileRefOf('COUNTERPARTY', key),
    });
  const retailProfileFor = (key: string) =>
    Schema.decodeUnknownSync(EnsureRetailCustomerProfileResultSchema)({
      ...profileOutcome,
      profileRef: profileRefOf('RETAIL', key),
    });
  const counterpartyProfileEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...retailDependencyEffect,
    dependsOn: [{ effectKey: 'onboard-customer', itemKey: 'customer-1' }],
    effectKey: 'create-profile',
    intent: {
      _tag: 'CreateCounterpartyProfileFromCounterparty',
      fromCounterpartyEffect: { effectKey: 'onboard-customer', itemKey: 'customer-1' },
      payload: {
        effectiveAt: '2026-11-07T00:00:00.000Z',
        partySourceReference: {
          occurrenceId: 'occurrence-1',
          recordId: 'customer-1',
          source: { issuer: 'internal-symmy', namespace: 'customers', recordType: 'CUSTOMER', routeRef: routeId },
        },
        source: {
          effectId,
          issuer: 'internal-symmy',
          mappingRevision: 'mapping-1',
          namespace: 'customers',
          occurrenceId: 'occurrence-1',
          order: 1,
          recordId: 'customer-1',
          recordType: 'CUSTOMER',
          revision: 'source-1',
          route: { id: routeId, revision: 'route-1' },
        },
        subject: { kind: 'COUNTERPARTY', sellingLegalEntityRef: bulkLegalEntityRef },
        trigger: 'AUTHORIZED_ONBOARDING',
      },
    },
    ref: {
      ...effect.ref,
      operation: {
        entrypointKey: 'commerce.customer-context.create-counterparty-purchasing-profile',
        moduleId: 'commerce.customer-context',
        schemaVersion: '1',
      },
    },
  });
  type BulkStep = typeof effect;
  const companySteps: readonly BulkStep[] = [effect, customerOnboardEffect, counterpartyProfileEffect];
  const personSteps: readonly BulkStep[] = [effect, customerOnboardEffect, retailDependencyEffect];
  const sixteen = Array.from({ length: 16 }, (_, index) => index);
  /** The step of one customer: the same command under its own effect id, which a profile command also names as its source. */
  const stepOf = (step: BulkStep, position: number, customer: number): BulkStep => {
    const stepEffectId = customerUuid(position + 1, customer);
    const command = Schema.decodeUnknownSync(SymmyPartyCommerceIntentSchema)(step.intent);
    const intent = Match.value(command).pipe(
      Match.tag('CreateCounterpartyProfileFromCounterparty', 'EnsureRetailProfileFromParty', (value) => ({
        ...value,
        payload: { ...value.payload, source: { ...value.payload.source, effectId: stepEffectId } },
      })),
      Match.orElse((value) => value),
    );
    return Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
      ...step,
      intent: Schema.encodeUnknownSync(SymmyPartyCommerceIntentSchema)(intent),
      ref: { ...step.ref, effectId: stepEffectId },
    });
  };
  const bulkAdapterFor = Effect.fnUntraced(function* bulkAdapterFor(step: BulkStep) {
    const adapters = yield* makeSymmyPartyCommerceAdapters;
    const adapter = yield* Effect.fromNullishOr(
      adapters.find(({ operation }) => operation.entrypointKey === step.ref.operation.entrypointKey),
    );
    const bulk = yield* Effect.fromNullishOr(adapter.bulk);
    return {
      adapter,
      bulk: {
        ...bulk,
        resolve: (request: SymmyEffectAdapterInput) =>
          bulk.resolve(request).pipe(
            Effect.filterOrFail(
              (value) => 'ref' in value,
              () => 'The customer effect was not sent',
            ),
          ),
      },
    };
  });
  const succeedCustomers = () => {
    peer.create.succeed(createdFor('0001'));
    peer.onboard.succeed(onboardedFor('0001'));
    peer.counterpartyProfile.succeed(counterpartyProfileFor('0001'));
    peer.retail.succeed(retailProfileFor('0001'));
    peer.bulkCreate.answerBy(({ items }) =>
      peer.bulkCreate.success({
        items: items.map(({ itemKey }) => ({ itemKey, outcome: 'COMPLETED', result: createdFor(itemKey) })),
      }),
    );
    peer.bulkOnboard.answerBy(({ items }) =>
      peer.bulkOnboard.success({
        items: items.map(({ itemKey }) => ({ itemKey, outcome: 'COMPLETED', result: onboardedFor(itemKey) })),
      }),
    );
    peer.bulkProfile.answerBy(({ items }) =>
      peer.bulkProfile.success({
        items: items.map(({ itemKey }) => ({ itemKey, outcome: 'COMPLETED', result: counterpartyProfileFor(itemKey) })),
      }),
    );
    peer.bulkRetail.answerBy(({ items }) =>
      peer.bulkRetail.success({
        items: items.map(({ itemKey }) => ({ itemKey, outcome: 'COMPLETED', result: retailProfileFor(itemKey) })),
      }),
    );
  };
  const sendOf = (sent: readonly BulkStep[], idempotencyKey: string): SymmyBulkOwnerCallInput => ({
    acceptedPlan: Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
      items: [{ effects: [effect], itemId: effect.itemId, itemKey: 'customer-1' }],
    }),
    context,
    effects: sent,
    idempotencyKey,
    legalEntityId: sellingLegalEntityId,
    readInvocationId: () => Effect.die('No customer step names an invocation of its call'),
    recordOwnerRequest: ({ authContextRef, requestHash }) =>
      Effect.sync(() => {
        peer.hashes.push({ authContextRef, hash: requestHash });
      }),
  });
  const settledStep = (
    sent: BulkStep,
    answer: SymmyBulkOwnerAnswer,
  ): Effect.Effect<SymmyEffectAdapterInput['dependencies'][number], string> =>
    answer.status === 'settled'
      ? Effect.succeed({
          effect: sent,
          itemKey: 'customer-1',
          outcome: Option.some(answer.outcome),
          ownerReceipt: answer.receipt,
          state: 'settled',
          version: 1,
        })
      : Effect.fail('The owner rolled the step back');

  /** Imports the customers step by step, each step in one bulk call whose answers resolve the next step. */
  const importInBulk = Effect.fnUntraced(function* importInBulk(
    steps: readonly BulkStep[],
    customers: readonly number[],
  ) {
    const settled = new Map<number, SymmyEffectAdapterInput['dependencies']>();
    yield* Effect.forEach(
      steps,
      Effect.fnUntraced(function* importStep(step, position) {
        const { bulk } = yield* bulkAdapterFor(step);
        const effects = yield* Effect.forEach(
          customers,
          (customer) =>
            bulk.resolve({
              ...input(),
              dependencies: settled.get(customer) ?? [],
              effect: stepOf(step, position, customer),
              legalEntityId: sellingLegalEntityId,
            }),
          { concurrency: 1 },
        );
        const call = yield* bulk.call(effects.map((sent) => ({ effectId: sent.ref.effectId, version: 1 })));
        const reply = yield* bulk.send(sendOf(effects, call.idempotencyKey));
        const answers = reply.status === 'answered' ? reply.answers : [];
        expect(answers).toHaveLength(customers.length);
        yield* Effect.forEach(
          effects,
          Effect.fnUntraced(function* settleStep(sent, index) {
            const answer = yield* Effect.fromNullishOr(answers[index]);
            const customer = yield* Effect.fromNullishOr(customers[index]);
            expect(answer).toMatchObject({ completed: true, outcome: { status: 'accepted_change' } });
            settled.set(customer, [...(settled.get(customer) ?? []), yield* settledStep(sent, answer)]);
          }),
          { concurrency: 1, discard: true },
        );
      }),
      { concurrency: 1, discard: true },
    );
    return settled;
  });

  describe('bulk owner calls of a customer import', () => {
    // One import or one operation per test: a slow CI runner gives each only a few seconds.
    for (const { calls, customers, receipts, steps } of [
      {
        calls: 3,
        customers: 'companies',
        receipts: ['PartyCreated', 'CounterpartyCustomerOnboarded', 'CounterpartyProfileCreated'],
        steps: companySteps,
      },
      {
        calls: 3,
        customers: 'persons',
        receipts: ['PartyCreated', 'CounterpartyCustomerOnboarded', 'RetailProfileEnsured'],
        steps: personSteps,
      },
    ]) {
      // The call count belongs to the steps, not to the customers: one customer costs what sixteen cost.
      for (const imported of [[1], sixteen]) {
        suite.effect(`imports ${imported.length} ${customers} in ${calls} owner calls`, () =>
          Effect.gen(function* bulkCalls() {
            reset();
            succeedCustomers();
            const settled = yield* importInBulk(steps, imported);
            expect(ownerWork()).toEqual({ calls, credentials: calls });
            // Every customer keeps its own references: the last receipt names what its own first step created.
            for (const customer of imported) {
              expect(
                settled.get(customer)?.map(({ ownerReceipt }) => Option.getOrUndefined(ownerReceipt ?? Option.none())),
              ).toMatchObject(receipts.map((_tag) => ({ _tag })));
            }
          }).pipe(asSymmyWorker),
        );
      }
    }

    // Sent one by one each step of sixteen customers took sixteen calls: 48 for the companies and 48 for the persons.
    for (const { position, steps } of [
      { position: 0, steps: companySteps },
      { position: 1, steps: companySteps },
      { position: 2, steps: companySteps },
      { position: 2, steps: personSteps },
    ]) {
      const step = steps[position] ?? effect;
      suite.effect(`took 16 owner calls to send ${step.ref.operation.entrypointKey} one by one`, () =>
        Effect.gen(function* singleCalls() {
          reset();
          succeedCustomers();
          const dependencies = (yield* importInBulk(steps.slice(0, position), [1])).get(1) ?? [];
          reset();
          succeedCustomers();
          const { adapter } = yield* bulkAdapterFor(step);
          yield* Effect.forEach(
            sixteen,
            (customer) =>
              adapter.execute({
                ...input(),
                dependencies,
                effect: stepOf(step, position, customer),
                legalEntityId: sellingLegalEntityId,
              }),
            { concurrency: 1, discard: true },
          );
          expect(ownerWork()).toEqual({ calls: 16, credentials: 16 });
        }).pipe(asSymmyWorker),
      );
    }

    suite.effect('sends the pinned request again as it was: one key, one body, and only for its own executor', () =>
      Effect.gen(function* resend() {
        reset();
        succeedCustomers();
        const { bulk } = yield* bulkAdapterFor(effect);
        const effects = [3, 1, 2].map((customer) => stepOf(effect, 0, customer));
        const claimed = effects.map((sent) => ({ effectId: sent.ref.effectId, version: 1 }));
        const call = yield* bulk.call(claimed);
        // The key names the set of claims, whatever order they come in, and never another set.
        expect((yield* bulk.call(claimed.toReversed())).idempotencyKey).toBe(call.idempotencyKey);
        expect((yield* bulk.call(claimed.slice(1))).idempotencyKey).not.toBe(call.idempotencyKey);
        expect((yield* bulk.call(claimed.map((claim) => ({ ...claim, version: 2 })))).idempotencyKey).not.toBe(
          call.idempotencyKey,
        );

        const first = yield* bulk.send(sendOf(effects, call.idempotencyKey));
        const [pin] = peer.hashes;
        assert.isDefined(pin);
        const original = { authContextRef: pin.authContextRef, executorPrincipalId, requestHash: pin.hash };
        expect(yield* bulk.send({ ...sendOf(effects, call.idempotencyKey), original })).toEqual(first);
        expect(peer.bulkCreate.sent.map(({ headers }) => headers.get('idempotency-key'))).toEqual([
          call.idempotencyKey,
          call.idempotencyKey,
        ]);
        expect(peer.bulkCreate.bodies[1]).toEqual(peer.bulkCreate.bodies[0]);
        expect(peer.bulkCreate.bodies[0]?.items.map(({ itemKey }) => itemKey)).toEqual(call.effectIds);
        expect(peer.gateway[1]?.subject).toMatchObject({
          declarationKey: 'party.registry.party.create-bulk',
          expectedPrincipalId: executorPrincipalId,
          operationRequirementKey: 'integration.symmy.requirement.worker.party.registry.create-parties-bulk',
        });

        // Another set, or another executor, is another request: it is never sent under the pinned key.
        yield* Effect.flip(bulk.send({ ...sendOf(effects.slice(1), call.idempotencyKey), original }));
        yield* Effect.flip(
          bulk.send({
            ...sendOf(effects, call.idempotencyKey),
            original: { ...original, executorPrincipalId: '10000000-0000-4000-8000-0000000000aa' },
          }),
        );
        expect(peer.bulkCreate.sent).toHaveLength(2);
      }).pipe(asSymmyWorker),
    );

    suite.effect('reads each answer as the single command would be read, and one of another effect as none', () =>
      Effect.gen(function* answers() {
        reset();
        const statuses = Effect.fnUntraced(function* statuses(step: BulkStep, position: number, parents: number) {
          const { bulk } = yield* bulkAdapterFor(step);
          const receipts = [
            { _tag: 'PartyCreated', partyRef: canonicalPartyRef },
            {
              _tag: 'CounterpartyCustomerOnboarded',
              counterpartyRef: customerRef('counterparty', 6, '0001'),
              legalEntityRef: bulkLegalEntityRef,
              partyRef: canonicalPartyRef,
              rolePeriodRef: customerRef('counterparty-role-period', 7, '0001'),
            },
          ].map((receipt) => Schema.decodeUnknownSync(SymmyPartyCommerceOwnerReceiptSchema)(receipt));
          const dependencies = companySteps
            .slice(0, parents)
            .map((parent, index): SymmyEffectAdapterInput['dependencies'][number] => {
              const sent = stepOf(parent, index, 1);
              return {
                ...retailParent(),
                effect: sent,
                outcome: Option.some({
                  effectId: sent.ref.effectId,
                  owner: sent.ref.operation.moduleId,
                  status: 'accepted_change',
                }),
                ownerReceipt: Option.fromUndefinedOr(receipts[index]),
              };
            });
          const effects = yield* Effect.forEach(
            [0, 1, 2],
            (customer) =>
              bulk.resolve({
                ...input(),
                dependencies,
                effect: stepOf(step, position, customer),
                legalEntityId: sellingLegalEntityId,
              }),
            { concurrency: 1 },
          );
          const reply = yield* bulk.send(sendOf(effects, customerUuid(9, position)));
          return reply.status === 'answered'
            ? reply.answers.map((answer) =>
                answer.status === 'settled'
                  ? [answer.outcome.status, answer.completed, Option.isSome(answer.receipt)]
                  : answer.status,
              )
            : reply.status;
        });
        peer.bulkCreate.answerBy(({ items: [first, second, third] }) =>
          peer.bulkCreate.success(
            Schema.decodeUnknownSync(CreatePartiesBulkResultSchema)({
              items: [
                {
                  itemKey: first?.itemKey ?? '',
                  outcome: 'REFUSED',
                  refusal: {
                    _tag: 'PartyEvidenceInsufficient',
                    code: 'party_evidence_insufficient',
                    reason: 'client_source_privacy_denied',
                  },
                },
                { itemKey: second?.itemKey ?? '', outcome: 'UNAVAILABLE' },
                {
                  itemKey: third?.itemKey ?? '',
                  outcome: 'COMPLETED',
                  result: { ...createdFor('0002'), outcome: 'MATCHED_EXISTING' },
                },
              ],
            }),
          ),
        );
        expect(yield* statuses(effect, 0, 0)).toEqual([
          ['denied', false, false],
          'unavailable',
          ['accepted_no_change', true, true],
        ]);
        peer.bulkOnboard.answerBy(({ items }) =>
          peer.bulkOnboard.success(
            Schema.decodeUnknownSync(OnboardCounterpartyCustomersBulkResultSchema)({
              items: items.map(({ itemKey }, index) =>
                index === 0
                  ? {
                      itemKey,
                      outcome: 'REFUSED',
                      refusal: {
                        _tag: 'CounterpartyPartyNotFound',
                        code: 'counterparty_party_not_found',
                        partyId: customerUuid(4, 0),
                        reason: 'No such Party',
                      },
                    }
                  : {
                      itemKey,
                      outcome: 'COMPLETED',
                      result: { ...onboardedFor(itemKey), counterpartyCreated: false, rolePeriodCreated: false },
                    },
              ),
            }),
          ),
        );
        expect(yield* statuses(customerOnboardEffect, 1, 1)).toEqual([
          ['unresolved', false, false],
          ['accepted_no_change', true, true],
          ['accepted_no_change', true, true],
        ]);
        const codes = ['SOURCE_STALE', 'SOURCE_CONFLICT', 'PRIVACY_DENIED'] as const;
        const refusal = (_tag: string, index: number) => ({
          _tag,
          code: codes[index] ?? 'PRIVACY_DENIED',
          reason: 'Refused by the owner',
          retryable: false,
        });
        const refusals = [
          ['stale', false, false],
          ['conflict', false, false],
          ['denied', false, false],
        ];
        peer.bulkProfile.answerBy(({ items }) =>
          peer.bulkProfile.success(
            Schema.decodeUnknownSync(CreateCounterpartyPurchasingProfilesBulkResultSchema)({
              items: items.map(({ itemKey }, index) => ({
                itemKey,
                outcome: 'REFUSED',
                refusal: refusal('CreateCounterpartyPurchasingProfileRejected', index),
              })),
            }),
          ),
        );
        expect(yield* statuses(counterpartyProfileEffect, 2, 2)).toEqual(refusals);
        peer.bulkRetail.answerBy(({ items }) =>
          peer.bulkRetail.success(
            Schema.decodeUnknownSync(EnsureRetailCustomerProfilesBulkResultSchema)({
              items: items.map(({ itemKey }, index) => ({
                itemKey,
                outcome: 'REFUSED',
                refusal: refusal('EnsureRetailCustomerProfileRejected', index),
              })),
            }),
          ),
        );
        expect(yield* statuses(retailDependencyEffect, 1, 1)).toEqual(refusals);

        // An answer under another key proves nothing of this effect, so none of the reply is taken.
        peer.bulkCreate.answerBy(({ items }) =>
          peer.bulkCreate.success({
            items: items
              .map(({ itemKey }) => ({ itemKey, outcome: 'COMPLETED' as const, result: createdFor(itemKey) }))
              .toReversed(),
          }),
        );
        expect(yield* Effect.flip(statuses(effect, 0, 0))).toMatchObject({ code: 'symmy_job_worker_unavailable' });
      }).pipe(asSymmyWorker),
    );

    suite.effect(
      'waits for a workload binding that is not in effect, and denies on the last attempt or a real denial',
      () =>
        Effect.gen(function* workloadUnbound() {
          const last = attestOutboxWorkerHandlerContext({ ...context, attemptNumber: symmyJobRetryPolicy.maxAttempts });
          reset();
          const adapter = yield* createAdapter;
          const { bulk } = yield* bulkAdapterFor(effect);
          const call = sendOf([stepOf(effect, 0, 1)], customerUuid(9, 1));
          refuseCreate(['deny.workload_unbound']);
          for (const waiting of [yield* Effect.flip(adapter.execute(input())), yield* Effect.flip(bulk.send(call))]) {
            expect(isRetryableOwnerFailure(waiting)).toBe(true);
            expect(isUncommittedOwnerAnswer(waiting)).toBe(true);
          }
          expect(yield* adapter.execute(input(last)).pipe(withSymmyWorkerClaim(last))).toMatchObject({
            status: 'denied',
          });
          expect(yield* bulk.send({ ...call, context: last }).pipe(withSymmyWorkerClaim(last))).toEqual({
            status: 'unbound',
          });
          refuseCreate(['deny.insufficient_grant']);
          expect(yield* adapter.execute(input())).toMatchObject({ status: 'denied' });
          expect(yield* bulk.send(call)).toEqual({ status: 'refused' });
        }).pipe(asSymmyWorker),
    );

    suite.effect('tells a call that may be sent again from a refused one and from one whose reply is gone', () =>
      Effect.gen(function* failures() {
        const { bulk } = yield* bulkAdapterFor(effect);
        const send = bulk.send(sendOf([stepOf(effect, 0, 1)], customerUuid(9, 1)));
        const problem = { detail: 'Internal fixture', title: 'Fixture problem', type: 'about:blank' };
        reset();
        peer.bulkCreate.fail(
          PartyCommandUnavailableProblemSchema,
          PartyCommandUnavailableProblemSchema.make({ ...problem, retryable: true, status: 503 }),
        );
        expect(isRetryableOwnerFailure(yield* Effect.flip(send))).toBe(true);
        peer.bulkCreate.fail(
          PartyCommandCommitIndeterminateProblemSchema,
          PartyCommandCommitIndeterminateProblemSchema.make({
            ...problem,
            invocationId: yield* Schema.decodeUnknownEffect(
              PartyCommandCommitIndeterminateProblemSchema.fields.invocationId,
            )(invocationId),
            resolution: 'RESOLVE_COMMIT',
            retryCommand: false,
            status: 503,
          }),
        );
        expect(isRetryableOwnerFailure(yield* Effect.flip(send))).toBe(false);
        peer.bulkCreate.fail(
          PartyCommandForbiddenProblemSchema,
          PartyCommandForbiddenProblemSchema.make({ ...problem, status: 403 }),
        );
        expect(yield* send).toEqual({ status: 'refused' });
        peer.bulkCreate.fail(
          PartyCommandAlreadyCommittedProblemSchema,
          PartyCommandAlreadyCommittedProblemSchema.make({
            ...problem,
            code: 'action_already_committed',
            invocationId: yield* Schema.decodeUnknownEffect(
              PartyCommandAlreadyCommittedProblemSchema.fields.invocationId,
            )(invocationId),
            resolution: 'REFRESH_GOVERNED_READS',
            retryCommand: false,
            status: 409,
          }),
        );
        // Whatever Core still holds of it, the call stays open: its effects are not sent again under another key.
        expect(isRetryableOwnerFailure(yield* Effect.flip(send))).toBe(false);
      }).pipe(asSymmyWorker),
    );
  });

  const vatBuyer = '10000000-0000-4000-8000-000000000072';
  const vatInput = (resourceId: string, vatPayer: boolean): SymmyEffectAdapterInput => ({
    ...input(),
    dependencies: [
      {
        ...counterpartyProfileParent('accepted_change'),
        effect: Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
          ...effect,
          effectKey: 'counterparty-onboard',
          ref: {
            ...effect.ref,
            operation: {
              entrypointKey: 'party.registry.counterparty-customer-onboard',
              moduleId: 'party.registry',
              schemaVersion: '1',
            },
          },
        }),
        outcome: Option.some({ effectId: effect.ref.effectId, owner: 'party.registry', status: 'accepted_change' }),
        ownerReceipt: Option.some(
          Schema.decodeUnknownSync(SymmyPartyCommerceOwnerReceiptSchema)({
            _tag: 'CounterpartyCustomerOnboarded',
            counterpartyRef: {
              moduleId: 'party.registry',
              resourceId,
              resourceType: 'party.registry.counterparty',
              tenantId,
            },
            partyRef: canonicalPartyRef,
          }),
        ),
      },
      counterpartyProfileParent('accepted_no_change'),
    ],
    effect: Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
      ...effect,
      dependsOn: ['counterparty-onboard', 'counterparty-profile'],
      effectKey: 'buyer-vat-status',
      intent: {
        _tag: 'ImportBuyerVatStatusFromCounterparty',
        fromCounterpartyEffect: { effectKey: 'counterparty-onboard', itemKey: 'customer-1' },
        payload: {
          issuerId: 'internal-symmy',
          observedAt: '2026-11-07T00:00:00.000Z',
          routeId,
          sourceNamespace: 'customers',
          sourceRecordId: 'customer-1',
          sourceRevision: 'revision-1',
          vatPayer,
        },
      },
      ref: {
        ...effect.ref,
        operation: {
          entrypointKey: 'commerce.tax.import-buyer-vat-status',
          moduleId: 'commerce.tax',
          schemaVersion: '1',
        },
      },
    }),
    legalEntityId: sellingLegalEntityId,
    routeKey: 'customersBatch',
  });
  const vatAdapter = Effect.gen(function* vatAdapter() {
    const adapters = yield* makeSymmyPartyCommerceAdapters;
    const adapter = adapters.find(
      (candidate) => candidate.operation.entrypointKey === 'commerce.tax.import-buyer-vat-status',
    );
    assert.isOk(adapter !== undefined);
    return adapter;
  });
  describe('organization buyer VAT import', () => {
    suite.effect('pins the same buyer as both receipts and preserves explicit false and true for TAX', () =>
      Effect.gen(function* sendBuyerVat() {
        const adapter = yield* vatAdapter;
        for (const vatPayer of [false, true]) {
          reset();
          peer.buyerVat.succeed(
            yield* Schema.decodeUnknownEffect(ImportBuyerVatStatusResultSchema)({
              _tag: 'RECORDED',
              created: true,
              revision: 1,
              sourceEffectSettlement: { changed: true, key: effectId },
            }),
          );
          const recorded: unknown[] = [];
          const result = yield* adapter.execute({
            ...vatInput(vatBuyer, vatPayer),
            recordResolvedEffect: (value) =>
              Effect.sync(() => {
                recorded.push(value);
              }),
          });
          expect(result.status).toBe('accepted_change');
          const payload = {
            counterpartyRef: vatBuyer,
            routeId,
            sourceEffectId: effectId,
            sourceRecordId: 'customer-1',
            vatPayer,
          };
          expect(recorded).toMatchObject([{ intent: { _tag: 'ImportBuyerVatStatus', payload } }]);
          expect(peer.buyerVat.bodies).toMatchObject([payload]);
          expect(peer.gateway).toMatchObject([{ audience: 'tax', subject: { _tag: 'RegisteredWorkload' } }]);
          const resolved = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)(recorded[0]);
          const pinned = yield* withOriginalRequest({ ...vatInput(vatBuyer, vatPayer), effect: resolved });
          peer.fact = { actionInvocationId: invocationId, sourceEffectOutcome: 'changed', status: 'succeeded' };
          expect(yield* adapter.recover(pinned)).toMatchObject({
            outcome: { status: 'accepted_change' },
            status: 'settled',
          });
          expect(yield* adapter.recover({ ...pinned, originalRequestHash: '0'.repeat(64) })).toEqual({
            status: 'unavailable',
          });
          peer.fact = { actionInvocationId: invocationId, sourceEffectOutcome: 'rejected', status: 'succeeded' };
          expect(yield* adapter.recover(pinned)).toMatchObject({ outcome: { status: 'denied' }, status: 'settled' });
          expect(peer.buyerVat.sent).toHaveLength(1);
        }
      }).pipe(asSymmyWorker),
    );
    suite.effect(
      'does not infer a VAT handover failure from an ambiguous TAX denial or unrelated permission reasons',
      () =>
        Effect.gen(function* deniedBuyerVat() {
          const adapter = yield* vatAdapter;
          const forbidden = makeProblemDetailsSchema('ImportBuyerVatStatusActionForbiddenProblem', 403, {
            code: Schema.String,
            reasons: Schema.Array(Schema.String),
          });
          for (const refusal of [
            { code: 'tax_buyer_vat_import_access_denied', reasons: [] },
            { code: 'tax_buyer_vat_import_access_denied', reasons: ['SOURCE_NOT_AUTHORITATIVE'] },
            { code: 'action_permission_denied', reasons: ['SOURCE_NOT_AUTHORITATIVE', 'private-owner-text'] },
          ]) {
            reset();
            peer.buyerVat.fail(
              forbidden,
              forbidden.make({
                ...refusal,
                detail: 'The principal is not permitted to perform this Action.',
                status: 403,
                title: 'Action forbidden',
                type: 'https://ontos.dev/problems/action-forbidden',
              }),
            );
            expect(yield* adapter.execute(vatInput(vatBuyer, false))).toEqual({
              effectId,
              owner: 'commerce.tax',
              reasonCode: refusal.reasons.length === 1 ? 'vat_source_not_authoritative' : refusal.code,
              status: 'denied',
            });
            expect(peer.buyerVat.sent).toHaveLength(1);
          }
        }).pipe(asSymmyWorker),
    );
    suite.effect('does not request a credential when the profile belongs to a different buyer', () =>
      Effect.gen(function* refuseOtherBuyer() {
        reset();
        const adapter = yield* vatAdapter;
        const result = yield* adapter
          .execute(vatInput('10000000-0000-4000-8000-000000000073', false))
          .pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(true);
        expect(peer.gateway).toHaveLength(0);
        expect(peer.buyerVat.sent).toHaveLength(0);
      }).pipe(asSymmyWorker),
    );
  });
});
