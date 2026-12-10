import type { OperationalScope } from '@app/core-runtime';
import type { ContactPointCounterpartyLinkRequest } from '@app/party-registry/apis/contact-point-counterparty-link';
import type { ContactPointOriginalEmailRequest } from '@app/party-registry/apis/contact-point-original-email';
import { NodeCrypto } from '@effect/platform-node';
import { Cause, ConfigProvider, Effect, Exit, Layer, Option, Redacted } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import { CounterpartyInvitationMessageFacts } from '../../shared/domain/invitation-release-owner-ports.ts';
import {
  INVITATION_CLAIM_LINK_TEMPLATES_VARIABLE,
  INVITATION_COMPANY_NAMES_VARIABLE,
  InvitationContactTieTransportOverride,
  InvitationOriginalAddressTransportOverride,
  counterpartyInvitationMessageFactsLive,
} from '../../src/integrations/invitation-message-facts.ts';
import type {
  InvitationContactTieTransport,
  InvitationOriginalAddressTransport,
} from '../../src/integrations/invitation-message-facts.ts';

/**
 * #1405: the three suppliers of the invitation message. Party Registry is a LABELLED transport double here; its real
 * protected Read is proven in `scripts/integration/communications-owner-admission.test.mts`. Every value is FICTIONAL.
 */

const TENANT = '7f000000-0000-4000-8000-0000000000a1';
const OTHER_TENANT = '7f000000-0000-4000-8000-0000000000a2';
const COMPANY = '7f000000-0000-4000-8000-0000000000a3';
const OTHER_COMPANY = '7f000000-0000-4000-8000-0000000000a4';
const CONTACT = '7f000000-0000-4000-8000-0000000000a5';
const PROOF = 'FICTIONAL+proof/value=$&#';
const ADDRESS = 'invitee@example.test';
const TEMPLATE = 'https://shop.example/invitation/{invitationId}#reference={proofReference}&proof={proof}';

const scope = {
  counterpartyResourceId: '30000000-0000-4000-8000-0000000000b1',
  legalEntityId: COMPANY,
  tenantId: TENANT,
};
const claim: typeof scope & {
  readonly invitationId: string;
  readonly proof: Redacted.Redacted;
  readonly proofReference: string;
  readonly storefrontResourceId: string | null;
} = {
  ...scope,
  invitationId: 'invitation one',
  proof: Redacted.make(PROOF),
  proofReference: 'proof-one',
  storefrontResourceId: null,
};
const operation: OperationalScope = {
  authMethod: 'system',
  correlationId: 'FICTIONAL-invitation-read',
  legalEntityId: COMPANY,
  principalId: '7f000000-0000-4000-8000-0000000000a6',
  tenantId: TENANT,
};

const factsUnder = (environment: Record<string, string>) =>
  CounterpartyInvitationMessageFacts.pipe(
    Effect.provide(counterpartyInvitationMessageFactsLive.pipe(Layer.provide(NodeCrypto.layer))),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(environment)),
  );

const ourScope = { ...scope, storefrontResourceId: null };
/** A deployment reference nothing resolved, as Zerops leaves it. */
const unresolved = (name: string) => `\${${name}}`;
const nameOf = (variable: string | undefined) => {
  const environment: Record<string, string> =
    variable === undefined ? {} : { [INVITATION_COMPANY_NAMES_VARIABLE]: variable };
  return factsUnder(environment).pipe(
    Effect.flatMap((facts) => facts.approvedCompanyName(ourScope)),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(environment)),
  );
};

const names = (...entries: readonly Record<string, string>[]) => JSON.stringify(entries);
const ours = { displayName: 'FICTIONAL Shop', legalEntityId: COMPANY, tenantId: TENANT };

const linkOf = (
  variable: string | undefined,
  asked: typeof claim | (typeof claim & { storefrontResourceId: string }),
) => {
  const environment: Record<string, string> =
    variable === undefined ? {} : { [INVITATION_CLAIM_LINK_TEMPLATES_VARIABLE]: variable };
  return factsUnder(environment).pipe(
    Effect.flatMap((facts) => facts.claimLink(asked)),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(environment)),
    Effect.exit,
  );
};
const templates = (...entries: readonly Record<string, string>[]) => JSON.stringify(entries);
const template = (value: string, extra: Record<string, string> = {}) => ({
  legalEntityId: COMPANY,
  template: value,
  tenantId: TENANT,
  ...extra,
});

/** A refused fact: it fails, and nothing of what it was asked with is in the failure. */
const refused = <A, E>(exit: Exit.Exit<A, E>) => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    const told = `${Cause.pretty(exit.cause)} ${JSON.stringify(Cause.squash(exit.cause))}`;
    for (const secret of [PROOF, encodeURIComponent(PROOF), ADDRESS, 'shop.example']) {
      expect(told).not.toContain(secret);
    }
  }
};

describe('The inviting company’s configured display name', () => {
  it.effect('is the one configured for exactly this Tenant and company', () =>
    Effect.gen(function* configured() {
      const variable = names(ours, { ...ours, displayName: 'FICTIONAL other', legalEntityId: OTHER_COMPANY });
      expect(yield* nameOf(variable)).toStrictEqual(Option.some('FICTIONAL Shop'));
    }),
  );

  it.effect('has no default: unset, unresolved, unreadable, foreign or ambiguous supplies none', () =>
    Effect.gen(function* missing() {
      for (const variable of [
        undefined,
        '',
        unresolved('migrator_ONTOS_COMMERCE_INVITATION_COMPANY_NAMES'),
        'FICTIONAL Shop',
        names({ ...ours, legalEntityId: OTHER_COMPANY }),
        names({ ...ours, tenantId: OTHER_TENANT }),
        names(ours, { ...ours, displayName: 'FICTIONAL second' }),
        names({ ...ours, displayName: unresolved('UNRESOLVED') }),
        names({ ...ours, legalName: 'FICTIONAL s.r.o.' }),
      ]) {
        expect([variable, yield* nameOf(variable)]).toStrictEqual([variable, Option.none()]);
      }
    }),
  );
});

describe('The claim link from the configured https template', () => {
  it.effect('puts the encoded proof into the fragment and the references where the template names them', () =>
    Effect.gen(function* composed() {
      const exit = yield* linkOf(templates(template(TEMPLATE)), claim);
      expect(Exit.isSuccess(exit) && Redacted.value(exit.value)).toBe(
        `https://shop.example/invitation/invitation%20one#reference=proof-one&proof=${encodeURIComponent(PROOF)}`,
      );
    }),
  );

  it.effect('uses only the template of the exact company and Storefront', () =>
    Effect.gen(function* exact() {
      const storefront = { ...claim, storefrontResourceId: 'shop-one' };
      const wide = templates(template(TEMPLATE));
      const shop = templates(template(TEMPLATE, { storefrontId: 'shop-one' }));
      expect(Exit.isSuccess(yield* linkOf(shop, storefront))).toBe(true);
      refused(yield* linkOf(wide, storefront));
      refused(yield* linkOf(shop, claim));
      refused(yield* linkOf(templates(template(TEMPLATE, { legalEntityId: OTHER_COMPANY })), claim));
      refused(yield* linkOf(templates(template(TEMPLATE, { tenantId: OTHER_TENANT })), claim));
      refused(yield* linkOf(templates(template(TEMPLATE), template(TEMPLATE)), claim));
    }),
  );

  it.effect('refuses an unset or unresolved variable and every template that could expose the proof', () =>
    Effect.gen(function* unusable() {
      refused(yield* linkOf(undefined, claim));
      refused(yield* linkOf(unresolved('migrator_ONTOS_COMMERCE_INVITATION_CLAIM_LINK_TEMPLATES'), claim));
      for (const value of [
        unresolved('UNRESOLVED'),
        'http://shop.example/invitation#{proof}',
        // the acceptance needs the invitation and the proof reference as well
        'https://shop.example/invitation#{proof}',
        'https://shop.example/invitation/{invitationId}#proof={proof}',
        'https://shop.example/invitation#reference={proofReference}&proof={proof}',
        'https://shop.example/invitation/{invitationId}/{invitationId}#reference={proofReference}&proof={proof}',
        'https://shop.example/invitation/{proof}',
        'https://shop.example/invitation?proof={proof}',
        'https://shop.example/invitation#fixed',
        'https://shop.example/invitation#{proof}{proof}',
        'https://shop.example/invitation/{proof}#{proof}',
        'https://user:secret@shop.example/invitation#{proof}',
        'https://{invitationId}.example/invitation#{proof}',
        'https://shop.example/invitation#{proof}&{unknown}',
        'https://shop.example/invitation #{proof}',
        'shop.example/invitation#{proof}',
      ]) {
        refused(yield* linkOf(templates(template(value)), claim));
      }
    }),
  );
});

const addressOf = (
  binding: {
    readonly deliveryMethod: 'VERIFIED_CONTACT_POINT' | 'APPROVED_RECIPIENT_DISCOVERY';
    readonly deliveryReference: string;
  },
  answer: InvitationOriginalAddressTransport,
) =>
  factsUnder({}).pipe(
    Effect.flatMap((facts) => facts.originalAddress({ ...scope, ...binding, operation, storefrontResourceId: null })),
    Effect.provideService(InvitationOriginalAddressTransportOverride, Option.some(answer)),
    Effect.exit,
  );

const partyDouble = (current: boolean) => {
  const asked: ContactPointOriginalEmailRequest[] = [];
  const answer: InvitationOriginalAddressTransport = (request) => {
    asked.push(request);
    return Effect.succeed(
      current
        ? {
            contactPointRef: request.contactPointRef,
            email: Redacted.make(ADDRESS),
            kind: 'CURRENT',
            revision: request.revision,
          }
        : { kind: 'NOT_CURRENT' },
    );
  };
  return { answer, asked };
};
const bound = { deliveryMethod: 'VERIFIED_CONTACT_POINT' as const, deliveryReference: `${CONTACT}:3` };

describe('Whether a claim link can be composed', () => {
  it.effect('is answered from the exact company and Storefront template alone, without any proof', () =>
    Effect.gen(function* configured() {
      const environment = { [INVITATION_CLAIM_LINK_TEMPLATES_VARIABLE]: templates(template(TEMPLATE)) };
      const askedFor = (storefrontResourceId: string | null) =>
        factsUnder(environment).pipe(
          Effect.flatMap((facts) => facts.claimLinkConfigured({ ...scope, storefrontResourceId })),
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(environment)),
        );
      expect(yield* askedFor(null)).toBe(true);
      expect(yield* askedFor('shop-one')).toBe(false);
    }),
  );
});

describe('The original address of the invitation’s delivery binding', () => {
  it.effect('asks Party Registry for exactly the bound Contact Point revision', () =>
    Effect.gen(function* original() {
      const party = partyDouble(true);
      const exit = yield* addressOf(bound, party.answer);
      expect(Exit.isSuccess(exit) && exit.value.pipe(Option.map(Redacted.value))).toStrictEqual(Option.some(ADDRESS));
      expect(party.asked).toStrictEqual([
        {
          contactPointRef: {
            moduleId: 'party.registry',
            resourceId: CONTACT,
            resourceType: 'party.registry.party-contact-point',
            tenantId: TENANT,
          },
          revision: 3,
        },
      ]);
    }),
  );

  it.effect('has no address for a revoked or replaced revision, or for a binding that names none', () =>
    Effect.gen(function* stopped() {
      expect(yield* addressOf(bound, partyDouble(false).answer)).toStrictEqual(Exit.succeed(Option.none()));
      const party = partyDouble(true);
      for (const binding of [
        { ...bound, deliveryMethod: 'APPROVED_RECIPIENT_DISCOVERY' as const },
        { ...bound, deliveryReference: CONTACT },
        { ...bound, deliveryReference: `${CONTACT}:0` },
        { ...bound, deliveryReference: `${CONTACT}:latest` },
        { ...bound, deliveryReference: 'not-a-contact-point:1' },
        { ...bound, deliveryReference: ADDRESS },
      ]) {
        expect(yield* addressOf(binding, party.answer)).toStrictEqual(Exit.succeed(Option.none()));
      }
      expect(party.asked).toStrictEqual([]);
    }),
  );

  it.effect('fails, proving nothing, when Party cannot answer or answers about another revision', () =>
    Effect.gen(function* unproven() {
      const party = partyDouble(true);
      refused(
        yield* addressOf(bound, (request, asking) =>
          party.answer({ ...request, revision: request.revision + 1 }, asking),
        ),
      );
    }),
  );

  it.effect('asks no owner outside one of the two invitation Reads', () =>
    Effect.gen(function* outsideARead() {
      // the production transport, under a scope that is no registered invitation call: it fails before any request
      const exit = yield* factsUnder({}).pipe(
        Effect.flatMap((facts) => facts.originalAddress({ ...scope, ...bound, operation, storefrontResourceId: null })),
        Effect.exit,
      );
      refused(exit);
    }),
  );
});

const tieOf = (
  binding: {
    readonly deliveryMethod: 'VERIFIED_CONTACT_POINT' | 'APPROVED_RECIPIENT_DISCOVERY';
    readonly deliveryReference: string;
  },
  answer: InvitationContactTieTransport,
) =>
  factsUnder({}).pipe(
    Effect.flatMap((facts) => facts.contactTied({ ...scope, ...binding, operation, storefrontResourceId: null })),
    Effect.provideService(InvitationContactTieTransportOverride, Option.some(answer)),
    Effect.exit,
  );

const tieDouble = (outcome: 'NOT_TIED' | 'TIED', revision = 3) => {
  const asked: ContactPointCounterpartyLinkRequest[] = [];
  const answer: InvitationContactTieTransport = (request) => {
    asked.push(request);
    return Effect.succeed(
      outcome === 'TIED'
        ? { current: true, outcome: 'TIED', revision, state: 'ACTIVE', type: 'EMAIL' }
        : { outcome: 'NOT_TIED' },
    );
  };
  return { answer, asked };
};

describe('Whether the invitation’s contact still belongs to the Counterparty’s company', () => {
  it.effect('asks Party Registry about exactly the bound revision of exactly this Counterparty', () =>
    Effect.gen(function* tied() {
      const party = tieDouble('TIED');
      expect(yield* tieOf(bound, party.answer)).toStrictEqual(Exit.succeed(true));
      expect(party.asked).toStrictEqual([
        {
          contactPointRef: {
            moduleId: 'party.registry',
            resourceId: CONTACT,
            resourceType: 'party.registry.party-contact-point',
            tenantId: TENANT,
          },
          counterpartyRef: {
            moduleId: 'party.registry',
            resourceId: scope.counterpartyResourceId,
            resourceType: 'party.registry.counterparty',
            tenantId: TENANT,
          },
        },
      ]);
    }),
  );

  it.effect('is not tied when Party Registry says so, or answers about another revision', () =>
    Effect.gen(function* untied() {
      expect(yield* tieOf(bound, tieDouble('NOT_TIED').answer)).toStrictEqual(Exit.succeed(false));
      expect(yield* tieOf(bound, tieDouble('TIED', 4).answer)).toStrictEqual(Exit.succeed(false));
    }),
  );

  it.effect(
    'is tied to nothing, asking no owner, for a binding that names no contact or a Counterparty that is no Party id',
    () =>
      Effect.gen(function* nothing() {
        const party = tieDouble('TIED');
        for (const binding of [
          { ...bound, deliveryMethod: 'APPROVED_RECIPIENT_DISCOVERY' as const },
          { ...bound, deliveryReference: CONTACT },
          { ...bound, deliveryReference: 'not-a-contact-point:1' },
        ]) {
          expect(yield* tieOf(binding, party.answer)).toStrictEqual(Exit.succeed(false));
        }
        expect(party.asked).toStrictEqual([]);
      }),
  );

  it.effect('fails, proving nothing, when Party Registry cannot answer', () =>
    Effect.gen(function* unproven() {
      refused(
        yield* tieOf(bound, () =>
          Effect.fail(
            new CounterpartyAccessUnavailable({ code: 'counterparty_access_unavailable', reason: 'FICTIONAL' }),
          ),
        ),
      );
    }),
  );

  it.effect('asks no owner outside one of the two invitation Reads', () =>
    Effect.gen(function* outsideARead() {
      refused(
        yield* factsUnder({}).pipe(
          Effect.flatMap((facts) => facts.contactTied({ ...scope, ...bound, operation, storefrontResourceId: null })),
          Effect.exit,
        ),
      );
    }),
  );
});
