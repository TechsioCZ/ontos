import { AccessPortalProjection, portalPrincipalInLegalEntity } from '@app/core-runtime/access/portal';
import { AccessPortalAdmissions } from '@app/core-runtime/access/portal/runtime';
import { bindGovernedActionHttp, decodeActionEndpointHeaders } from '@app/core-runtime/http/action-runner';
import { Effect, HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import type { HttpServerRequest } from 'effect/http';
import type { SecureRandom } from 'effect/crypto';
import { ActionCommitLookup, ModuleEntrypointGateway } from '@app/core-runtime';
import type { ActionRuntime, PrincipalEligibility } from '@app/core-runtime';
import { Option, Redacted, Schema } from 'effect';

import { commerceCustomerContextApi } from '../shared/api.ts';
import { AcceptCounterpartyAccessInvitationPayloadSchema } from '../shared/invitation-acceptance/acceptance-api.ts';
import type { AcceptCounterpartyAccessInvitationResult } from '../shared/invitation-acceptance/acceptance-api.ts';
import type { ClaimCounterpartyAccessInvitationPayload } from '../shared/actions/claim-counterparty-access-invitation.ts';
import { CounterpartyAccessContractViolation } from '../shared/domain/access-error.ts';
import type { CounterpartyInvitationProofSealer } from '../shared/domain/access-port.ts';
import { CounterpartyAccessUnavailable } from '../shared/domain/counterparty-access-unavailable.ts';
import { claimCounterpartyAccessInvitationAction } from '../src/actions/claim-counterparty-access-invitation.action.ts';
import { invitationAcceptanceTransactionFor } from '../src/invitation-acceptance/acceptance-transaction.ts';
import {
  acceptCounterpartyAccessInvitation,
  InvitationAcceptanceRefused,
} from '../src/invitation-acceptance/accept-invitation.ts';
import { COUNTERPARTY_INVITEE_PORTAL_ROLE } from '../src/portal-access/portal-roles.ts';
import { counterpartyInvitationRedemptionSource } from '../src/portal-access/portal-sources.ts';
import { CommercePortalAuthVerifiedAddressService } from '../src/portal-auth/persistence/portal-auth-verified-address.ts';
import { CommerceAuthSha256 } from '../src/portal-auth/sha256.ts';
import {
  acceptanceRefusalProblem,
  acceptCounterpartyAccessInvitationProblem,
  acceptCounterpartyAccessInvitationSchemaErrorLive,
  mapAcceptCounterpartyAccessInvitationProblem,
} from './accept-counterparty-access-invitation-problems.ts';
import { authenticateInvitationAcceptancePrincipal } from './invitation-acceptance/acceptance-principal.ts';
import { recordedUnderCorrelation } from './invitation-acceptance/request-identity-seam.ts';

/**
 * Accepting a Counterparty access invitation as an already signed-in storefront customer (product owner, 8 December
 * 2026). The caller is the customer itself: the edge forwards the customer's own Shell-issued assertion, so no module
 * relays anybody and no delegation pair is involved. The assertion names the inviting company (the Selling Legal
 * Entity of the storefront) and the trusted Storefront; the customer's own verified address is read from the Commerce
 * portal session that assertion was issued for, never from the request.
 *
 * The enrollment journey's mechanism, for a session that already exists: the secret is redeemed for the customer, the
 * customer is admitted as the invitation's invitee for as long as the proof is valid, and the governed claim Action
 * grants the invited Permissions as the customer. The secret never leaves this handler except as its digests.
 */
const problem = acceptCounterpartyAccessInvitationProblem;
const isContractViolation = Schema.is(CounterpartyAccessContractViolation);

const ownerFailureProblem = (
  failure: CounterpartyAccessContractViolation | CounterpartyAccessUnavailable | InvitationAcceptanceRefused,
) => {
  if (Schema.is(InvitationAcceptanceRefused)(failure)) {
    return acceptanceRefusalProblem(failure);
  }
  return mapAcceptCounterpartyAccessInvitationProblem(failure);
};

const repeatUnreadable = (cause?: unknown) =>
  Object.defineProperty(
    new CounterpartyAccessUnavailable({
      code: 'counterparty_access_unavailable',
      reason: 'What this Idempotency-Key already committed cannot be read',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

const admissionUnavailable = (cause: unknown) =>
  Object.defineProperty(
    new CounterpartyAccessUnavailable({
      code: 'counterparty_access_unavailable',
      reason: 'The invited customer could not be admitted to the Selling Legal Entity',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

const execute = Effect.fn('AcceptCounterpartyAccessInvitationServer.execute')(function* executeAcceptance(
  payload: typeof AcceptCounterpartyAccessInvitationPayloadSchema.Encoded,
  request: HttpServerRequest.HttpServerRequest,
) {
  const correlationId = request.headers['x-correlation-id'];
  if (correlationId !== undefined && correlationId.length > 200) {
    return yield* Effect.fail(problem.invalid());
  }
  const endpointHeaders = yield* decodeActionEndpointHeaders(request.headers).pipe(Effect.mapError(problem.invalid));
  // Ahead of the redemption on purpose: the claim Action requires the key, and finding it missing after the secret
  // was redeemed would leave the proof held for nothing.
  if (endpointHeaders.idempotencyKey === undefined) {
    return yield* Effect.fail(problem.precondition());
  }
  const input = yield* Schema.decodeEffect(AcceptCounterpartyAccessInvitationPayloadSchema, {
    onExcessProperty: 'error',
  })(payload).pipe(Effect.mapError(problem.invalid));
  const principal = yield* authenticateInvitationAcceptancePrincipal(Redacted.make(request.headers['authorization']), {
    authentication: problem.authentication,
    unavailable: () => problem.unavailable('operation_context_unavailable'),
  });
  const { legalEntityId } = principal;
  if (legalEntityId === undefined) {
    // Only a customer of one storefront's company can accept that company's invitation.
    return yield* Effect.fail(problem.forbidden('operation_context_invalid'));
  }
  const claimPrincipal = yield* Effect.fromResult(portalPrincipalInLegalEntity(principal, legalEntityId)).pipe(
    Effect.mapError((scopeFailure) =>
      Object.defineProperty(problem.forbidden('principal_scope_mismatch'), 'cause', {
        enumerable: false,
        value: scopeFailure,
      }),
    ),
  );
  const customer = {
    ...principal,
    correlationId: correlationId ?? `commerce-invitation-acceptance:${input.invitationId}`,
    legalEntityId,
  };

  const addresses = yield* CommercePortalAuthVerifiedAddressService;
  const transaction = yield* invitationAcceptanceTransactionFor(customer);
  const digest = yield* CommerceAuthSha256;
  const admissions = yield* AccessPortalAdmissions;
  const projection = yield* AccessPortalProjection;
  const runActionHttp = bindGovernedActionHttp({ authenticate: () => Effect.succeed(claimPrincipal) });
  // the claim Action's own service graph, handed to it explicitly as the enrollment claim does
  const claimActionServices = yield* Effect.context<
    | AccessPortalProjection
    | ActionRuntime
    | CounterpartyInvitationProofSealer
    | SecureRandom.SecureRandom
    | CommerceAuthSha256
    | PrincipalEligibility
  >();
  const entrypointGateway = yield* ModuleEntrypointGateway;
  const commitLookup = yield* Effect.serviceOption(ActionCommitLookup);
  /** The claim this request's own Idempotency-Key already committed, if any. */
  const claimCommittedUnderKey = Option.match(commitLookup, {
    onNone: () => Effect.fail(repeatUnreadable()),
    onSome: (lookup) =>
      lookup
        .committedInvocationOfKey({
          actionKey: claimCounterpartyAccessInvitationAction.descriptor.actionKey,
          idempotencyKey: endpointHeaders.idempotencyKey,
          principal: claimPrincipal,
        })
        .pipe(Effect.mapError(repeatUnreadable)),
  });
  /**
   * The check the claim Action runs, asked before the secret is redeemed and after the replay read (a repeat of an
   * accepted invitation is answered as before): the Action runs it only after the secret was redeemed and the invitee
   * admitted, so a Tenant without Customer Context would keep both. The snapshot is prepared without intrinsic
   * dependencies, as the Action runtime does for a module that declares none; the acceptance test pins that. The
   * refusals are the ones the claim's answer already maps.
   */
  const claimEntrypoint = claimCounterpartyAccessInvitationAction.descriptor.entrypoint;
  const moduleStateGate = entrypointGateway.prepareSnapshot(claimPrincipal, [claimEntrypoint]).pipe(
    Effect.flatMap((snapshot) => entrypointGateway.check(snapshot, claimEntrypoint)),
    Effect.mapError(mapAcceptCounterpartyAccessInvitationProblem),
  );
  const customerVerifiedEmail = yield* addresses
    .ofSession(principal.authContextRef)
    .pipe(Effect.mapError(ownerFailureProblem));

  const accepted = yield* acceptCounterpartyAccessInvitation(
    {
      admitRecipient: (redeemed) =>
        admissions
          .grant(customer, {
            legalEntityId,
            principalId: customer.principalId,
            role: COUNTERPARTY_INVITEE_PORTAL_ROLE,
            source: counterpartyInvitationRedemptionSource(redeemed.invitationId, redeemed.proofReference),
            validUntil: redeemed.validUntil,
          })
          .pipe(Effect.andThen(projection.project(customer)), Effect.mapError(admissionUnavailable)),
      claimCommittedUnderKey,
      digest,
      moduleStateGate,
      runClaimAction: (claimPayload: ClaimCounterpartyAccessInvitationPayload) =>
        runActionHttp({
          endpointHeaders,
          internalProblem: problem.internal,
          invalidCorrelationProblem: problem.invalid,
          // the Action's own decision about the invitation stays readable to the acceptance
          mapError: (error) =>
            isContractViolation(error) ? error : mapAcceptCounterpartyAccessInvitationProblem(error),
          payload: claimPayload,
          registration: claimCounterpartyAccessInvitationAction,
          requestHeaders: {
            authorization: Redacted.make(request.headers['authorization']),
            'x-correlation-id': correlationId,
          },
        }).pipe(Effect.provideContext(claimActionServices)),
      transaction,
    },
    {
      customer,
      customerVerifiedEmail,
      invitationId: input.invitationId,
      proofReference: input.claimProofReference,
      secret: input.invitationSecret,
    },
  ).pipe(
    Effect.catchTags({
      CounterpartyAccessContractViolation: (failure) => failure.pipe(ownerFailureProblem, Effect.fail),
      CounterpartyAccessUnavailable: (failure) => failure.pipe(ownerFailureProblem, Effect.fail),
      InvitationAcceptanceRefused: (failure) => failure.pipe(ownerFailureProblem, Effect.fail),
    }),
  );
  return {
    counterpartyId: accepted.counterpartyResourceId,
    invitationId: accepted.invitationId,
    outcome: accepted.outcome,
    permissions: accepted.permissions,
    scope: accepted.scope,
  } satisfies AcceptCounterpartyAccessInvitationResult;
});

export const acceptCounterpartyAccessInvitationApiLive = HttpApiBuilder.group(
  commerceCustomerContextApi,
  'acceptCounterpartyAccessInvitation',
  (handlers) =>
    handlers.handle('execute', ({ payload, request }) => recordedUnderCorrelation(execute(payload, request), request)),
).pipe(Layer.provide(acceptCounterpartyAccessInvitationSchemaErrorLive));
