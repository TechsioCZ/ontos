import { EmailDeliveryService, EmailDeliveryUnavailable } from '@app/email-delivery/server';
import { Effect, Layer, Option } from 'effect';

import { CommercePortalAuthEmailRoute } from '../../../src/portal-auth/communications/email-route.ts';
import { PortalAuthIssuanceStateUnavailable } from '../../../src/portal-auth/communications/issuance-state-unavailable.ts';
import { CommercePortalAuthIssuedFacts } from '../../../src/portal-auth/communications/issued-facts.ts';
import {
  CommercePortalAuthProtectedHandoff,
  protectedHandoffLayerOverProbe,
} from '../../../src/portal-auth/communications/protected-handoff.ts';
import {
  CommercePortalAuthVerificationReplay,
  verificationReplayLayer,
} from '../../../src/portal-auth/communications/verification-replay.ts';
import { CommercePortalAuthAccountCreationReconciliationService } from './account-creation-reconciliation-service.ts';
import { CommercePortalAuthAccountCreationUnavailable } from './account-creation-unavailable.ts';
import { CommercePortalAuthAccountLookupService } from './account-lookup-service.ts';
import { CommercePortalAuthCommunicationsEmailLive } from './communications-email-delivery.ts';
import { ledgerProbeOver } from './communications-ledger-probe.ts';
import { CommercePortalAuthRecoveryStoreService } from './recovery/store-service.ts';
import { withSafeCause } from './safe-failure.ts';
import { CommercePortalAuthTransactionalEmailLive } from './transactional-email.ts';

/**
 * The compositions of the Portal Auth e-mail (#1406, R-D13, #1681): the raw delivery behind the ledger registration for each
 * route, the one replay rule of an enrollment, and the issuance state the owner Reads answer from. Every requirement stays
 * visible: the composition root (`api/index.ts`) selects ONE delivery from the deployment's route declaration
 * (`email-route.ts`) and supplies the replay rule its route beside it; a composition that installs neither does not build,
 * so no deployment falls open by omission (#1282).
 *
 * - `commercePortalAuthDirectEmailRouteLive`: the unchanged English direct sender;
 * - `routeGuardedEmailDeliveryLive`: put under that sender, it asks the route at each send, for a deployment that declares
 *   no route or whose route cannot be told: nothing is sent unless it answers `DIRECT`;
 * - `commercePortalAuthCommunicationsEmailRouteLive`: the Communications-routed delivery over Auth's own protected handoff
 *   (the sealed store of D2 and the ledger probe over Auth's own recovery ledger), the trusted Tenant of the realm and the
 *   one-time-code challenge key reader.
 *
 * Each carries the SAME replay rule: which route an operation is on is its pin and Auth's own issuance, not the composition.
 * A realm answers its issuance state on every route, so work committed on Communications stays readable after a switch.
 */

const unavailable = () => Effect.fail(new PortalAuthIssuanceStateUnavailable({ flow: 'verify-email' }));
const blocked = () => new EmailDeliveryUnavailable({ reason: 'configuration' });

/** A host with no realm holds no issuance: every question about one is the typed unavailable, never an invented fact. */
export const commercePortalAuthNoRealmIssuanceStateLive = Layer.succeed(CommercePortalAuthProtectedHandoff, {
  assess: unavailable,
  currentness: unavailable,
  forget: unavailable,
  hold: () => Effect.die('A host without the realm holds no Portal Auth issuance'),
  issuanceOf: unavailable,
  release: unavailable,
  reserve: () => Effect.void,
  settle: unavailable,
  takeReservation: () => Effect.succeedNone,
});

export const commercePortalAuthDirectEmailRouteLive = Layer.mergeAll(
  CommercePortalAuthTransactionalEmailLive,
  verificationReplayLayer,
);

/**
 * The host's `EmailDeliveryService` asked for the route before each send, for a deployment that declares no route or whose
 * route cannot be told: a route that is not `DIRECT` Now sends nothing and no provider is asked.
 */
export const routeGuardedEmailDeliveryLive = Layer.effect(
  EmailDeliveryService,
  Effect.gen(function* makeRouteGuardedEmailDelivery() {
    const delivery = yield* EmailDeliveryService;
    const emailRoute = yield* CommercePortalAuthEmailRoute;
    const onlyDirect = emailRoute.current.pipe(
      Effect.mapError((cause) => withSafeCause(blocked(), cause)),
      Effect.filterOrFail((route) => route === 'DIRECT', blocked),
    );
    return { send: (message) => onlyDirect.pipe(Effect.andThen(delivery.send(message))) };
  }),
);

/**
 * The enrollment continuation's own verification send, held to the route its operation started on (#1681): it is asked of the
 * replay rule first, and a route that differs or cannot be told leaves the operation unavailable, with nothing sent. On the
 * original route the continuation behaves exactly as without this.
 */
export const routePinnedAccountCreationReconciliationLive = Layer.effect(
  CommercePortalAuthAccountCreationReconciliationService,
  Effect.gen(function* makeRoutePinnedReconciliation() {
    const reconciliation = yield* CommercePortalAuthAccountCreationReconciliationService;
    const lookup = yield* CommercePortalAuthAccountLookupService;
    const replay = yield* CommercePortalAuthVerificationReplay;
    const reissueVerificationEmail = Effect.fn('CommercePortalAuth.reissueOnOriginalRoute')(function* reissue(input: {
      readonly ownerInvocationId: string;
    }) {
      const subject = yield* lookup.subjectForOwnerInvocation(input);
      if (Option.isSome(subject)) {
        const pinnedRoute = yield* lookup.emailRouteOfSubject({ providerSubjectId: subject.value });
        yield* replay.requireOriginalRoute({ ownerInvocationId: input.ownerInvocationId, pinnedRoute }).pipe(
          Effect.mapError((cause) =>
            withSafeCause(
              new CommercePortalAuthAccountCreationUnavailable({
                reason: 'Commerce portal account reconciliation does not send on another e-mail route',
              }),
              cause,
            ),
          ),
        );
      }
      return yield* reconciliation.reissueVerificationEmail(input);
    });
    return { reissueVerificationEmail };
  }),
);

/** What Auth itself STORED about an issuance, read from its own recovery ledger. */
export const commercePortalAuthIssuedFactsLive = Layer.effect(
  CommercePortalAuthIssuedFacts,
  Effect.gen(function* makeIssuedFacts() {
    const store = yield* CommercePortalAuthRecoveryStoreService;
    return {
      locateOtpChallenge: store.locateOtpChallenge,
      peekEmailVerificationLedger: store.peekEmailVerificationLedger,
      peekPasswordResetLedger: store.peekPasswordResetLedger,
    };
  }),
);

/**
 * The protected handoff of a Communications-routed deployment: what the issuance-source Read and the delivery both answer from.
 * Sealed under the realm secret in Auth's own store, its Current state read from Auth's own recovery ledger.
 */
export const commercePortalAuthCommunicationsIssuanceStateLive = protectedHandoffLayerOverProbe(
  CommercePortalAuthRecoveryStoreService.pipe(Effect.map(ledgerProbeOver)),
);

export const commercePortalAuthCommunicationsEmailRouteLive = Layer.mergeAll(
  CommercePortalAuthCommunicationsEmailLive,
  verificationReplayLayer,
);
