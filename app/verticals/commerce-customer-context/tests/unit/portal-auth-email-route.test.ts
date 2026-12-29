import { ConfigProvider, DateTime, Effect, Layer, Option, Redacted } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import { CommercePortalAuthCommunicationOutcomeReader } from '../../src/portal-auth/communications/communication-outcome-reader.ts';
import type { PortalAuthSourceOutcome } from '../../src/portal-auth/communications/communication-outcome-reader.ts';
import {
  declaredEmailRouteLayer,
  portalAuthEmailRouteDeclaration,
  undeterminedEmailRouteLayer,
} from '../../src/portal-auth/communications/email-route.ts';
import type { PortalAuthEmailRoute } from '../../src/portal-auth/communications/email-route.ts';
import { CommercePortalAuthProtectedHandoff } from '../../src/portal-auth/communications/protected-handoff.ts';
import { portalAuthRelayPlanOf } from '../../src/portal-auth/communications/relay-plan.ts';
import {
  CommercePortalAuthVerificationReplay,
  enrollmentVerificationIssuanceRef,
  verificationReplayLayer,
} from '../../src/portal-auth/communications/verification-replay.ts';
import { handoffOverDouble, holdWithRequest } from '../support/portal-auth-communication-store.double.ts';

/**
 * #1681: what the route declaration, the worker host and the enrollment replay rule decide. Pure decisions over the store and
 * outcome doubles (LABELLED); the real compositions and `commerce_auth` are in `portal-auth-route-pinning.test.ts`.
 */

const KEY = 'COMMERCE_PORTAL_AUTH_COMMUNICATION_RELAY_API_KEY';
const ROUTE = 'COMMERCE_PORTAL_AUTH_EMAIL_ROUTE';

describe('the deployment declares its route; a credential never selects one', () => {
  it.effect.each([
    [{}, 'DIRECT_UNLESS_REQUESTED'],
    [{ [ROUTE]: '  ' }, 'DIRECT_UNLESS_REQUESTED'],
    [{ [KEY]: ' ' }, 'DIRECT_UNLESS_REQUESTED'],
    [{ [KEY]: ['$', '{migrator_RELAY_KEY}'].join('') }, 'ROUTE_NOT_DECLARED'],
    [{ [KEY]: 'fictional-relay-key' }, 'ROUTE_NOT_DECLARED'],
    [{ [KEY]: 'fictional-relay-key', [ROUTE]: 'DIRECT' }, 'DIRECT'],
    [{ [ROUTE]: 'DIRECT' }, 'DIRECT'],
    // a Communications deployment that lost its credential is still on Communications, never direct
    [{ [ROUTE]: 'COMMUNICATIONS' }, 'COMMUNICATIONS'],
    [{ [KEY]: 'fictional-relay-key', [ROUTE]: ' COMMUNICATIONS ' }, 'COMMUNICATIONS'],
    [{ [ROUTE]: 'communications' }, 'ROUTE_INVALID'],
  ] as const)('%j is %s', ([environment, declaration]) =>
    Effect.gen(function* declared() {
      expect(
        yield* portalAuthEmailRouteDeclaration.pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(environment)),
        ),
      ).toBe(declaration);
    }),
  );

  it.each([
    ['COMMUNICATIONS', true, true, 'RELAY'],
    // a worker that is on the other route than the API still drains what was committed
    ['DIRECT', true, true, 'RELAY'],
    ['COMMUNICATIONS', true, false, 'RELAY_CREDENTIAL_MISSING'],
    ['DIRECT', true, false, 'SWEEP_ONLY'],
    ['ROUTE_NOT_DECLARED', true, true, 'ROUTE_NOT_DECLARED'],
    ['ROUTE_INVALID', true, true, 'ROUTE_INVALID'],
    // a deployment that never adopted Communications, and a host without the realm, compose nothing
    ['DIRECT_UNLESS_REQUESTED', true, false, 'NOTHING'],
    ['COMMUNICATIONS', false, true, 'NOTHING'],
  ] as const)('the worker of %s (realm %s, credential %s) runs %s', (declaration, realm, credential, plan) => {
    expect(portalAuthRelayPlanOf(declaration, { realmConfigured: realm, relayCredentialNamed: credential })).toBe(plan);
  });
});

const INVOCATION = '22222222-2222-4222-8222-222222222222';
const SUBJECT = 'subject-1';
const ISSUED_AT = DateTime.makeUnsafe('2099-11-19T10:00:00.000Z');

/** One replay of one operation, on `current`, pinned to `pin`, with or without its issuance held. */
const replayOf = (options: {
  readonly current: PortalAuthEmailRoute | 'UNDETERMINED';
  readonly held: boolean;
  readonly outcome: PortalAuthSourceOutcome;
  readonly pin: PortalAuthEmailRoute | undefined;
}) => {
  const handoff = handoffOverDouble(() => Effect.succeed('CURRENT'));
  const route =
    options.current === 'UNDETERMINED'
      ? undeterminedEmailRouteLayer('ROUTE_NOT_DECLARED')
      : declaredEmailRouteLayer(options.current);
  const reader = Layer.succeed(CommercePortalAuthCommunicationOutcomeReader, {
    outcomeOf: () =>
      options.held
        ? Effect.succeed(options.outcome)
        : Effect.die('an issuance Auth never held has no request whose outcome could be asked'),
  });
  const replayLive = verificationReplayLayer.pipe(
    Layer.provide(Layer.mergeAll(route, handoff, reader, commercePortalAuthPlatformCryptoLive)),
  );
  return Effect.scoped(
    Effect.flatMap(Layer.build(Layer.mergeAll(handoff, replayLive, commercePortalAuthPlatformCryptoLive)), (context) =>
      Effect.gen(function* replayed() {
        const replay = yield* CommercePortalAuthVerificationReplay;
        const store = yield* CommercePortalAuthProtectedHandoff;
        if (options.held) {
          const issuanceRef = yield* enrollmentVerificationIssuanceRef(INVOCATION);
          yield* holdWithRequest(
            store,
            {
              endpoint: Redacted.make('fictional@example.test'),
              issuance: {
                expiresAt: DateTime.add(ISSUED_AT, { hours: 1 }),
                flow: 'verify-email',
                issuanceRef,
                issuedAt: ISSUED_AT,
                providerSubjectId: SUBJECT,
              },
              secret: Redacted.make('https://fictional.example.test/verify'),
            },
            true,
          );
        }
        const decision = yield* replay
          .begin({
            emailVerified: false,
            ownerInvocationId: INVOCATION,
            pinnedRoute: Option.fromNullishOr(options.pin),
            providerSubjectId: SUBJECT,
            replay: true,
          })
          .pipe(Effect.match({ onFailure: ({ reason }) => reason, onSuccess: (value) => value }));
        const reserved = yield* store.takeReservation('verify-email', SUBJECT);
        return [decision, Option.isSome(reserved) ? 'RESERVED' : 'NOTHING_RESERVED'];
      }).pipe(Effect.provideContext(context)),
    ),
  );
};

const sendsNothing = (decision: string) => [decision, 'NOTHING_RESERVED'];

describe('a replay keeps the route of its operation', () => {
  it.effect.each([
    // pinned COMMUNICATIONS: never a direct send, whatever the deployment is on now
    ['COMMUNICATIONS', 'DIRECT', false, 'NOT_SUBMITTED', sendsNothing('PREVIOUS_ROUTE_DIFFERS')],
    ['COMMUNICATIONS', 'DIRECT', true, 'UNCERTAIN', sendsNothing('NO_NEW_ISSUANCE')],
    ['COMMUNICATIONS', 'DIRECT', true, 'ACCEPTED', sendsNothing('NO_NEW_ISSUANCE')],
    ['COMMUNICATIONS', 'DIRECT', true, 'NOT_SUBMITTED', sendsNothing('NO_NEW_ISSUANCE')],
    ['COMMUNICATIONS', 'COMMUNICATIONS', false, 'NOT_SUBMITTED', ['ISSUE', 'RESERVED']],
    // #1405 E23-11: an issuance Auth never held has no request (the hold commits both), so Auth's own record decides and
    // the outcome, whatever it would say, is not asked
    ['COMMUNICATIONS', 'COMMUNICATIONS', false, 'UNCERTAIN', ['ISSUE', 'RESERVED']],
    // pinned DIRECT: direct while the deployment is, and never a new Communication Request
    ['DIRECT', 'DIRECT', false, 'NOT_SUBMITTED', ['ISSUE', 'NOTHING_RESERVED']],
    ['DIRECT', 'COMMUNICATIONS', false, 'NOT_SUBMITTED', sendsNothing('PREVIOUS_ROUTE_DIFFERS')],
    // from before the pin: an issuance says it was Communications; without one only DIRECT may send it again
    [undefined, 'DIRECT', true, 'UNCERTAIN', sendsNothing('NO_NEW_ISSUANCE')],
    [undefined, 'DIRECT', false, 'NOT_SUBMITTED', ['ISSUE', 'NOTHING_RESERVED']],
    [undefined, 'COMMUNICATIONS', false, 'NOT_SUBMITTED', sendsNothing('PREVIOUS_ROUTE_DIFFERS')],
    ['COMMUNICATIONS', 'UNDETERMINED', true, 'NOT_SUBMITTED', sendsNothing('ROUTE_UNDETERMINED')],
    ['DIRECT', 'UNDETERMINED', false, 'NOT_SUBMITTED', sendsNothing('ROUTE_UNDETERMINED')],
  ] as const)('pinned %s on %s, issuance held %s, outcome %s', ([pin, current, held, outcome, expected]) =>
    Effect.gen(function* decided() {
      expect(yield* replayOf({ current, held, outcome, pin })).toEqual(expected);
    }),
  );
});
