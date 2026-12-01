import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  providerAnswering,
  resendAdapter,
  senderOf,
  sentText,
  variablesOf,
} from '../../verticals/communications/tests/support/resend-adapter-world.ts';
import { headersOf, makePostgresRealm, signUp } from './support/auth-communications-realms.spec.mts';
import { authWorld, pendingIntentsOf, worldServices } from './support/auth-communications-world.spec.mts';

/**
 * [#1619, #1618] One composed owner path to the provider: the REAL Auth flow, the REAL Communications decision and
 * pre-handoff step over the PRODUCTION owner ports and release adapter (in-process transports to Auth's and Privacy's
 * published Read bodies), and the REAL Messaging Adapter composed from deployment variables. LABELLED DOUBLES: the
 * provider's HTTP side (it counts what reaches it), the copy and the Privacy policies (FICTIONAL). A double is never
 * delivery or provider evidence, and no production path to a send exists yet.
 */
const SentSchema = Schema.fromJsonString(
  Schema.Struct({ from: Schema.String, text: Schema.String, to: Schema.Array(Schema.String) }),
);

describe('A Portal Auth message through the composed Messaging Adapter (#1619)', () => {
  it.live(
    'ends in exactly one provider request with a configured sender, and in none without configuration',
    () =>
      Effect.gen(function* composed() {
        const world = yield* authWorld({ mode: 'B' });
        const realm = yield* makePostgresRealm(world, 'adapter');
        yield* signUp(realm);
        const requestReset = Effect.promise(
          async () =>
            await realm.auth.api.requestPasswordReset({ body: { email: realm.email }, headers: headersOf(realm.ip) }),
        );
        const adapter = resendAdapter(providerAnswering(200, { id: 'provider-message-1' }));
        const unconfigured = adapter.deployed({});
        const configured = adapter.deployed(variablesOf(senderOf(world.tenantId)));

        yield* requestReset;
        yield* realm.relay;
        const [withoutAdapter = ''] = pendingIntentsOf(world);
        yield* world.step({ layer: unconfigured }, withoutAdapter);
        expect(adapter.requests).toHaveLength(0);

        yield* requestReset;
        yield* realm.relay;
        const intentId = pendingIntentsOf(world).at(-1) ?? '';
        expect(intentId).not.toBe(withoutAdapter);
        expect((yield* world.step({ layer: configured }, intentId)).kind).toBe('HANDED_OFF');
        // a redelivery of the same step calls nothing again
        yield* world.step({ layer: configured }, intentId);
        expect(adapter.requests).toHaveLength(1);

        const attempts = yield* world.attemptRows;
        const attemptOf = (intent: string) => attempts.filter((attempt) => attempt.intentId === intent);
        expect(attemptOf(withoutAdapter).map(({ evidence, state }) => [state, evidence])).toEqual([
          ['NOT_ATTEMPTED', expect.objectContaining({ reason: 'NO_ADAPTER_CONFIGURED' })],
        ]);
        const [sent] = attemptOf(intentId);
        expect(attemptOf(intentId).map(({ state }) => state)).toEqual(['ACCEPTED']);

        // the one request carries the original address, the released link and the attempt's own idempotency key
        const [request] = adapter.requests;
        expect([request?.method, request?.headers['idempotency-key']]).toEqual([
          'POST',
          `ontos-attempt-${sent?.attemptId ?? ''}`,
        ]);
        const body = Schema.decodeUnknownSync(SentSchema)(request === undefined ? '' : sentText(request));
        expect([body.to, body.from]).toEqual([[realm.email], 'no-reply@x.example.test']);
        expect(body.text).toContain('reset-password');
        // neither the address nor the link is stored by Communications
        const stored = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(yield* world.everyStoredRow);
        expect(stored).not.toContain(realm.email);
        expect(world.releaseAsked).toHaveLength(2);
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
    300_000,
  );
});
