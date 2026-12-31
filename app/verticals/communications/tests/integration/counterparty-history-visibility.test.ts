import { CommunicationRequestSchema } from '@app/communications-contracts/communication-request';
import type { CommunicationRequest } from '@app/communications-contracts/communication-request';
import type { OperationalScope } from '@app/core-runtime';
import { Layer, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { counterpartySourceScopeVisibilityOver } from '../../src/integrations/counterparty-history-visibility.ts';
import type { CounterpartyHistoryVisibilityTransport } from '../../src/integrations/counterparty-history-visibility.ts';
import { accessReads, nativeRuntimeClient } from '../support/access-reads.ts';
import { communicationRequest, originalRecipient } from '../support/intake-fixtures.ts';
import { decided, intakeWorld } from '../support/intake-world.ts';
import { makeRuntimeDatabase, nativePlatform } from '../support/persistence.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1405 AC-09, #1409 ACC-02, HR-42] The history of a company-scoped invitation message, read by a person, through Core's
 * REAL Read lifecycle over REAL owner SQL on native PostgreSQL, with the PRODUCTION Counterparty visibility port: the
 * question it asks, of whom, and how it reads the answer. Only the owner's side of the wire is a labelled stand-in: it
 * models Customer Context's published rule (an ACTIVE `counterparty.access.read` grant of exactly this person, Tenant,
 * Legal Entity, Counterparty and Storefront) and is NOT that rule; the composed test of the owner's Read proves the rule.
 */

const LIST = 'communications.core.message-history.list';
const LIST_MASK = 'communications.core.message-history-recipient-mask.list';
const READ = 'communications.core.message-history.read';
const READ_MASK = 'communications.core.message-history-recipient-mask.read';
const allowed = { [LIST]: 'allowed', [LIST_MASK]: 'allowed', [READ]: 'allowed', [READ_MASK]: 'allowed' } as const;
const COMPANY = 'a1111111-1111-4111-8111-111111111111';
const OTHER_COMPANY = 'a2222222-2222-4222-8222-222222222222';
const OTHER_TENANT = 'b9999999-9999-4999-8999-999999999999';
const PERSON = '71111111-1111-4111-8111-111111111111';
const STRANGER = '72222222-2222-4222-8222-222222222222';
const counterpartyRef = (resourceId: string) =>
  ({ moduleId: 'party.registry', resourceId, resourceType: 'party.registry.counterparty' }) as const;
const storefrontRef = {
  moduleId: 'commerce.customer-context',
  resourceId: 'storefront-1',
  resourceType: 'commerce.customer-context.counterparty-invitation-storefront',
} as const;
const encodeRequest = Schema.encodeSync(CommunicationRequestSchema);
const decodeRequest = Schema.decodeUnknownSync(CommunicationRequestSchema, { onExcessProperty: 'error' });
const isTagged = Schema.is(Schema.Struct({ _tag: Schema.String }));

/** One ACTIVE grant the owner stand-in holds: who, where, and for exactly which Counterparty and Storefront. */
interface Grant {
  readonly counterpartyId: string;
  readonly legalEntityId: string;
  readonly principalId: string;
  readonly storefrontId?: string;
  readonly tenantId: string;
}

const forbidden = {
  _tag: 'CounterpartyInvitationHistoryVisibilityForbiddenProblem',
  detail: 'The caller may not read this Counterparty.',
  status: 403,
  title: 'Forbidden',
  type: 'about:blank',
} as const;

/**
 * A labelled stand-in of the owner's published Read: it answers `VISIBLE` for a caller holding exactly the asked grant
 * and refuses anyone else with the forbidden problem, as Core's gate does in front of the real Read.
 */
const ownerStandIn = Effect.fnUntraced(function* ownerStandIn(grants: readonly Grant[]) {
  const state = { available: true };
  const asked: {
    readonly caller: OperationalScope;
    readonly counterpartyId: string;
    readonly storefrontId?: string;
  }[] = [];
  const transport: CounterpartyHistoryVisibilityTransport = (request, caller) =>
    Effect.suspend(() => {
      asked.push({ caller, ...request });
      if (!state.available) {
        return Effect.fail({ status: 503 });
      }
      const held = grants.some(
        (grant) =>
          grant.principalId === caller.principalId &&
          grant.tenantId === caller.tenantId &&
          grant.legalEntityId === caller.legalEntityId &&
          grant.counterpartyId === request.counterpartyId &&
          // the owner's rule: a Counterparty-wide grant covers each of its Storefronts, a Storefront grant only that one
          (grant.storefrontId === undefined || grant.storefrontId === request.storefrontId),
      );
      return held ? Effect.succeed({ visibility: 'VISIBLE' as const }) : Effect.fail(forbidden);
    });
  return {
    asked,
    context: yield* Layer.build(counterpartySourceScopeVisibilityOver({ checkTimeout: '5 seconds' }, transport)),
    state,
  };
});

const setup = Effect.fn('CounterpartyHistoryVisibilityTest.setup')(function* setupWorld() {
  const client = yield* nativeRuntimeClient;
  const database = yield* makeRuntimeDatabase();
  const world = yield* intakeWorld(database, { recipients: ['customer-1'] });
  return { client, world };
});
type World = Effect.Success<ReturnType<typeof setup>>['world'];
type Client = Effect.Success<ReturnType<typeof setup>>['client'];

/** The request a company-scoped invitation names: the Party Registry Counterparty and, optionally, the Storefront. */
const invitationScoped = (request: CommunicationRequest, counterpartyId: string, withStorefront: boolean) => {
  const encoded = encodeRequest(request);
  const counterpartyScope = { ...encoded.scope, counterpartyRef: counterpartyRef(counterpartyId) };
  const scope = withStorefront ? { ...counterpartyScope, storefrontRef } : counterpartyScope;
  return decodeRequest({
    ...encoded,
    originalRecipients: encoded.originalRecipients.map((entry) => ({ ...entry, scope })),
    scope,
  });
};

const submitInvitationMessage = Effect.fn('CounterpartyHistoryVisibilityTest.submit')(function* submit(
  world: World,
  input: { readonly counterpartyId: string; readonly occurrenceId: string; readonly withStorefront?: boolean },
) {
  const request = communicationRequest({
    bindings: [originalRecipient('customer-1')],
    counterpartyId: input.counterpartyId,
    legalEntityId: COMPANY,
    occurrenceId: input.occurrenceId,
    tenantId: world.tenantId,
  });
  const run = yield* world.runner.submit(
    world.tenantId,
    invitationScoped(request, input.counterpartyId, input.withStorefront ?? false),
    '00000000-0000-4000-8000-0000000000a9',
    'fixture.source',
    COMPANY,
  );
  const result = decided(run);
  const [intent] = result.decision.kind === 'MESSAGE_INTENTS' ? result.decision.intents : [];
  return yield* Option.match(Option.fromNullishOr(intent?.intentId), {
    onNone: () => Effect.die(`the invitation message ${input.occurrenceId} decided no intent`),
    onSome: (found) => Effect.succeed(found),
  });
});

const readsAs = (client: Client, tenantId: string, principalId: string, legalEntityId = COMPANY) =>
  accessReads(client, { access: allowed, legalEntityId, principalId, tenantId });

const failureOf = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((failure) => (isTagged(failure) ? failure._tag : 'untagged')),
  );

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'A person reads the history of a company-scoped invitation message as Customer Context allows (#1405 AC-09)',
  (suite) => {
    suite.effect(
      'the person tied to the Counterparty sees its messages, the list and the detail, asked AS that person',
      () =>
        Effect.gen(function* tiedPerson() {
          const { client, world } = yield* setup();
          const intentId = yield* submitInvitationMessage(world, {
            counterpartyId: 'counterparty-1',
            occurrenceId: 'inv-1',
          });
          const owner = yield* ownerStandIn([
            { counterpartyId: 'counterparty-1', legalEntityId: COMPANY, principalId: PERSON, tenantId: world.tenantId },
          ]);
          const reads = yield* readsAs(client, world.tenantId, PERSON);
          const page = yield* reads
            .list({ scope: { counterpartyRef: counterpartyRef('counterparty-1') } })
            .pipe(Effect.provideContext(owner.context));
          expect(page.items.map((item) => item.intentId)).toEqual([intentId]);
          const detail = yield* reads.detail({ intentId }).pipe(Effect.provideContext(owner.context));
          expect(detail.message.intentId).toBe(intentId);
          // the owner was asked about this Counterparty only, for the reading person in the Read's own Tenant and company
          expect(owner.asked.map(({ counterpartyId }) => counterpartyId)).toEqual(['counterparty-1', 'counterparty-1']);
          expect(
            owner.asked.every(
              ({ caller }) =>
                caller.principalId === PERSON && caller.tenantId === world.tenantId && caller.legalEntityId === COMPANY,
            ),
          ).toBe(true);
        }),
    );

    suite.effect(
      'a Storefront invitation is seen with a grant of THAT Storefront or of the whole Counterparty, not of another',
      () =>
        Effect.gen(function* storefrontScoped() {
          const { client, world } = yield* setup();
          const { tenantId } = world;
          const intentId = yield* submitInvitationMessage(world, {
            counterpartyId: 'counterparty-1',
            occurrenceId: 'inv-storefront',
            withStorefront: true,
          });
          const wideMessage = yield* submitInvitationMessage(world, {
            counterpartyId: 'counterparty-1',
            occurrenceId: 'inv-wide',
          });
          const reads = yield* readsAs(client, tenantId, PERSON);
          const grantOf = (storefrontId?: string): Grant =>
            storefrontId === undefined
              ? { counterpartyId: 'counterparty-1', legalEntityId: COMPANY, principalId: PERSON, tenantId }
              : {
                  counterpartyId: 'counterparty-1',
                  legalEntityId: COMPANY,
                  principalId: PERSON,
                  storefrontId,
                  tenantId,
                };
          const another = yield* ownerStandIn([grantOf('storefront-2')]);
          expect(yield* failureOf(reads.detail({ intentId }).pipe(Effect.provideContext(another.context)))).toBe(
            'ReadHandlerNotFound',
          );
          // the question names the Storefront of the message, never only the Counterparty
          expect(another.asked[0]).toMatchObject({ counterpartyId: 'counterparty-1', storefrontId: 'storefront-1' });
          const exact = yield* ownerStandIn([grantOf('storefront-1')]);
          expect((yield* reads.detail({ intentId }).pipe(Effect.provideContext(exact.context))).message.intentId).toBe(
            intentId,
          );
          // a Storefront grant is not a grant of the whole Counterparty
          expect(
            yield* failureOf(reads.detail({ intentId: wideMessage }).pipe(Effect.provideContext(exact.context))),
          ).toBe('ReadHandlerNotFound');
          const wide = yield* ownerStandIn([grantOf()]);
          expect((yield* reads.detail({ intentId }).pipe(Effect.provideContext(wide.context))).message.intentId).toBe(
            intentId,
          );
        }),
    );

    suite.effect('a person with no tie to the Counterparty sees nothing of it: not found, never an empty page', () =>
      Effect.gen(function* noTie() {
        const { client, world } = yield* setup();
        const intentId = yield* submitInvitationMessage(world, {
          counterpartyId: 'counterparty-1',
          occurrenceId: 'inv-2',
        });
        // the stranger holds a grant, but of ANOTHER Counterparty of the same company
        const owner = yield* ownerStandIn([
          { counterpartyId: 'counterparty-1', legalEntityId: COMPANY, principalId: PERSON, tenantId: world.tenantId },
          { counterpartyId: 'counterparty-2', legalEntityId: COMPANY, principalId: STRANGER, tenantId: world.tenantId },
        ]);
        const stranger = yield* readsAs(client, world.tenantId, STRANGER);
        const selection = { scope: { counterpartyRef: counterpartyRef('counterparty-1') } };
        expect(yield* failureOf(stranger.list(selection).pipe(Effect.provideContext(owner.context)))).toBe(
          'ReadHandlerNotFound',
        );
        expect(yield* failureOf(stranger.detail({ intentId }).pipe(Effect.provideContext(owner.context)))).toBe(
          'ReadHandlerNotFound',
        );
        // the unscoped list never carries a Counterparty-scoped message past the owner either
        expect((yield* stranger.list().pipe(Effect.provideContext(owner.context))).items).toEqual([]);
      }),
    );

    suite.effect(
      'a person of ANOTHER company sees nothing, even with a grant of the same Counterparty in their own company',
      () =>
        Effect.gen(function* otherCompany() {
          const { client, world } = yield* setup();
          const intentId = yield* submitInvitationMessage(world, {
            counterpartyId: 'counterparty-1',
            occurrenceId: 'inv-3',
          });
          const owner = yield* ownerStandIn([
            {
              counterpartyId: 'counterparty-1',
              legalEntityId: OTHER_COMPANY,
              principalId: PERSON,
              tenantId: world.tenantId,
            },
          ]);
          // reading in the message's company: the owner refuses, because the grant is of another company
          const inCompany = yield* readsAs(client, world.tenantId, PERSON);
          expect(yield* failureOf(inCompany.detail({ intentId }).pipe(Effect.provideContext(owner.context)))).toBe(
            'ReadHandlerNotFound',
          );
          // reading in their own company: the message is not of that company, so it is not there at all
          const inOwnCompany = yield* readsAs(client, world.tenantId, PERSON, OTHER_COMPANY);
          expect(yield* failureOf(inOwnCompany.detail({ intentId }).pipe(Effect.provideContext(owner.context)))).toBe(
            'ReadHandlerNotFound',
          );
          expect(
            (yield* inOwnCompany
              .list({ scope: { counterpartyRef: counterpartyRef('counterparty-1') } })
              .pipe(Effect.provideContext(owner.context))).items,
          ).toEqual([]);
        }),
    );

    suite.effect('a person of ANOTHER tenant sees nothing, whatever grant they hold there', () =>
      Effect.gen(function* otherTenant() {
        const { client, world } = yield* setup();
        const intentId = yield* submitInvitationMessage(world, {
          counterpartyId: 'counterparty-1',
          occurrenceId: 'inv-4',
        });
        const owner = yield* ownerStandIn([
          { counterpartyId: 'counterparty-1', legalEntityId: COMPANY, principalId: PERSON, tenantId: OTHER_TENANT },
        ]);
        const elsewhere = yield* readsAs(client, OTHER_TENANT, PERSON);
        expect(yield* failureOf(elsewhere.detail({ intentId }).pipe(Effect.provideContext(owner.context)))).toBe(
          'ReadHandlerNotFound',
        );
        expect(
          (yield* elsewhere
            .list({ scope: { counterpartyRef: counterpartyRef('counterparty-1') } })
            .pipe(Effect.provideContext(owner.context))).items,
        ).toEqual([]);
        // and the grant of another Tenant opens nothing in this one
        const here = yield* readsAs(client, world.tenantId, PERSON);
        expect(yield* failureOf(here.detail({ intentId }).pipe(Effect.provideContext(owner.context)))).toBe(
          'ReadHandlerNotFound',
        );
      }),
    );

    suite.effect('an owner that cannot answer is an unavailable list, never a guess either way', () =>
      Effect.gen(function* ownerDown() {
        const { client, world } = yield* setup();
        yield* submitInvitationMessage(world, { counterpartyId: 'counterparty-1', occurrenceId: 'inv-5' });
        const owner = yield* ownerStandIn([
          { counterpartyId: 'counterparty-1', legalEntityId: COMPANY, principalId: PERSON, tenantId: world.tenantId },
        ]);
        owner.state.available = false;
        const reads = yield* readsAs(client, world.tenantId, PERSON);
        const selection = { scope: { counterpartyRef: counterpartyRef('counterparty-1') } };
        expect(yield* failureOf(reads.list(selection).pipe(Effect.provideContext(owner.context)))).toBe(
          'ReadHandlerUnavailable',
        );
        owner.state.available = true;
        expect((yield* reads.list(selection).pipe(Effect.provideContext(owner.context))).items).toHaveLength(1);
      }),
    );
  },
);
