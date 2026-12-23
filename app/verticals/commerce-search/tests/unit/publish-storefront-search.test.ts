import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Effect, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { PublishStorefrontSearchPayloadSchema } from '../../shared/actions/publish-storefront-search.ts';
import {
  handlePublishStorefrontSearch,
  publishStorefrontSearchAction,
} from '../../src/actions/publish-storefront-search.action.ts';

const staff = {
  authBindingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  authContextRef: 'session:publication',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'session',
  correlationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  legalEntityId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  principalId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  tenantId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
} as const;
const revision = 'a'.repeat(64);
const requestId = '88888888-8888-4888-8888-888888888888';
const tuple = Schema.decodeUnknownSync(PublishStorefrontSearchPayloadSchema)({
  languageTag: 'cs-CZ',
  marketId: 'cz',
  storefrontAppId: 'cz-shop',
});
type Context = Parameters<typeof handlePublishStorefrontSearch>[1];
const fixture = (eligible = true, existing = false) => {
  const calls: unknown[] = [];
  const requests = new Set<string>();
  const context: Context = {
    actionInvocationId: requestId,
    addDomainEvent: (event) =>
      Effect.sync(() => {
        calls.push(['event', event.payloadJson]);
        return Object.create(null);
      }),
    addOutboxMessage: (_event, message) =>
      Effect.sync(() => {
        calls.push(['wake', message.payloadJson]);
      }),
    compositionRevision: revision,
    recordAuditEvidence: () => Effect.void,
    recordDataAccess: () => Effect.void,
    scope: trustVerifiedGatewayPrincipalContext({ ...staff }, revision),
    services: {
      eligible: (question) =>
        Effect.sync(() => {
          calls.push(['eligible', question]);
          return eligible;
        }),
      enqueue: (request, id) =>
        Effect.sync(() => {
          calls.push(['enqueue', request, id]);
          if (requests.has(id)) {
            return false;
          }
          requests.add(id);
          return true;
        }),
      enrolled: () =>
        Effect.sync(() => {
          calls.push('enrolled');
          return existing ? [tuple] : [];
        }),
    },
  };
  return { calls, context };
};
it('accepts only a single tuple, never caller-selected work or authority', () => {
  const decode = Schema.decodeUnknownOption(PublishStorefrontSearchPayloadSchema, { onExcessProperty: 'error' });
  for (const input of [
    { ...tuple, kind: 'RECOVER' },
    { ...tuple, kind: 'ENROLL' },
    { ...tuple, legalEntityId: staff.legalEntityId },
    { ...tuple, tenantId: staff.tenantId },
    { ...tuple, languageTag: 'not valid' },
    { ...tuple, storefrontAppId: '' },
    [tuple],
  ]) {
    expect(decode(input)).toEqual(Option.none());
  }
  const { descriptor } = publishStorefrontSearchAction;
  expect(descriptor.idempotency).toBe('required');
  expect(descriptor.legalEntityScope).toBe('required');
  expect(descriptor.accessDeclaration?.key).toBe('commerce.search.storefront-search.publish');
  expect(descriptor.accessTarget?.(tuple, fixture().context.scope)).toEqual({
    moduleKey: 'commerce.search',
    recordKey: tuple.storefrontAppId,
  });
});
it.effect('refuses unsigned, machine, missing seller and foreign storefront contexts before owner reads', () =>
  Effect.gen(function* refuses() {
    const { calls, context } = fixture();
    const { legalEntityId: _seller, ...missing } = staff;
    for (const scope of [
      staff,
      trustVerifiedGatewayPrincipalContext({ ...staff, authMethod: 'api_key' as const }, revision),
      trustVerifiedGatewayPrincipalContext(missing, revision),
      trustVerifiedGatewayPrincipalContext({ ...staff, trustedStorefrontId: 'other-shop' }, revision),
    ]) {
      expect(
        Predicate.isTagged(
          yield* Effect.flip(handlePublishStorefrontSearch(tuple, { ...context, scope })),
          'PublishStorefrontSearchIneligible',
        ),
      ).toBe(true);
    }
    expect(calls).toEqual([]);
  }),
);
it.effect('stops before queue inspection when the owner denies the seller tuple', () =>
  Effect.gen(function* refuses() {
    const { calls, context } = fixture(false);
    expect(
      Predicate.isTagged(
        yield* Effect.flip(handlePublishStorefrontSearch(tuple, context)),
        'PublishStorefrontSearchIneligible',
      ),
    ).toBe(true);
    expect(calls).toEqual([['eligible', tuple]]);
  }),
);
it.effect('admits before queueing and emits only one seller wake on duplicate delivery', () =>
  Effect.gen(function* admits() {
    for (const existing of [false, true]) {
      const { calls, context } = fixture(true, existing);
      const wake = { requestId, sellingLegalEntityId: staff.legalEntityId };
      const beforeWake = [
        ['eligible', tuple],
        'enrolled',
        ['enqueue', { ...tuple, kind: existing ? 'REBUILD' : 'ENROLL' }, requestId],
      ];
      expect(yield* handlePublishStorefrontSearch(tuple, context)).toEqual({ requestId });
      expect(yield* handlePublishStorefrontSearch(tuple, context)).toEqual({ requestId });
      expect(calls).toEqual([...beforeWake, ['event', wake], ['wake', wake], ...beforeWake]);
    }
  }),
);
