import { Result } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  communicationsHandoffRelayDecisions,
  coreMediaIngestDecisions,
  coreMediaOwnUploadMetadataDecisions,
  decidePublicationIntegrationRegistration,
  decidePublicationIntegrationRevocation,
  decideStorefrontClientRegistration,
  decideStorefrontClientRevocation,
  invitationRelayDecisions,
  portalAuthRelayDecisions,
  PUBLICATION_INTEGRATION_ADDRESS_WORKLOAD,
  PUBLICATION_INTEGRATION_RETENTION_WORKLOAD,
  PUBLICATION_INTEGRATION_WORKLOAD,
} from '../../src/access/workloads/storefront-client-enrollment.ts';
import type { OperatorEnrollmentFacts } from '../../src/access/workloads/operator-enrollment.ts';
import { CORE_MEDIA_INGEST_WORKLOAD, CORE_MEDIA_OWN_UPLOAD_METADATA_WORKLOAD } from '../../src/media/identity.ts';

/*
 * What an operator may do to one Storefront Client's workload bindings, decided from the Current facts alone: a
 * service Principal of the named Tenant, no other workload, an explicit act to bind a revoked client again, and a
 * run repeated with the same arguments changes nothing.
 */

const CLIENT = 'commerce.storefront-client';
const LOOKUP = 'commerce.storefront-registry.storefront-client';
const IDENTITY = 'core.identity-provider';

const facts = (overrides: Partial<OperatorEnrollmentFacts> = {}): OperatorEnrollmentFacts => ({
  bindings: [],
  hasApiKey: false,
  principal: { kind: 'service', status: 'active' },
  tenantStatus: 'active',
  ...overrides,
});

const held = (workloadKey: string, status: 'active' | 'revoked', bindingId = `${workloadKey}:${status}`) => ({
  bindingId,
  status,
  workloadKey,
});

const client = { identityProvider: false, rebindRevoked: false };
const customerClient = { identityProvider: true, rebindRevoked: false };

const codesOf = (decision: Result.Result<unknown, readonly { readonly code: string }[]>) =>
  Result.isFailure(decision) ? decision.failure.map(({ code }) => code) : [];

describe('Storefront Client workload registration', () => {
  it('binds the storefront and its binding lookup workload unless customer sessions are asked for', () => {
    expect(decideStorefrontClientRegistration(client, facts())).toEqual(Result.succeed([CLIENT, LOOKUP]));
    expect(decideStorefrontClientRegistration(customerClient, facts())).toEqual(
      Result.succeed([CLIENT, LOOKUP, IDENTITY]),
    );
  });

  it('writes nothing when every requested workload is already bound', () => {
    const bound = facts({ bindings: [held(CLIENT, 'active'), held(LOOKUP, 'active'), held(IDENTITY, 'active')] });
    expect(decideStorefrontClientRegistration(customerClient, bound)).toEqual(Result.succeed([]));
    // A binding the run does not ask for stays; registration never revokes.
    expect(decideStorefrontClientRegistration(client, bound)).toEqual(Result.succeed([]));
  });

  it('adds only the workload that is missing', () => {
    expect(decideStorefrontClientRegistration(customerClient, facts({ bindings: [held(CLIENT, 'active')] }))).toEqual(
      Result.succeed([LOOKUP, IDENTITY]),
    );
  });

  it('gives a client registered before the lookup workload existed that workload, whatever keys it holds', () => {
    expect(
      decideStorefrontClientRegistration(client, facts({ bindings: [held(CLIENT, 'active')], hasApiKey: true })),
    ).toEqual(Result.succeed([LOOKUP]));
  });

  it('refuses a Principal the Tenant does not have', () => {
    expect(codesOf(decideStorefrontClientRegistration(client, facts({ principal: null })))).toEqual([
      'principal_unknown',
    ]);
  });

  it.each(['human', 'integration', 'agent', 'system'] as const)('refuses a %s Principal', (kind) => {
    expect(
      codesOf(decideStorefrontClientRegistration(client, facts({ principal: { kind, status: 'active' } }))),
    ).toEqual(['principal_not_service']);
  });

  it('refuses an inactive Principal and an inactive Tenant, naming both', () => {
    expect(
      codesOf(
        decideStorefrontClientRegistration(
          client,
          facts({ principal: { kind: 'service', status: 'disabled' }, tenantStatus: 'disabled' }),
        ),
      ),
    ).toEqual(['tenant_not_active', 'principal_not_active']);
    expect(codesOf(decideStorefrontClientRegistration(client, facts({ tenantStatus: null })))).toEqual([
      'tenant_not_active',
    ]);
  });

  it('refuses a Principal that runs another workload, but not one whose other workload was revoked', () => {
    const other = decideStorefrontClientRegistration(
      client,
      facts({ bindings: [held('party.registry-import', 'active')] }),
    );
    expect(codesOf(other)).toEqual(['conflicting_workload']);
    expect(Result.isFailure(other) && other.failure[0]?.detail).toContain('party.registry-import');
    expect(
      decideStorefrontClientRegistration(client, facts({ bindings: [held('party.registry-import', 'revoked')] })),
    ).toEqual(Result.succeed([CLIENT, LOOKUP]));
  });

  it('refuses to make a client of a Principal that already has an API key, but keeps a client that has one', () => {
    expect(codesOf(decideStorefrontClientRegistration(client, facts({ hasApiKey: true })))).toEqual([
      'principal_has_api_key',
    ]);
    expect(
      decideStorefrontClientRegistration(
        customerClient,
        facts({ bindings: [held(CLIENT, 'active'), held(LOOKUP, 'active')], hasApiKey: true }),
      ),
    ).toEqual(Result.succeed([IDENTITY]));
  });

  it('binds a revoked client again only once its keys are revoked, so no old secret works again', () => {
    const confirmed = { ...client, rebindRevoked: true };
    expect(
      codesOf(
        decideStorefrontClientRegistration(confirmed, facts({ bindings: [held(CLIENT, 'revoked')], hasApiKey: true })),
      ),
    ).toEqual(['principal_has_api_key']);
    // A client that stays bound keeps its key while only the identity provider workload comes back.
    expect(
      decideStorefrontClientRegistration(
        { ...customerClient, rebindRevoked: true },
        facts({
          bindings: [held(CLIENT, 'active'), held(LOOKUP, 'active'), held(IDENTITY, 'revoked')],
          hasApiKey: true,
        }),
      ),
    ).toEqual(Result.succeed([IDENTITY]));
  });

  it('refuses to make a client of a Principal that is an identity provider of something else', () => {
    const provider = decideStorefrontClientRegistration(
      customerClient,
      facts({ bindings: [held(IDENTITY, 'active')] }),
    );
    expect(codesOf(provider)).toEqual(['conflicting_workload']);
    expect(Result.isFailure(provider) && provider.failure[0]?.detail).toContain(IDENTITY);
  });

  it('binds a revoked workload again only when the operator says so', () => {
    const revoked = facts({ bindings: [held(CLIENT, 'revoked')] });
    expect(codesOf(decideStorefrontClientRegistration(client, revoked))).toEqual(['revoked_binding_not_confirmed']);
    expect(decideStorefrontClientRegistration({ ...client, rebindRevoked: true }, revoked)).toEqual(
      Result.succeed([CLIENT, LOOKUP]),
    );
  });

  it('keeps a run after a confirmed rebind unchanged without the confirmation', () => {
    expect(
      decideStorefrontClientRegistration(
        client,
        facts({ bindings: [held(CLIENT, 'revoked'), held(CLIENT, 'active', 'second'), held(LOOKUP, 'active')] }),
      ),
    ).toEqual(Result.succeed([]));
  });

  it('asks the same confirmation for a revoked identity provider workload', () => {
    const revoked = facts({
      bindings: [held(CLIENT, 'active'), held(LOOKUP, 'active'), held(IDENTITY, 'revoked')],
    });
    expect(codesOf(decideStorefrontClientRegistration(customerClient, revoked))).toEqual([
      'revoked_binding_not_confirmed',
    ]);
    expect(decideStorefrontClientRegistration(client, revoked)).toEqual(Result.succeed([]));
  });
});

describe('Storefront Client workload revocation', () => {
  it('ends every storefront workload and leaves any other binding', () => {
    expect(
      decideStorefrontClientRevocation(
        facts({
          bindings: [
            held(CLIENT, 'active', 'client'),
            held(LOOKUP, 'active', 'lookup'),
            held(IDENTITY, 'active', 'identity'),
            held('party.registry-import', 'active', 'other'),
          ],
        }),
      ),
    ).toEqual(
      Result.succeed([
        { bindingId: 'client', workloadKey: CLIENT },
        { bindingId: 'lookup', workloadKey: LOOKUP },
        { bindingId: 'identity', workloadKey: IDENTITY },
      ]),
    );
  });

  it('writes nothing for a client that is already revoked', () => {
    expect(decideStorefrontClientRevocation(facts({ bindings: [held(CLIENT, 'revoked')] }))).toEqual(
      Result.succeed([]),
    );
  });

  it('revokes a disabled client of a disabled Tenant', () => {
    expect(
      decideStorefrontClientRevocation(
        facts({
          bindings: [held(CLIENT, 'active', 'client')],
          principal: { kind: 'service', status: 'disabled' },
          tenantStatus: 'disabled',
        }),
      ),
    ).toEqual(Result.succeed([{ bindingId: 'client', workloadKey: CLIENT }]));
  });

  it('refuses a Principal that never was a Storefront Client, so no other identity provider is ended', () => {
    expect(codesOf(decideStorefrontClientRevocation(facts({ bindings: [held(IDENTITY, 'active')] })))).toEqual([
      'not_a_storefront_client',
    ]);
  });

  it('refuses an unknown Principal and one of another kind', () => {
    expect(codesOf(decideStorefrontClientRevocation(facts({ principal: null })))).toEqual(['principal_unknown']);
    expect(
      codesOf(
        decideStorefrontClientRevocation(
          facts({ bindings: [held(CLIENT, 'active')], principal: { kind: 'system', status: 'active' } }),
        ),
      ),
    ).toEqual(['principal_not_service']);
  });
});

/** The integration reads the owners and asks Privacy about the records, each under the key its receiver admits. */
const integrationWorkloads = [
  PUBLICATION_INTEGRATION_WORKLOAD,
  PUBLICATION_INTEGRATION_RETENTION_WORKLOAD,
  PUBLICATION_INTEGRATION_ADDRESS_WORKLOAD,
];

const integration = (overrides: Partial<OperatorEnrollmentFacts> = {}) =>
  facts({ principal: { kind: 'integration', status: 'active' }, ...overrides });

describe('publication integration workload', () => {
  const request = { rebindRevoked: false };

  it('binds both its workloads to an integration Principal that already has its API key', () => {
    expect(decidePublicationIntegrationRegistration(request, integration({ hasApiKey: true }))).toEqual(
      Result.succeed(integrationWorkloads),
    );
  });

  it('adds the missing workload to an integration registered before it was needed', () => {
    const earlier = integration({ bindings: [held(PUBLICATION_INTEGRATION_WORKLOAD, 'active')] });
    expect(decidePublicationIntegrationRegistration(request, earlier)).toEqual(
      Result.succeed([PUBLICATION_INTEGRATION_RETENTION_WORKLOAD, PUBLICATION_INTEGRATION_ADDRESS_WORKLOAD]),
    );
  });

  it('refuses every other kind of Principal and one that already runs another workload', () => {
    expect(codesOf(decidePublicationIntegrationRegistration(request, facts()))).toEqual(['principal_not_integration']);
    expect(
      codesOf(
        decidePublicationIntegrationRegistration(
          request,
          integration({ bindings: [held('payment.source-ingress', 'active')] }),
        ),
      ),
    ).toEqual(['conflicting_workload']);
  });

  it('ends an active binding of a disabled integration and binds it again only when told to', () => {
    const active = held(PUBLICATION_INTEGRATION_WORKLOAD, 'active');
    expect(
      decidePublicationIntegrationRevocation(
        integration({
          bindings: [active],
          principal: { kind: 'integration', status: 'disabled' },
          tenantStatus: 'disabled',
        }),
      ),
    ).toEqual(Result.succeed([active]));
    const revoked = integration({ bindings: [held(PUBLICATION_INTEGRATION_WORKLOAD, 'revoked')] });
    expect(codesOf(decidePublicationIntegrationRegistration(request, revoked))).toEqual([
      'revoked_binding_not_confirmed',
    ]);
    expect(decidePublicationIntegrationRegistration({ rebindRevoked: true }, revoked)).toEqual(
      Result.succeed(integrationWorkloads),
    );
    expect(codesOf(decidePublicationIntegrationRevocation(integration()))).toEqual(['not_a_publication_integration']);
  });
});

const coreMedia = [
  {
    decisions: coreMediaIngestDecisions,
    other: CORE_MEDIA_OWN_UPLOAD_METADATA_WORKLOAD,
    workload: CORE_MEDIA_INGEST_WORKLOAD,
  },
  {
    decisions: coreMediaOwnUploadMetadataDecisions,
    other: CORE_MEDIA_INGEST_WORKLOAD,
    workload: CORE_MEDIA_OWN_UPLOAD_METADATA_WORKLOAD,
  },
];

describe.each(coreMedia)('$workload enrollment', ({ decisions, other, workload }) => {
  const { register: decideRegistration, revoke: decideRevocation } = decisions;
  const request = { rebindRevoked: false };

  it.each(['integration', 'service'] as const)('binds only its own key to a %s Principal with an API key', (kind) => {
    const machine = facts({ hasApiKey: true, principal: { kind, status: 'active' } });
    expect(decideRegistration(request, machine)).toEqual(Result.succeed([workload]));
    expect(decideRegistration(request, { ...machine, bindings: [held(other, 'active')] })).toEqual(
      Result.succeed([workload]),
    );
    expect(decideRegistration(request, { ...machine, bindings: [held(workload, 'active')] })).toEqual(
      Result.succeed([]),
    );
  });

  it.each(['human', 'agent', 'system'] as const)('neither binds nor ends it for a %s Principal', (kind) => {
    const person = facts({ bindings: [held(workload, 'active')], principal: { kind, status: 'active' } });
    expect(codesOf(decideRegistration(request, person))).toEqual(['principal_not_integration_or_service']);
    expect(codesOf(decideRevocation(person))).toEqual(['principal_not_integration_or_service']);
  });

  it('refuses an unknown or inactive Principal and an inactive Tenant', () => {
    expect(codesOf(decideRegistration(request, facts({ principal: null })))).toEqual(['principal_unknown']);
    expect(codesOf(decideRevocation(facts({ principal: null })))).toEqual(['principal_unknown']);
    for (const status of ['disabled', 'archived'] as const) {
      expect(codesOf(decideRegistration(request, facts({ principal: { kind: 'service', status } })))).toEqual([
        'principal_not_active',
      ]);
    }
    expect(codesOf(decideRegistration(request, facts({ tenantStatus: 'disabled' })))).toEqual(['tenant_not_active']);
  });

  it('refuses a Principal that runs any other workload, even beside the other Core Media key', () => {
    expect(
      codesOf(
        decideRegistration(
          request,
          facts({ bindings: [held(other, 'active'), held('payment.source-ingress', 'active')] }),
        ),
      ),
    ).toEqual(['conflicting_workload']);
  });

  it('refuses a Storefront Client, also after its client workload was revoked', () => {
    expect(codesOf(decideRegistration(request, facts({ bindings: [held(CLIENT, 'active')] })))).toEqual([
      'principal_is_storefront_client',
      'conflicting_workload',
    ]);
    expect(codesOf(decideRegistration(request, facts({ bindings: [held(CLIENT, 'revoked')] })))).toEqual([
      'principal_is_storefront_client',
    ]);
  });

  it('ends only its own key, asking neither an active Principal nor an active Tenant', () => {
    const own = held(workload, 'active');
    expect(
      decideRevocation(
        facts({
          bindings: [held(other, 'active'), own],
          principal: { kind: 'integration', status: 'disabled' },
          tenantStatus: 'disabled',
        }),
      ),
    ).toEqual(Result.succeed([own]));
    expect(decideRevocation(facts({ bindings: [held(workload, 'revoked'), held(other, 'active')] }))).toEqual(
      Result.succeed([]),
    );
    expect(codesOf(decideRevocation(facts({ bindings: [held(other, 'active')] })))).toEqual([
      'not_a_core_media_integration',
    ]);
  });

  it('binds a revoked key again only when told to, whatever the other key holds', () => {
    const revoked = facts({ bindings: [held(workload, 'revoked'), held(other, 'active')] });
    expect(codesOf(decideRegistration(request, revoked))).toEqual(['revoked_binding_not_confirmed']);
    expect(decideRegistration({ rebindRevoked: true }, revoked)).toEqual(Result.succeed([workload]));
    expect(decideRegistration(request, facts({ bindings: [held(other, 'revoked')] }))).toEqual(
      Result.succeed([workload]),
    );
  });
});

const holding = (keys: readonly string[], status: 'active' | 'revoked' = 'active') =>
  keys.map((workloadKey) => held(workloadKey, status));
const HANDOFF = communicationsHandoffRelayDecisions;
const PORTAL_AUTH = portalAuthRelayDecisions;
const INVITATION = invitationRelayDecisions;
const relays = [
  { another: PORTAL_AUTH, primary: 'communications.core.handoff-relay', relay: HANDOFF },
  { another: INVITATION, primary: 'commerce.customer-context.portal-auth-communication-relay', relay: PORTAL_AUTH },
  {
    another: PORTAL_AUTH,
    primary: 'commerce.customer-context.counterparty-invitation-communication-relay',
    relay: INVITATION,
  },
];

describe.each(relays)('$primary enrollment', ({ another, primary, relay }) => {
  const request = { rebindRevoked: false };

  it('binds exactly its own set to an integration Principal that has its API key, and only what is missing', () => {
    expect(relay.workloadKeys[0]).toBe(primary);
    expect(relay.register(request, integration({ hasApiKey: true }))).toEqual(Result.succeed(relay.workloadKeys));
    expect(relay.register(request, integration({ bindings: holding(relay.workloadKeys.slice(0, 2)) }))).toEqual(
      Result.succeed(relay.workloadKeys.slice(2)),
    );
    expect(relay.register(request, integration({ bindings: holding(relay.workloadKeys) }))).toEqual(Result.succeed([]));
  });

  it.each(['human', 'service', 'agent', 'system'] as const)('neither binds nor ends it for a %s Principal', (kind) => {
    const other = facts({ bindings: holding(relay.workloadKeys), principal: { kind, status: 'active' } });
    expect(codesOf(relay.register(request, other))).toEqual(['principal_not_integration']);
    expect(codesOf(relay.revoke(other))).toEqual(['principal_not_integration']);
  });

  it('refuses an integration that holds the provider receipt or any other workload', () => {
    for (const key of ['communications.core.messaging-adapter', 'payment.source-ingress']) {
      expect(codesOf(relay.register(request, integration({ bindings: holding([key]) })))).toEqual([
        'conflicting_workload',
      ]);
    }
  });

  it('never makes one Principal two relays, not even after the first one was revoked', () => {
    expect(codesOf(relay.register(request, integration({ bindings: holding(another.workloadKeys) })))).toContain(
      'principal_is_another_relay',
    );
    expect(
      codesOf(
        relay.register({ rebindRevoked: true }, integration({ bindings: holding(another.workloadKeys, 'revoked') })),
      ),
    ).toEqual(['principal_is_another_relay']);
  });

  it('ends nothing under the wrong profile, although the two sets share keys', () => {
    expect(another.workloadKeys.some((key) => relay.workloadKeys.includes(key))).toBe(true);
    expect(codesOf(relay.revoke(integration({ bindings: holding(another.workloadKeys) })))).toEqual([
      'not_a_communications_relay',
    ]);
  });

  it('refuses stale, ambiguous and companion-only revocations across every pair of relays', () => {
    for (const other of relays.filter((entry) => entry.primary !== primary)) {
      for (const status of ['active', 'revoked'] as const) {
        const bindings = [...holding(other.relay.workloadKeys), held(primary, status)];
        expect(codesOf(relay.revoke(integration({ bindings })))).toContain('principal_is_another_relay');
      }
    }
    const companions = holding(relay.workloadKeys.slice(1));
    for (const bindings of [companions, [...companions, held(primary, 'revoked')]]) {
      expect(codesOf(relay.revoke(integration({ bindings })))).toEqual(['not_a_communications_relay']);
    }
  });

  it('ends the active part of its own set even for a disabled Principal', () => {
    const remaining = holding(relay.workloadKeys.slice(0, 2));
    expect(
      relay.revoke(
        integration({
          bindings: [...remaining, held('payment.source-ingress', 'active')],
          principal: { kind: 'integration', status: 'disabled' },
          tenantStatus: 'disabled',
        }),
      ),
    ).toEqual(Result.succeed(remaining));
    expect(relay.revoke(integration({ bindings: holding(relay.workloadKeys, 'revoked') }))).toEqual(Result.succeed([]));
  });

  it('requires confirmation even for a single revoked companion', () => {
    const bindings = holding(relay.workloadKeys.slice(0, 1));
    const missing = relay.workloadKeys.slice(1);
    const partial = integration({ bindings: [...bindings, ...holding(missing.slice(0, 1), 'revoked')] });
    expect(codesOf(relay.register(request, partial))).toEqual(['revoked_binding_not_confirmed']);
    expect(relay.register({ rebindRevoked: true }, partial)).toEqual(Result.succeed(missing));
  });

  it('binds a revoked relay again only when told to', () => {
    const revoked = integration({ bindings: holding(relay.workloadKeys, 'revoked') });
    expect(codesOf(relay.register(request, revoked))).toEqual(['revoked_binding_not_confirmed']);
    expect(relay.register({ rebindRevoked: true }, revoked)).toEqual(Result.succeed(relay.workloadKeys));
  });
});
