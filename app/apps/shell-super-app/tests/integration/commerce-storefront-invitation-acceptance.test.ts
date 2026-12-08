import { randomBytes, randomUUID } from 'node:crypto';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontInvitationAcceptanceResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/invitation-acceptance.ts';
import { StorefrontMeReadResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/me.ts';
import {
  invitationRecipientDigest,
  invitationSecretDigest,
} from '../../../../verticals/commerce-customer-context/src/invitation-acceptance/recipient-digest.ts';
import { makeCommerceAuthSha256 } from '../../../../verticals/commerce-customer-context/src/portal-auth/sha256.ts';
import { makeCommerceExternalIdentityDeployment } from '../../api/auth/commerce-external-identity-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  grantCounterpartyPermission,
  seedCounterpartyProfile,
  seedCounterpartyRepresentative,
  seedPortalAccount,
  seedPortalIdentity,
  sqlOf,
} from '../support/commerce-storefront-customer.ts';
import {
  captureShellLog,
  keepsSecretsOutOfLogs,
  logsOf,
  makeLedger,
  recordingWorld,
  remember,
  rememberingEnvironment,
} from '../support/commerce-storefront-evidence.ts';
import {
  customerContext,
  diagnostics,
  edge,
  expectProblem,
  makeWorld,
  registry,
  seedStorefront,
  signIn,
  uuid,
} from '../support/commerce-storefront-world.ts';
import type { Answer, World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * Accepting a Counterparty access invitation on the composed Commerce Storefront API (#1427 row ACT-06; product owner,
 * 8 December 2026). The invitation and its released proof are seeded through Customer Context's own routines, as the
 * invite Action and the release would leave them; creating one needs Party Registry's contact reads, which this proof
 * does not run. The signed-in customer it was sent to, who holds only a Retail profile, accepts it on a B2B storefront
 * of the inviting company and then reads the Counterparty; another signed-in person holding the same secret is refused,
 * and a repeat answers the same acceptance. The same customer then accepts an invitation of a second Counterparty and
 * keeps the first one's grants; a signed-in person with no portal role in the company at all accepts too (ADR-0035
 * amendment of 8 December 2026) while every other route still refuses that person; and a person whose address is not
 * verified is told so.
 */

const B2B_APP = 'shop-b2b';
const INVITED_PERMISSIONS = ['counterparty.profile.read', 'counterparty.address_book.use'] as const;

const sha256 = makeCommerceAuthSha256(globalThis.crypto);

interface Invitation {
  readonly invitationId: string;
  readonly proofReference: string;
  readonly secret: string;
}

/**
 * One PENDING invitation of the Counterparty with its current proof, staged for delivery and released to `recipient`:
 * the rows the invite Action and the release leave, written by Customer Context's own routines.
 */
const seedInvitation = Effect.fn(function* seedInvitation(
  world: World,
  input: {
    readonly counterpartyId: string;
    readonly inviterPrincipalId: string;
    readonly permissions: readonly string[];
    readonly recipient: string;
    readonly storefrontKey?: string | undefined;
  },
) {
  const { accessCase, companyA, tenantA } = world;
  const secret = randomBytes(32).toString('base64url');
  const proofReference = `proof-${randomUUID()}`;
  const deliveryReference = `contact-point:${randomUUID()}`;
  const issueInvocationId = randomUUID();
  // one millisecond-precise instant, a week from the database's clock, for the invitation and its proof, which must
  // state the same expiry
  const [expiry] = yield* accessCase.admin.unsafe<{ readonly expires_at: string }>(
    `select to_char((now() + interval '7 days') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as expires_at`,
  );
  const expiresAt = expiry?.expires_at ?? '';
  const secretDigest = yield* invitationSecretDigest(sha256, Redacted.make(secret));
  const recipientDigest = yield* invitationRecipientDigest(
    sha256,
    Redacted.make(secret),
    Redacted.make(input.recipient),
  );
  const storefront = input.storefrontKey === undefined ? 'null' : `'${input.storefrontKey}'`;
  const quotedCodes = input.permissions.map((code) => `'${code}'`).join(', ');
  const codes = `array[${quotedCodes}]::text[]`;
  const scoped = <Row extends object>(statement: string) =>
    accessCase.admin
      .unsafe(
        `select set_config('ontos.tenant_id', '${tenantA}', true),
                set_config('ontos.legal_entity_id', '${companyA}', true)`,
      )
      .pipe(Effect.andThen(accessCase.admin.unsafe<Row>(statement)));
  const invitationId = yield* accessCase.admin
    .withTransaction(
      Effect.gen(function* stageInvitation() {
        const [created] = yield* scoped<{ readonly invitation_id: string }>(
          `select invitation_id from commerce_customer_context.create_access_invitation(
             '${tenantA}', '${companyA}', '${input.counterpartyId}', 'VERIFIED_CONTACT_POINT', '${deliveryReference}',
             ${codes}, ${storefront}, '${expiresAt}', '${input.inviterPrincipalId}', '${randomUUID()}',
             'Composed proof')`,
        );
        const id = created?.invitation_id ?? '';
        const outcomes = [
          ...(yield* scoped<{ readonly operation_outcome: string }>(
            `select operation_outcome from commerce_customer_context.register_invitation_claim_proof(
               '${tenantA}', '${companyA}', '${id}', '${input.counterpartyId}', ${storefront}, ${codes},
               '${input.inviterPrincipalId}', 'VERIFIED_CONTACT_POINT', '${deliveryReference}', '${expiresAt}',
               '${issueInvocationId}', '${proofReference}', '${secretDigest}', 'ISSUE')`,
          )),
          ...(yield* scoped<{ readonly operation_outcome: string }>(
            `select operation_outcome from commerce_customer_context.stage_invitation_claim_proof_delivery(
               '${tenantA}', '${companyA}', '${id}', '${proofReference}', '${issueInvocationId}', '${secretDigest}',
               'v1.composed-proof.not-opened-by-an-acceptance')`,
          )),
          ...(yield* scoped<{ readonly operation_outcome: string }>(
            `select operation_outcome from commerce_customer_context.record_invitation_proof_recipient(
               '${tenantA}', '${companyA}', '${id}', '${proofReference}', '${recipientDigest}')`,
          )),
        ];
        expect(outcomes.map(({ operation_outcome }) => operation_outcome)).toStrictEqual([
          'REGISTERED',
          'STAGED',
          'RECORDED',
        ]);
        return id;
      }),
    )
    .pipe(Effect.orDie);
  return { invitationId, proofReference, secret } satisfies Invitation;
});

const decoded = Effect.fn(function* decoded<Value, Encoded>(
  world: World,
  answer: Answer,
  schema: Schema.Codec<Value, Encoded>,
) {
  const log = answer.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
  expect(answer.headers.get('cache-control')).toBe('no-store');
  return Schema.decodeUnknownSync(Schema.fromJsonString(schema))(answer.text);
});

/** The B2B storefront backend's calls for one signed-in person. */
const sessionOf = (world: World, bearer: string, cookie: string) => ({
  accept: (invitation: Invitation, idempotencyKey: string, secret: string = invitation.secret) =>
    world.storefrontCall({
      bearer,
      body: { claimProof: secret, proofReference: invitation.proofReference },
      channel: 'B2B',
      cookie,
      idempotencyKey,
      method: 'PUT',
      path: `invitations/${invitation.invitationId}/acceptance`,
    }),
  call: (path: string, channel: 'B2B' | 'B2C' = 'B2B') =>
    channel === 'B2B'
      ? world.storefrontCall({ bearer, channel, cookie, path })
      : world.storefrontCall({ bearer, cookie, path }),
});

type Session = ReturnType<typeof sessionOf>;

const counterpartiesOf = Effect.fn(function* counterpartiesOf(world: World, session: Session) {
  const answer = yield* session.call('me');
  if (answer.status !== 200) {
    return [];
  }
  const subjects = yield* decoded(world, answer, StorefrontMeReadResponseSchema);
  return 'counterparties' in subjects ? subjects.counterparties : [];
});

/** ACT-06: the invited customer accepts once, a repeat answers the same, and only then the Counterparty opens. */
const acceptsTheInvitationSentToIt = Effect.fn(function* acceptsTheInvitationSentToIt(
  world: World,
  sessions: { readonly customer: Session; readonly other: Session },
  input: { readonly counterpartyId: string; readonly invitation: Invitation; readonly profileId: string },
) {
  const { customer, other } = sessions;
  const { counterpartyId, invitation, profileId } = input;
  const profilePath = `counterparties/${counterpartyId}/profiles/${profileId}`;
  expect(yield* counterpartiesOf(world, customer)).toStrictEqual([]);

  // Another signed-in person holding the right secret is told only that the address differs; nothing is granted.
  yield* expectProblem(world, yield* other.accept(invitation, yield* uuid), 403, 'INVITATION_RECIPIENT_MISMATCH');
  // A wrong secret is the neutral answer, even for the invited customer.
  const wrong = randomBytes(32).toString('base64url');
  yield* expectProblem(world, yield* customer.accept(invitation, yield* uuid, wrong), 404, 'INVITATION_NOT_FOUND');
  expect(yield* counterpartiesOf(world, customer)).toStrictEqual([]);

  const intent = yield* uuid;
  const first = yield* customer.accept(invitation, intent);
  const accepted = yield* decoded(world, first, StorefrontInvitationAcceptanceResponseSchema);
  expect(accepted).toStrictEqual({
    counterpartyId,
    invitationId: invitation.invitationId,
    permissions: expect.arrayContaining([...INVITED_PERMISSIONS]),
    scope: 'COUNTERPARTY',
  });
  expect(accepted.permissions).toHaveLength(INVITED_PERMISSIONS.length);
  expect(first.headers.get('idempotent-replayed')).toBeNull();
  expect(first.text).not.toContain(invitation.secret);

  const repeated = yield* customer.accept(invitation, intent);
  expect(yield* decoded(world, repeated, StorefrontInvitationAcceptanceResponseSchema)).toStrictEqual(accepted);
  expect(repeated.headers.get('idempotent-replayed')).toBe('true');
  // Accepting again under another key is the same acceptance: the secret already opened it for this customer.
  const again = yield* customer.accept(invitation, yield* uuid);
  expect(yield* decoded(world, again, StorefrontInvitationAcceptanceResponseSchema)).toStrictEqual(accepted);

  // The Counterparty is now the customer's, with exactly the invited permissions.
  const subjects = yield* counterpartiesOf(world, customer);
  expect(subjects).toHaveLength(1);
  expect(subjects[0]).toMatchObject({ counterpartyId, profileId, state: 'ACTIVE' });
  expect(subjects[0]?.permissions.toSorted()).toStrictEqual([...INVITED_PERMISSIONS].toSorted());
  const read = yield* customer.call(profilePath);
  const log = read.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: read.status, text: read.text }, log).toMatchObject({ status: 200 });
  expect(read.text).toContain(counterpartyId);

  // An invitation used by one customer is the neutral answer to everyone else, the right secret or not.
  yield* expectProblem(world, yield* other.accept(invitation, yield* uuid), 404, 'INVITATION_NOT_FOUND');
});

/**
 * Several companies (rule 3): the customer, already a member of the first Counterparty, accepts an invitation of a
 * second one; the first Counterparty's grants are unaffected.
 */
const acceptsASecondCounterparty = Effect.fn(function* acceptsASecondCounterparty(
  world: World,
  customer: Session,
  input: { readonly first: string; readonly invitation: Invitation; readonly second: string },
) {
  const accepted = yield* decoded(
    world,
    yield* customer.accept(input.invitation, yield* uuid),
    StorefrontInvitationAcceptanceResponseSchema,
  );
  expect(accepted).toMatchObject({ counterpartyId: input.second, scope: 'COUNTERPARTY' });
  const subjects = yield* counterpartiesOf(world, customer);
  expect(subjects.map(({ counterpartyId }) => counterpartyId).toSorted()).toStrictEqual(
    [input.first, input.second].toSorted(),
  );
  const first = subjects.find(({ counterpartyId }) => counterpartyId === input.first);
  expect(first?.permissions.toSorted()).toStrictEqual([...INVITED_PERMISSIONS].toSorted());
  const second = subjects.find(({ counterpartyId }) => counterpartyId === input.second);
  expect(second?.permissions).toStrictEqual(['counterparty.profile.read']);
});

/**
 * A signed-in person with no portal role in the company (ADR-0034 amendment of 8 December 2026): every customer route
 * still refuses that person, and only the invitation acceptance admits them; the claim then grants access as it does.
 */
const aPersonWithNoRoleAccepts = Effect.fn(function* aPersonWithNoRoleAccepts(
  world: World,
  newcomer: Session,
  input: { readonly counterpartyId: string; readonly invitation: Invitation },
) {
  yield* expectProblem(world, yield* newcomer.call('me'), 403, 'PROFILE_ACCESS_DENIED');
  const accepted = yield* decoded(
    world,
    yield* newcomer.accept(input.invitation, yield* uuid),
    StorefrontInvitationAcceptanceResponseSchema,
  );
  expect(accepted).toMatchObject({ counterpartyId: input.counterpartyId, permissions: ['counterparty.profile.read'] });
  const [subject] = yield* counterpartiesOf(world, newcomer);
  expect(subject).toMatchObject({ counterpartyId: input.counterpartyId, permissions: ['counterparty.profile.read'] });
});

/** The Retail profile of the customer stays as it was (rule 2). */
const keepsTheRetailProfile = Effect.fn(function* keepsTheRetailProfile(world: World, customer: Session) {
  const answer = yield* customer.call(`retail-profiles/${world.customer.profileId}`, 'B2C');
  const log = answer.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
});

/**
 * A storefront invitation is accepted only on its own storefront (rule 5), and a customer who already holds some of its
 * permissions gains only the missing ones while keeping every other grant (rule 4).
 */
const acceptsAStorefrontInvitationOnItsStorefrontOnly = Effect.fn(function* acceptsOnItsStorefront(
  world: World,
  customer: Session,
  input: { readonly counterpartyId: string; readonly elsewhere: Invitation; readonly here: Invitation },
) {
  yield* expectProblem(world, yield* customer.accept(input.elsewhere, yield* uuid), 404, 'INVITATION_NOT_FOUND');
  const accepted = yield* decoded(
    world,
    yield* customer.accept(input.here, yield* uuid),
    StorefrontInvitationAcceptanceResponseSchema,
  );
  expect(accepted).toMatchObject({ counterpartyId: input.counterpartyId, scope: 'STOREFRONT' });
  const subject = (yield* counterpartiesOf(world, customer)).find(
    ({ counterpartyId }) => counterpartyId === input.counterpartyId,
  );
  expect(subject?.permissions).toEqual(expect.arrayContaining([...INVITED_PERMISSIONS, 'counterparty.access.read']));
});

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'Counterparty invitation acceptance on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'the invited, signed-in customer accepts once on a storefront of the inviting company; nobody else can',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* invitationAcceptance() {
              const shellLog: string[] = [];
              yield* captureShellLog(shellLog);
              const ledger = makeLedger();
              const composed = yield* makeWorld(
                accessCase,
                {
                  makeAuthDatabase,
                  makeAuthenticationServiceDouble,
                  makeCommerceExternalIdentityDeployment,
                  makeCompositionSnapshot,
                  makeGatewayIssuerLayer,
                  makeInstalledModuleCatalogLoader,
                  makeShellAuthenticationApiRuntime,
                },
                {
                  additionalStorefronts: [
                    { sellingLegalEntityIds: accessCase.companies.slice(0, 1), storefrontAppId: B2B_APP },
                  ],
                  routeDeadlineMillis: 60_000,
                  unitEnvironment: rememberingEnvironment(ledger),
                },
              );
              const world = recordingWorld(composed, ledger);
              const client = world.additionalStorefronts.at(0);
              expect(client).toBeDefined();
              yield* seedStorefront(accessCase, {
                allowedChannels: '["B2B"]',
                appId: B2B_APP,
                client,
                tenantId: world.tenantA,
              });
              const b2bBearer = yield* world.accessToken(client ?? world.storefront);
              const scope = { legalEntityId: world.companyA, tenantId: world.tenantA };
              const inviter = yield* seedCounterpartyRepresentative(accessCase, scope);
              const company = yield* seedCounterpartyProfile(accessCase, scope, inviter.principalId);
              const secondCompany = yield* seedCounterpartyProfile(accessCase, scope, inviter.principalId);
              for (const counterpartyId of [company.counterpartyId, secondCompany.counterpartyId]) {
                for (const permissionCode of [
                  ...INVITED_PERMISSIONS,
                  'counterparty.access.read',
                  'counterparty.access.manage',
                ]) {
                  yield* grantCounterpartyPermission(accessCase, {
                    actorPrincipalId: inviter.principalId,
                    counterpartyId,
                    permissionCode,
                    principalId: inviter.principalId,
                    ...scope,
                  });
                }
              }
              // another Retail customer of the company: the Shell answers a gateway context only to a portal member
              const otherPerson = yield* seedPortalAccount(accessCase, scope);
              // a signed-in person with no portal role in the company at all, and one whose address is not verified
              const newcomerPerson = yield* seedPortalIdentity(accessCase, scope);
              const unverifiedPerson = yield* seedPortalIdentity(accessCase, scope);
              const invite = (
                permissions: readonly string[],
                storefrontKey?: string,
                to: { readonly counterpartyId?: string; readonly recipient?: string } = {},
              ) =>
                seedInvitation(world, {
                  counterpartyId: to.counterpartyId ?? company.counterpartyId,
                  inviterPrincipalId: inviter.principalId,
                  permissions,
                  recipient: to.recipient ?? world.customer.email,
                  storefrontKey,
                });
              const invitation = yield* invite(INVITED_PERMISSIONS);
              const elsewhere = yield* invite(['counterparty.access.read'], 'another-storefront');
              const here = yield* invite(['counterparty.profile.read', 'counterparty.access.read'], B2B_APP);
              const ofSecondCompany = yield* invite(['counterparty.profile.read'], undefined, {
                counterpartyId: secondCompany.counterpartyId,
              });
              const forNewcomer = yield* invite(['counterparty.profile.read'], undefined, {
                recipient: newcomerPerson.email,
              });
              const forUnverified = yield* invite(['counterparty.profile.read'], undefined, {
                recipient: unverifiedPerson.email,
              });
              for (const seeded of [invitation, elsewhere, here, ofSecondCompany, forNewcomer, forUnverified]) {
                remember(ledger, 'invitation secret', seeded.secret);
              }
              for (const person of [world.customer, otherPerson, newcomerPerson, unverifiedPerson]) {
                remember(ledger, 'personal value', person.email);
              }

              const customer = sessionOf(world, b2bBearer, yield* signIn(world));
              const other = sessionOf(world, b2bBearer, yield* signIn(world, otherPerson.email));
              yield* acceptsTheInvitationSentToIt(
                world,
                { customer, other },
                { counterpartyId: company.counterpartyId, invitation, profileId: company.profileId },
              );
              yield* acceptsASecondCounterparty(world, customer, {
                first: company.counterpartyId,
                invitation: ofSecondCompany,
                second: secondCompany.counterpartyId,
              });
              const retail = sessionOf(world, yield* world.accessToken(world.storefront), yield* signIn(world));
              yield* keepsTheRetailProfile(world, retail);
              yield* acceptsAStorefrontInvitationOnItsStorefrontOnly(world, customer, {
                counterpartyId: company.counterpartyId,
                elsewhere,
                here,
              });
              const newcomer = sessionOf(world, b2bBearer, yield* signIn(world, newcomerPerson.email));
              yield* aPersonWithNoRoleAccepts(world, newcomer, {
                counterpartyId: company.counterpartyId,
                invitation: forNewcomer,
              });
              // An account whose address the provider no longer holds as verified has no usable portal session at all:
              // the edge refuses it before Customer Context is asked. INVITATION_EMAIL_UNVERIFIED is the owner's own
              // refusal behind that check, proven by the owner's and the edge's unit tests.
              const unverified = sessionOf(world, b2bBearer, yield* signIn(world, unverifiedPerson.email));
              yield* sqlOf(accessCase)(
                `update commerce_auth."user" set email_verified = false where email = '${unverifiedPerson.email}'`,
              );
              yield* expectProblem(
                world,
                yield* unverified.accept(forUnverified, yield* uuid),
                401,
                'CUSTOMER_SESSION_EXPIRED',
              );
              const logs = yield* logsOf(world, shellLog);
              keepsSecretsOutOfLogs(ledger, logs, [edge, registry, customerContext, 'shell']);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      1_200_000,
    );
  },
);
