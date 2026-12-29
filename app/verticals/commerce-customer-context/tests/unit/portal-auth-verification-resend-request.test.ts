import { Cause, Effect, Layer, Logger, Option, Schedule } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { makeCommercePortalAuthVerificationResend } from '../../api/portal-auth/provider/recovery/index.ts';
import { CommercePortalAuthRecoveryProviderService } from '../../api/portal-auth/provider/recovery/provider-service.ts';
import { CommercePortalAuthRecoveryProviderFailure } from '../../api/portal-auth/provider/recovery/provider-failure.ts';
import { unauditedCommercePortalAuthRecorder } from '../../src/portal-auth/audit/audit.ts';
import { declaredEmailRouteLayer } from '../../src/portal-auth/communications/email-route.ts';
import { CommercePortalAuthVerificationReplay } from '../../src/portal-auth/communications/verification-replay.ts';
import { CommercePortalAuthVerificationSendStore } from '../../src/portal-auth/communications/verification-send-store.ts';

/**
 * #1616: a requested verification e-mail that cannot be sent leaves no address and no link in a log or an error. Every
 * port is a LABELLED DOUBLE; the provider's failure deliberately carries both.
 */

const ADDRESS = 'fictional-owner@example.test';
const LINK = 'https://portal.example.test/verify-email?token=fictional-token';
const STOREFRONT = 'https://second-storefront.example.test';

describe('a requested verification e-mail that cannot be sent', () => {
  it.effect('is logged without the address, the link or the cause, and the request still succeeds', () => {
    const lines: string[] = [];
    const capture = new Set([
      Logger.make(({ cause, message }) => {
        lines.push(`${String(message)} ${Cause.pretty(cause)}`);
      }),
    ]);
    const failure = Object.defineProperty(
      new CommercePortalAuthRecoveryProviderFailure({ operation: 'send-verification-email' }),
      'cause',
      { value: new Error(`Failed for ${ADDRESS}: ${LINK}`) },
    );
    const ports = Layer.mergeAll(
      declaredEmailRouteLayer('DIRECT'),
      Layer.succeed(CommercePortalAuthVerificationReplay, {
        begin: () => Effect.die('a user request is not a replay'),
        release: () => Effect.void,
        requireOriginalRoute: () => Effect.void,
      }),
      Layer.succeed(CommercePortalAuthVerificationSendStore, {
        accountByAddress: () =>
          Effect.succeedSome({
            emailVerified: false,
            enrollmentOwnerInvocationId: Option.none(),
            pinnedRoute: Option.none(),
          }),
      }),
      Layer.succeed(CommercePortalAuthRecoveryProviderService, {
        requestPasswordReset: () => Effect.die('not asked'),
        resetPassword: () => Effect.die('not asked'),
        sendVerificationEmail: () => Effect.fail(failure),
      }),
    );
    return Effect.flatMap(Layer.build(ports), (context) =>
      Effect.gen(function* requested() {
        const resend = yield* makeCommercePortalAuthVerificationResend(unauditedCommercePortalAuthRecorder);
        yield* resend.request({ email: ADDRESS }, new URL(STOREFRONT));
        // the send is detached: wait for its line
        yield* Effect.sync(() => lines.length).pipe(
          Effect.repeat({ schedule: Schedule.spaced('10 millis'), until: (count) => count > 0 }),
          Effect.timeout('5 seconds'),
        );
        const logged = lines.join('\n');
        expect(logged).not.toContain(ADDRESS);
        expect(logged).not.toContain('fictional-token');
      }).pipe(Effect.provideContext(context)),
    ).pipe(Effect.provideService(Logger.CurrentLoggers, capture), TestClock.withLive);
  });
});

describe('a requested verification e-mail for an unverified account', () => {
  it.effect('asks Auth for a link back to the storefront the request came from', () => {
    const sent: unknown[] = [];
    const ports = Layer.mergeAll(
      declaredEmailRouteLayer('DIRECT'),
      Layer.succeed(CommercePortalAuthVerificationReplay, {
        begin: () => Effect.die('a user request is not a replay'),
        release: () => Effect.void,
        requireOriginalRoute: () => Effect.void,
      }),
      Layer.succeed(CommercePortalAuthVerificationSendStore, {
        accountByAddress: () =>
          Effect.succeedSome({
            emailVerified: false,
            enrollmentOwnerInvocationId: Option.none(),
            pinnedRoute: Option.none(),
          }),
      }),
      Layer.succeed(CommercePortalAuthRecoveryProviderService, {
        requestPasswordReset: () => Effect.die('not asked'),
        resetPassword: () => Effect.die('not asked'),
        sendVerificationEmail: (input) =>
          Effect.sync(() => {
            sent.push(input);
            return { status: true };
          }),
      }),
    );
    return Effect.flatMap(Layer.build(ports), (context) =>
      Effect.gen(function* requested() {
        const resend = yield* makeCommercePortalAuthVerificationResend(unauditedCommercePortalAuthRecorder);
        yield* resend.request({ email: ADDRESS.toUpperCase() }, new URL(`${STOREFRONT}/overeni-emailu?x=1`));
        // the send is detached: wait for it
        yield* Effect.sync(() => sent.length).pipe(
          Effect.repeat({ schedule: Schedule.spaced('10 millis'), until: (count) => count > 0 }),
          Effect.timeout('5 seconds'),
        );
        expect(sent).toStrictEqual([{ body: { callbackURL: `${STOREFRONT}/`, email: ADDRESS } }]);
      }).pipe(Effect.provideContext(context)),
    ).pipe(TestClock.withLive);
  });
});
