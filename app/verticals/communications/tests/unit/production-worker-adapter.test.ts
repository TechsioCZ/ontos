import { NodeCrypto } from '@effect/platform-node';
import { Context, Effect, Layer } from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpClient, HttpClientResponse } from 'effect/http';
import type { HttpClientRequest } from 'effect/http';

import { communicationsWorkerOwnerPortsFrom } from '../../src/composition/owner-ports.ts';
import { MessageHandoff } from '../../src/domain/handoff/message-handoff.ts';
import { preparedSubmissionOf } from '../support/prepared-submission.fixture.ts';
import { senderOf, variablesOf } from '../support/resend-adapter-world.ts';

/**
 * [#1619] The production worker composition itself, not a layer a test assembles: it submits through the real Messaging
 * Adapter over the host's HTTP client. The deployed worker is this composition over the process environment
 * (`communicationsWorkerOwnerPortsLive`); here it is given FICTIONAL provider variables, and the provider's HTTP side is
 * a TEST DOUBLE that counts what reaches it.
 */
const submitThroughProduction = Effect.fn('ProductionWorkerAdapterTest.submit')(function* submit(
  variables: Readonly<Record<string, string>>,
) {
  const message = preparedSubmissionOf();
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const provider = HttpClient.make((request) => {
    requests.push(request);
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ id: 'provider-message-1' })));
  });
  const handoff = Context.get(
    yield* Layer.build(
      communicationsWorkerOwnerPortsFrom(variables).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, provider))),
    ),
    MessageHandoff,
  );
  const bound = yield* handoff.bind(message);
  const { attemptId, intentId, tenantId } = message;
  const { outcome } = bound.kind === 'BOUND' ? yield* bound.submit({ attemptId, intentId, tenantId }) : bound.result;
  return { methods: requests.map(({ method }) => method), outcome };
});

it.layer(NodeCrypto.layer)('the production worker is composed with the real Messaging Adapter (#1619)', (suite) => {
  suite.effect('submits one prepared message with exactly one provider request under the deployed sender', () =>
    Effect.gen(function* configured() {
      const submitted = yield* submitThroughProduction(variablesOf(senderOf(preparedSubmissionOf().tenantId)));

      expect(submitted.outcome).toMatchObject({
        kind: 'ACCEPTED',
        providerKey: 'resend:account-x:production',
        providerRef: 'provider-message-1',
      });
      expect(submitted.methods).toEqual(['POST']);
    }),
  );

  suite.effect.each([
    ['no provider variable', {}, { kind: 'NOT_ATTEMPTED', reason: 'NO_ADAPTER_CONFIGURED' }],
    [
      'an empty sender variable',
      { ONTOS_COMMUNICATIONS_PROVIDER_SENDERS: '' },
      { kind: 'UNAVAILABLE', reason: 'configuration' },
    ],
  ] as const)('asks no provider with %s', ([, variables, outcome]) =>
    Effect.gen(function* unconfigured() {
      expect(yield* submitThroughProduction(variables)).toEqual({ methods: [], outcome });
    }),
  );
});
