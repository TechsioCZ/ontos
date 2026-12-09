import {
  EmailDeliveryAcceptanceIndeterminate,
  EmailDeliveryService,
  EmailDeliveryUnavailable,
} from '@app/email-delivery/server';
import type { EmailDeliveryMessage, EmailDeliveryServiceContract } from '@app/email-delivery/server';
import { Effect, Redacted, Result } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeCommercePortalAuthTransactionalEmail } from '../../api/portal-auth/provider/transactional-email.ts';
import type { CommercePortalAuthEmailDelivery } from '../../api/portal-auth/provider/auth.ts';
import { parseCommercePortalAuthConfig } from '../../api/portal-auth/provider/config.ts';
import { CommercePortalAuthConfig } from '../../api/portal-auth/provider/config-service.ts';

const owner = {
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  email: 'commerce-owner@example.test',
  emailVerified: false,
  id: 'commerce-owner-1',
  image: null,
  name: 'Commerce Owner',
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

const verificationEmailData = {
  token: 'verification-token-opaque',
  url: 'https://portal.example.test/verify-email?token=verification-token-opaque',
  user: owner,
} satisfies Parameters<CommercePortalAuthEmailDelivery['sendVerificationEmail']>[0];

const resetPasswordData = {
  token: 'reset-token-opaque',
  url: 'https://portal.example.test/reset-password?token=reset-token-opaque',
  user: owner,
} satisfies Parameters<CommercePortalAuthEmailDelivery['sendResetPassword']>[0];

const otpData = {
  otp: '731904',
  user: { ...owner, twoFactorEnabled: true },
} satisfies Parameters<CommercePortalAuthEmailDelivery['sendOTP']>[0];

const makeRecordingDelivery = (messages: EmailDeliveryMessage[]): EmailDeliveryServiceContract => ({
  send: (message) =>
    Effect.sync(() => {
      messages.push(message);
      return { accepted: true, id: `fixture-email-${messages.length}` };
    }),
});

const makeCallbacks = (delivery: EmailDeliveryServiceContract) =>
  parseCommercePortalAuthConfig({
    COMMERCE_PORTAL_AUTH_DATABASE_URL: 'postgresql://commerce:secret@example.test/commerce_auth',
    COMMERCE_PORTAL_AUTH_SECRET: 's'.repeat(64),
    COMMERCE_PORTAL_AUTH_URL: 'https://portal.example.test',
  }).pipe(
    Effect.flatMap((configuration) =>
      makeCommercePortalAuthTransactionalEmail().pipe(
        Effect.provideService(EmailDeliveryService, delivery),
        Effect.provideService(CommercePortalAuthConfig, configuration),
      ),
    ),
  );

it.effect('routes Better Auth email and OTP content through the injected delivery service', () =>
  Effect.gen(function* transactionalEmailMapping() {
    const messages: EmailDeliveryMessage[] = [];
    const callbacks = yield* makeCallbacks(makeRecordingDelivery(messages));

    yield* Effect.promise(() => callbacks.sendVerificationEmail(verificationEmailData));
    yield* Effect.promise(() => callbacks.sendResetPassword(resetPasswordData));
    yield* Effect.promise(() => callbacks.sendOTP(otpData));

    expect(messages.map(({ subject, text, to }) => ({ subject, text: Redacted.value(text), to }))).toStrictEqual([
      {
        subject: 'Verify your OntOS Commerce email address',
        text: 'Verify your email address using this link:\n\nhttps://portal.example.test/verify-email?token=verification-token-opaque\n\nIf you did not request this, you can ignore this email.',
        to: owner.email,
      },
      {
        subject: 'Reset your OntOS Commerce password',
        text: 'Reset your password using this link:\n\nhttps://portal.example.test/reset-password?token=reset-token-opaque\n\nIf you did not request this, you can ignore this email.',
        to: owner.email,
      },
      {
        subject: 'Your OntOS Commerce verification code',
        text: 'Your verification code is:\n\n731904\n\nDo not share this code. If you did not request it, you can ignore this email.',
        to: owner.email,
      },
    ]);
    expect(messages.map((message) => Object.keys(message))).toStrictEqual([
      ['subject', 'text', 'to'],
      ['subject', 'text', 'to'],
      ['subject', 'text', 'to'],
    ]);
  }),
);

it.effect('propagates injected delivery failure through the Better Auth Promise callback boundary', () => {
  const deliveryFailure = new EmailDeliveryAcceptanceIndeterminate({ reason: 'transport' });
  const messages: EmailDeliveryMessage[] = [];
  const delivery: EmailDeliveryServiceContract = {
    send: (message) => {
      messages.push(message);
      return Effect.fail(deliveryFailure);
    },
  };

  return Effect.gen(function* transactionalEmailFailure() {
    const callbacks = yield* makeCallbacks(delivery);
    const result = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => callbacks.sendVerificationEmail(verificationEmailData),
    }).pipe(Effect.result);

    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBe(deliveryFailure);
    }
    expect(messages).toHaveLength(1);
  });
});

// [#1616] ONLY the direct sender's callbacks: one callback is one `send`, and an unknown outcome reaches its caller. This says
// nothing about how often a callback is invoked. The enrollment continuation invokes the verification one again after an
// unknown outcome, which is an open gap (`docs/architecture/MESSAGING_ADAPTER.md`).
const unknownOutcomes = [
  new EmailDeliveryUnavailable({ reason: 'provider_unavailable', status: 500 }),
  new EmailDeliveryAcceptanceIndeterminate({ reason: 'response_invalid' }),
  new EmailDeliveryAcceptanceIndeterminate({ reason: 'timeout' }),
  new EmailDeliveryAcceptanceIndeterminate({ reason: 'transport' }),
] as const;

it.effect.each(unknownOutcomes)('one callback is one send and surfaces the unknown outcome $reason', (failure) => {
  const messages: EmailDeliveryMessage[] = [];
  const delivery: EmailDeliveryServiceContract = {
    send: (message) => {
      messages.push(message);
      return Effect.fail(failure);
    },
  };

  return Effect.gen(function* unknownOutcome() {
    const callbacks = yield* makeCallbacks(delivery);
    const sends = [
      () => callbacks.sendVerificationEmail(verificationEmailData),
      () => callbacks.sendResetPassword(resetPasswordData),
      () => callbacks.sendOTP(otpData),
    ];
    const results = yield* Effect.forEach(
      sends,
      (send) => Effect.tryPromise({ catch: (cause) => cause, try: send }).pipe(Effect.result),
      { concurrency: 1 },
    );

    expect(results.map((result) => Result.isFailure(result) && result.failure === failure)).toStrictEqual([
      true,
      true,
      true,
    ]);
    expect(messages).toHaveLength(sends.length);
  });
});
