import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ultramodernApiMarker } from '../../verticals/commerce-customer-context/shared/ultramodern-build.ts';
import { makeCounterpartyInvitationRealm } from '../../verticals/commerce-customer-context/tests/support/counterparty-invitation-acceptance.ts';
import { makeEnrollmentAcceptanceFixture } from '../../verticals/commerce-customer-context/tests/support/enrollment-acceptance-fixture.ts';
import { makeAcceptanceGatewayIssuer } from '../../verticals/commerce-customer-context/tests/support/enrollment-acceptance-identity-gateway-assertion.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from '../../verticals/commerce-customer-context/tests/support/enrollment-application-composition.ts';
import {
  deployedInvitationOwner,
  readableContactPartyDouble,
} from '../../verticals/commerce-customer-context/tests/support/invitation-owner-deployment.ts';
import { ultramodernApiMarker as partyRegistryMarker } from '../../verticals/party-registry/shared/ultramodern-build.ts';

/**
 * #1405 AC-09, HR-42: the Read Communications asks before it shows a person the history of a company-scoped invitation
 * message, over the DEPLOYED Customer Context API, real PostgreSQL and real access decisions: Core's gate checks the
 * Read's declaration and the owner overlay checks an ACTIVE `counterparty.access.read` grant of exactly the caller, for
 * exactly this Counterparty (and Storefront), in the verified Tenant and Legal Entity. Visible is the Read's only answer;
 * every refusal is the forbidden problem, which Communications reads as not visible. Party Registry is not asked. Every
 * value is FICTIONAL.
 */

const VISIBILITY_READ = 'commerce.customer-context.counterparty-invitation-history-visibility.read';
const ACCESS_READ = 'counterparty.access.read';
const STOREFRONT = 'storefront-1';
const OWNED_TABLES = ['counterparty_commerce_access_grants', 'counterparty_purchasing_profiles', 'customer_profiles'];

type Deployment = Effect.Success<ReturnType<typeof deployedInvitationOwner>>;

const problemOf = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String }));
/** What a caller is told by a refusal: its status and the problem's tag. */
const refusalOf = (answer: { readonly body: Schema.Json; readonly status: number }) => ({
  status: answer.status,
  tag: Option.getOrNull(Option.map(problemOf(answer.body), ({ _tag }) => _tag)),
});

/** Removes this suite's owner rows of one Tenant the realm's own cleanup does not cover. */
const removeTenantRows = (fixture: Deployment['fixture'], tenantId: string) =>
  fixture.admin.transaction((transaction) =>
    Effect.gen(function* remove() {
      yield* transaction.execute(sql`set local session_replication_role = 'replica'`, 'objects');
      for (const table of OWNED_TABLES) {
        yield* transaction.execute(
          sql`delete from commerce_customer_context.${sql.raw(table)} where tenant_id = ${tenantId}::uuid`,
          'objects',
        );
      }
    }),
  );

/** Owner rows written as the owner would have: a Counterparty profile of a company, and a grant of its access. */
const ownerRows = ({ fixture, realm }: Deployment) => {
  const written: { readonly tenantId: string }[] = [];
  const insert = (tenantId: string, legalEntityId: string, statement: ReturnType<typeof sql>) =>
    fixture.admin.transaction((transaction) =>
      Effect.gen(function* scoped() {
        yield* transaction.execute(
          sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
          'objects',
        );
        yield* transaction.execute(statement, 'objects');
      }),
    );
  const profile = Effect.fnUntraced(function* profile(tenantId: string, legalEntityId: string, counterpartyId: string) {
    const profileId = randomUUID();
    yield* insert(
      tenantId,
      legalEntityId,
      sql`insert into commerce_customer_context.customer_profiles (customer_profile_id, tenant_id, legal_entity_id, profile_kind, lifecycle, revision)
          values (${profileId}::uuid, ${tenantId}::uuid, ${legalEntityId}::uuid, 'COUNTERPARTY', 'ACTIVE', 1)`,
    );
    yield* insert(
      tenantId,
      legalEntityId,
      sql`insert into commerce_customer_context.counterparty_purchasing_profiles (counterparty_purchasing_profile_id, tenant_id, legal_entity_id, counterparty_resource_id)
          values (${profileId}::uuid, ${tenantId}::uuid, ${legalEntityId}::uuid, ${counterpartyId})`,
    );
    written.push({ tenantId });
    return profileId;
  });
  const grant = (
    target: { readonly legalEntityId: string; readonly profileId: string; readonly tenantId: string },
    permission: string,
    storefrontId: string | null = null,
  ) =>
    insert(
      target.tenantId,
      target.legalEntityId,
      sql`insert into commerce_customer_context.counterparty_commerce_access_grants
            (tenant_id, legal_entity_id, counterparty_purchasing_profile_id, lifecycle, permission_code, principal_id,
             storefront_resource_id, revision, action_invocation_id, actor_principal_id)
          values (${target.tenantId}::uuid, ${target.legalEntityId}::uuid, ${target.profileId}::uuid, 'ACTIVE', ${permission},
                  ${realm.inviterPrincipalId}::uuid, ${storefrontId}, 1, ${randomUUID()}::uuid, ${realm.inviterPrincipalId}::uuid)`,
    );
  /** Removes the rows this suite wrote in a Tenant the realm's own cleanup does not cover. */
  const removeForeign = Effect.suspend(() =>
    Effect.forEach(
      written.filter(({ tenantId }) => tenantId !== realm.tenantId),
      ({ tenantId }) => removeTenantRows(fixture, tenantId),
      { discard: true },
    ),
  ).pipe(Effect.orDie);
  return { grant, profile, removeForeign };
};

it.live(
  'answers visible only to a person holding the Counterparty access read of exactly that scope, refusing everyone else alike',
  () =>
    Effect.scoped(
      Effect.gen(function* historyVisibility() {
        const label = 'ccc-invitation-history-visibility';
        const counterpartyId = randomUUID();
        const snapshot = yield* makeEnrollmentApplicationCompositionSnapshot(
          ultramodernApiMarker.buildMarker,
          ['party-registry'],
          { 'party-registry': partyRegistryMarker.buildMarker },
        );
        const seeded = yield* makeEnrollmentAcceptanceFixture(
          { tenantId: randomUUID() },
          snapshot.composition.revision,
        );
        const deployment = yield* deployedInvitationOwner(
          {
            fixture: seeded,
            gateway: yield* makeAcceptanceGatewayIssuer(`https://${label}.ontos.test`, label),
            label,
            realm: yield* makeCounterpartyInvitationRealm(seeded, counterpartyId),
            snapshot,
          },
          readableContactPartyDouble,
        );
        const { grantInviter, realm, runRead } = deployment;
        const rows = ownerRows(deployment);
        yield* Effect.addFinalizer(() => rows.removeForeign);
        const own = {
          legalEntityId: realm.legalEntityId,
          profileId: realm.counterpartyPurchasingProfileId,
          tenantId: realm.tenantId,
        };
        const ask = (payload: { readonly counterpartyId: string; readonly storefrontId?: string }) =>
          runRead('counterparty-invitation-history-visibility', payload);
        const visible = { body: { visibility: 'VISIBLE' }, status: 200 };
        const refused = { status: 403, tag: 'CounterpartyInvitationHistoryVisibilityForbiddenProblem' };

        // without the Read's declaration nobody is answered, whatever owner grant they hold
        yield* rows.grant(own, ACCESS_READ);
        expect(refusalOf(yield* ask({ counterpartyId }))).toEqual(refused);

        // with it: the person who holds the access read of this Counterparty sees it, for it and each of its Storefronts
        yield* grantInviter([VISIBILITY_READ]);
        expect(yield* ask({ counterpartyId })).toEqual(visible);
        expect(yield* ask({ counterpartyId, storefrontId: STOREFRONT })).toEqual(visible);

        // no tie: a Counterparty of the same company the person holds nothing of, and one that does not exist at all
        const neighbour = randomUUID();
        const neighbourProfile = yield* rows.profile(realm.tenantId, realm.legalEntityId, neighbour);
        // managing access is not reading it: the owner rule asks for exactly the access read
        yield* rows.grant({ ...own, profileId: neighbourProfile }, 'counterparty.access.manage');
        expect(refusalOf(yield* ask({ counterpartyId: neighbour }))).toEqual(refused);
        expect(refusalOf(yield* ask({ counterpartyId: randomUUID() }))).toEqual(refused);

        // a Storefront grant is that Storefront only, never the whole Counterparty or another Storefront
        const shop = randomUUID();
        const shopProfile = yield* rows.profile(realm.tenantId, realm.legalEntityId, shop);
        yield* rows.grant({ ...own, profileId: shopProfile }, ACCESS_READ, STOREFRONT);
        expect(yield* ask({ counterpartyId: shop, storefrontId: STOREFRONT })).toEqual(visible);
        expect(refusalOf(yield* ask({ counterpartyId: shop }))).toEqual(refused);
        expect(refusalOf(yield* ask({ counterpartyId: shop, storefrontId: 'storefront-2' }))).toEqual(refused);

        // another company: the same person holds the access read of a Counterparty in ANOTHER Legal Entity of the Tenant
        const elsewhere = randomUUID();
        const otherCompany = randomUUID();
        const otherCompanyProfile = yield* rows.profile(realm.tenantId, otherCompany, elsewhere);
        yield* rows.grant(
          { legalEntityId: otherCompany, profileId: otherCompanyProfile, tenantId: realm.tenantId },
          ACCESS_READ,
        );
        expect(refusalOf(yield* ask({ counterpartyId: elsewhere }))).toEqual(refused);

        // another Tenant: the same person and the same Counterparty identifier, granted in ANOTHER Tenant
        const otherTenant = randomUUID();
        const foreignProfile = yield* rows.profile(otherTenant, realm.legalEntityId, elsewhere);
        yield* rows.grant(
          { legalEntityId: realm.legalEntityId, profileId: foreignProfile, tenantId: otherTenant },
          ACCESS_READ,
        );
        expect(refusalOf(yield* ask({ counterpartyId: elsewhere }))).toEqual(refused);

        // the request names nobody but the Counterparty: a person, a Tenant or a company is refused as invalid
        for (const extra of [
          { principalId: randomUUID() },
          { tenantId: otherTenant },
          { legalEntityId: otherCompany },
        ]) {
          const answer = yield* runRead('counterparty-invitation-history-visibility', { counterpartyId, ...extra });
          expect(answer.status).toBe(400);
        }
      }),
    ),
);
