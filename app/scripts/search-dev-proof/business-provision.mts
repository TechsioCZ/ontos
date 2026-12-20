import type { PortalAccess } from './portal.mts';
import { randomUUID } from 'node:crypto';
import { Effect, Option, Redacted, Schema } from 'effect';
import { PrincipalRefSchema } from '../../verticals/commerce-customer-context/shared/domain/access-contract.ts';
import { stepFailed } from '../search-local/outcomes.mts';
import type { RevokeBuyerA } from './business-access.mts';
import { withBusinessAccess } from './business-access.mts';
import { bootstrapBusinessAdministrator } from './business-administrator.mts';
import { assortmentAuthority } from './business-authority.mts';
import { resolveBusinessBinding } from './business-binding.mts';
import { provisionBusinessCompanies } from './business-companies.mts';
import { matchesBinding } from './business-pair.mts';
import type { BusinessProofInput } from './business.mts';
import { BusinessPairSchema, PortalPersonSchema, portalEndpoint } from './customers.mts';
import type { BusinessCustomers, StorefrontCustomers } from './customers.mts';
import { signedOut, signInPerson, signOutPerson } from './portal.mts';
import { issueToken } from './storefront.mts';

const failed = (step: string) =>
  stepFailed('storefront', step, 'independent DEV authorities and dedicated companies', 'not confirmed');

type Authority = Parameters<typeof resolveBusinessBinding>[0] & {
  readonly portal: PortalAccess;
};
type Login = BusinessCustomers['buyerA'];
const identify = (authority: Authority, person: Login) =>
  Effect.uninterruptible(
    Effect.gen(function* identifyPerson() {
      const login = yield* signInPerson(authority.portal, person);
      if (Option.isNone(login.session)) {
        return yield* failed('portal login');
      }
      const result = yield* Effect.exit(resolveBusinessBinding(authority, login));
      if (!signedOut(yield* signOutPerson(authority.portal, login.session.value))) {
        return yield* failed('identity session cleanup');
      }
      return yield* result;
    }),
  );

export const resolveBusinessPeople = (
  authority: Authority,
  people: readonly [Login, Login, Login],
  ownerId: string,
  clientId: string,
) =>
  Effect.gen(function* resolvePeople() {
    const [admin, a, b] = people;
    const administrator = yield* identify(authority, admin);
    const buyerA = yield* identify(authority, a);
    const buyerB = yield* identify(authority, b);
    const bindings = [administrator, buyerA, buyerB];
    if (
      bindings.some(
        ({ recipient }) => !Schema.is(PrincipalRefSchema)(recipient) || recipient.tenantId !== authority.tenantId,
      ) ||
      new Set([ownerId, clientId, ...bindings.map(({ recipient }) => recipient.principalId)]).size !== 5 ||
      new Set(bindings.map(({ subject }) => Redacted.value(subject))).size !== 3
    ) {
      return yield* failed('distinct business bindings');
    }
    return { administrator, buyerA, buyerB };
  });

type Binding = Effect.Success<ReturnType<typeof resolveBusinessBinding>>;
export const verifyBusinessBuyer = (
  authority: Authority,
  expected: Binding,
  login: Parameters<typeof resolveBusinessBinding>[1],
) =>
  resolveBusinessBinding(authority, login).pipe(
    Effect.map(
      ({ recipient, subject }) =>
        recipient.tenantId === expected.recipient.tenantId &&
        recipient.principalId === expected.recipient.principalId &&
        Redacted.value(subject) === Redacted.value(expected.subject),
    ),
    Effect.orElseSucceed(() => false),
  );
export type VerifyBuyer = (
  buyer: 'buyerA' | 'buyerB',
  login: Parameters<typeof resolveBusinessBinding>[1],
) => ReturnType<typeof verifyBusinessBuyer>;

const dedicatedInputs = (input: BusinessProofInput) =>
  Effect.gen(function* readDedicated() {
    const { actor, customers } = input;
    const buyers = Option.getOrUndefined(customers)?.b2b;
    if (
      input.provisionBusiness !== true ||
      Option.isNone(actor) ||
      Option.isNone(customers) ||
      !buyers?.provision ||
      buyers.companyA !== undefined ||
      buyers.companyB !== undefined ||
      !buyers.client ||
      !buyers.buyerA ||
      !buyers.buyerB ||
      buyers.languageTag === undefined ||
      !buyers.assortmentKey
    ) {
      return yield* failed('dedicated b2b.provision inputs');
    }
    return {
      buyers: {
        assortmentKey: buyers.assortmentKey,
        buyerA: buyers.buyerA,
        buyerB: buyers.buyerB,
        client: buyers.client,
        languageTag: buyers.languageTag,
        provision: buyers.provision,
      },
      customers: customers.value,
      session: actor.value,
    };
  });
export const withProvisionedBusiness = <R,>(
  input: BusinessProofInput,
  use: (
    customers: StorefrontCustomers,
    verifyBuyer: VerifyBuyer,
    revoke: RevokeBuyerA,
  ) => Effect.Effect<void, never, R>,
) =>
  Effect.gen(function* provision() {
    const { config, projectionKey } = input;
    const { buyers, customers, session } = yield* dedicatedInputs(input);
    const {
      assortmentKey,
      buyerA,
      buyerB,
      client,
      languageTag,
      provision: { administrator, resolveKey, runId, validFrom },
    } = buyers;

    const { compositionRevision, tenantId } = session;
    const { shellOrigin, storefrontApi } = config;
    const { sellingLegalEntityId } = client;
    const people = [administrator, buyerA, buyerB] as const;
    const keys = [resolveKey, assortmentKey, client.secret, ...Option.toArray(projectionKey)].map((k) =>
      Redacted.value(k),
    );
    const otherSecrets = [...(config.isolationClients ?? []), ...Option.toArray(config.storefrontClient)].map(
      (c) => c.secret,
    );
    if (
      session.shellOrigin !== shellOrigin ||
      tenantId !== config.demoTenant.tenantId ||
      session.principalId !== config.accounts.owner.principalId ||
      sellingLegalEntityId !== config.demoTenant.legalEntityId ||
      new Set([session.email, ...people.map((p) => p.email)].map((email) => email.trim().toLowerCase())).size !== 4 ||
      new Set(keys).size !== keys.length ||
      [
        ...otherSecrets,
        ...Object.values(config.accounts).map((a) => a.password),
        ...people.map((p) => p.password),
      ].some((secret) => Redacted.value(secret) === Redacted.value(resolveKey))
    ) {
      return yield* failed('independent business credentials');
    }
    const current = yield* session.client.composition
      .shellComposition({ query: {} })
      .pipe(Effect.mapError(() => failed('Shell composition')));
    if (current.state !== 'available' || current.compositionRevision !== compositionRevision) {
      return yield* failed('Shell composition');
    }
    const token = yield* issueToken(config, client);
    if (
      Option.isNone(token.token) ||
      !matchesBinding(token.token.value.access_token, client, tenantId) ||
      Option.isNone(yield* assortmentAuthority(session, assortmentKey))
    ) {
      return yield* failed('business storefront authority');
    }
    const portal = {
      ...portalEndpoint(customers),
      bearer: Redacted.make(token.token.value.access_token),
      channel: 'B2B',
      tenantId,
    } as const;
    const authority = { apiKey: resolveKey, compositionRevision, portal, shellOrigin, tenantId };
    const bindings = yield* resolveBusinessPeople(authority, people, session.principalId, client.clientId);
    const principalId = yield* Schema.decodeUnknownEffect(PortalPersonSchema.fields.principalId)(
      bindings.administrator.recipient.principalId,
    ).pipe(Effect.mapError(() => failed('administrator binding')));
    const companies = yield* provisionBusinessCompanies({ runId, sellingLegalEntityId, session, validFrom });
    const { companyA, companyB } = companies;
    const pair = [
      { ...bindings.buyerA, counterpartyRef: companyA.counterpartyRef, sellingLegalEntityId },
      { ...bindings.buyerB, counterpartyRef: companyB.counterpartyRef, sellingLegalEntityId },
    ] as const;
    const setup = {
      administrator: { ...administrator, principalId },
      administratorSubject: bindings.administrator.subject,
      pair,
      portal,
      runId,
    };
    yield* bootstrapBusinessAdministrator({ ...setup, companies, sellingLegalEntityId, session }, (login) =>
      resolveBusinessBinding(authority, login).pipe(Effect.map((binding) => binding.recipient)),
    );
    const decodeCompany = Schema.decodeUnknownEffect(BusinessPairSchema.fields.companyA);
    const b2b = {
      assortmentKey,
      buyerA,
      buyerB,
      client,
      companyA: yield* decodeCompany(companyA.counterpartyRef.resourceId).pipe(
        Effect.mapError(() => failed('company A')),
      ),
      companyB: yield* decodeCompany(companyB.counterpartyRef.resourceId).pipe(
        Effect.mapError(() => failed('company B')),
      ),
      languageTag,
    };
    // Permanent bootstrap replays the operator's run. A new access lease must never replay a revoked grant.
    return yield* withBusinessAccess(
      {
        ...setup,
        apiKey: resolveKey,
        client,
        compositionRevision,
        issueBearer: issueToken(config, client).pipe(
          Effect.map((issued) => issued.token.pipe(Option.map((receipt) => Redacted.make(receipt.access_token)))),
        ),
        runId: randomUUID(),
        shellOrigin,
        storefrontApi,
        tenantId,
      },
      (revoke) =>
        use({ ...customers, b2b }, (buyer, login) => verifyBusinessBuyer(authority, bindings[buyer], login), revoke),
    );
  }).pipe(Effect.withTracerEnabled(false));
