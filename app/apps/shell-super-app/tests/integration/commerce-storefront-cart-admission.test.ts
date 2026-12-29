import { randomUUID } from 'node:crypto';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Redacted } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { issueDelegatedGatewayContext } from '../../../../packages/shared-contracts/src/gateway-context-api-key.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  cartWorldOptions,
  seedCommerceQuantityRule,
  seedPurchasable,
  seedTaxCategory,
  seedTaxState,
} from '../support/commerce-storefront-cart-fixtures.ts';
import { ADMISSION_CAPABILITIES } from '../support/commerce-storefront-admission.ts';
import {
  grantPortalCapabilities,
  revokeRetailBinding,
  seedPortalCustomer,
} from '../support/commerce-storefront-customer.ts';
import { unitOfVariant } from '../support/commerce-storefront-price.ts';
import { assortmentPolicyOf, seedCatalogProducts } from '../support/commerce-storefront-products.ts';
import { makeWorld, signIn, uuid } from '../support/commerce-storefront-world.ts';
import type { ShellInterceptor, World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * The customer's own first hop at the four owners that admit a Cart candidate (E29 Q2, ADR-0041), through the real Shell,
 * edge and owner processes over one case database. What a step cannot do, it states as the exact refusal of the owner that
 * gave it, so a fix of the owner turns an assertion red and the plan moves up.
 *
 * The edge asks Assortment, Availability, Pricing and TAX for their `admit-purchase-candidate` Read with the customer's own
 * assertion each. That first hop states no verified gateway actor, so the Reads declare no `accessActor` and the owner's
 * access engine decides them on the customer's own granted capability (as it does Customer Context's
 * `issue-purchase-purpose-context`): without the capability each owner answers 403 `deny.insufficient_grant` and stores
 * nothing; with it each stores one admission row for the customer's Principal. The proof also shows that the credential an
 * owner received is refused for a relay toward Customer Context, that a customer's session carrying another customer's
 * context is refused by the context's owner before any owner is asked, that an owner the edge is made to claim admitted
 * the customer refuses the decision itself (Assortment: `CONTEXT_MISMATCH`), and that a right revoked between the
 * admissions and the write stops the chain at the next owner.
 */
const composed = {
  makeAuthDatabase,
  makeAuthenticationServiceDouble,
  makeCompositionSnapshot,
  makeExternalIdentityProviderDeployment,
  makeGatewayIssuerLayer,
  makeInstalledModuleCatalogLoader,
  makeShellAuthenticationApiRuntime,
};
const { apiPrefix } = shellAuthenticationApiContract;
const platform = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer);

/** The four admission tables of the owners, and the audience each owner is called by. */
const ADMISSION_TABLES = [
  ['assortment', 'assortment.assortment_purchase_admissions'],
  ['availability', 'availability.purchase_admissions'],
  ['pricing', 'pricing.purchase_candidate_admissions'],
  ['tax', 'tax.purchase_candidate_admissions'],
] as const;

interface OwnerCall {
  readonly authorization: string;
  readonly body: string;
  readonly owner: string;
  readonly path: string;
  readonly status: number;
}

const ownerPathOf = (pathname: string) => pathname.replace(/^.*module-api\/[^/]+\//u, '').replace(/^[^/]+-api\//u, '');
const ownerOf = (pathname: string) => /module-api\/(?<owner>[^/]+)\//u.exec(pathname)?.groups?.['owner'] ?? '';

interface Hooks {
  /** Runs once the owner has answered, before the answer travels on. */
  readonly after?: (call: { readonly owner: string; readonly path: string }) => Effect.Effect<void>;
  /** An answer in place of the owner's: the call is then never forwarded. */
  readonly before?: (call: { readonly owner: string; readonly path: string }) => Response | undefined;
}

const recording =
  (calls: OwnerCall[], hooks: Hooks = {}): ShellInterceptor =>
  (call, forward) =>
    Effect.gen(function* intercepting() {
      const owned = call.pathname.includes('/module-api/');
      const named = { owner: ownerOf(call.pathname), path: ownerPathOf(call.pathname) };
      const substituted = owned ? hooks.before?.(named) : undefined;
      const response = substituted ?? (yield* forward);
      if (owned) {
        const text = yield* Effect.promise(async () => await response.clone().text());
        calls.push({
          authorization: call.headers.get('authorization') ?? '',
          body: text,
          ...named,
          status: response.status,
        });
        yield* hooks.after?.(named) ?? Effect.void;
      }
      return response;
    });

const seeded = (accessCase: AccessAdminCase, world: World) =>
  Effect.gen(function* seed() {
    const [product] = yield* seedCatalogProducts(accessCase, { count: 1, tenantId: world.tenantA });
    const productId = product?.productId ?? '';
    const [row] = yield* accessCase.admin
      .unsafe<{ readonly variant_id: string }>(
        `select variant_id from catalog.product_variants where product_id = '${productId}' and lifecycle_state = 'ACTIVE' and combination_key is not null order by variant_id`,
      )
      .pipe(Effect.orDie);
    const variantId = row?.variant_id ?? '';
    const unitId = yield* unitOfVariant(accessCase, variantId);
    yield* seedTaxCategory(accessCase, { productId, tenantId: world.tenantA, variantId });
    yield* seedTaxState(accessCase, {
      nonPayerCompanyId: world.siblingCompany,
      payerCompanyId: world.companyA,
      tenantId: world.tenantA,
    });
    const visibility = yield* assortmentPolicyOf(accessCase, {
      legalEntityId: world.companyA,
      marketId: world.marketId,
      storefrontApplicationId: world.applicationId,
      tenantId: world.tenantA,
    });
    yield* visibility({ effect: 'ALLOW' }).pipe(Effect.orDie);
    yield* seedPurchasable(accessCase, {
      amount: '100',
      applicationId: world.applicationId,
      legalEntityId: world.companyA,
      marketId: world.marketId,
      onHand: '25',
      productId,
      storefrontAppId: world.storefrontAppId,
      tenantId: world.tenantA,
      unitId,
      variantId,
    });
    // One Commerce Quantity rule serves every customer of the company and Market; its author is the first customer.
    yield* seedCommerceQuantityRule(accessCase, {
      actorPrincipalId: world.customer.principalId,
      legalEntityId: world.companyA,
      marketId: world.marketId,
      tenantId: world.tenantA,
      unitId,
    });
    return { productId, unitId, variantId };
  });

const CAPABILITIES = [
  'commerce.customer-context.customer-purchasing-context.read',
  'commerce.customer-context.issue-purchase-purpose-context.read',
  'commerce.cart.current-cart.read',
  'commerce.cart.cart-item.add',
];

const admissionRows = (accessCase: AccessAdminCase, principalId: string) =>
  Effect.forEach(
    ADMISSION_TABLES,
    ([owner, table]) =>
      accessCase.admin
        .unsafe<{ readonly candidate_digest: string; readonly context_ref_hash: string }>(
          `select candidate_digest, context_ref_hash from ${table} where principal_id = '${principalId}'`,
        )
        .pipe(
          Effect.map((rows) => [owner, rows] as const),
          Effect.orDie,
        ),
    { concurrency: 1 },
  ).pipe(Effect.map((entries) => Object.fromEntries(entries)));

const addOf = (purchase: { readonly productId: string; readonly unitId: string; readonly variantId: string }) => ({
  additions: [
    {
      productId: purchase.productId,
      quantity: { amount: '2', unitId: purchase.unitId },
      variantId: purchase.variantId,
    },
  ],
});

/** What the owners' access engine decided about the admission Reads, one entry per call. */
const admissionDecisions = (accessCase: AccessAdminCase) =>
  accessCase.admin
    .unsafe<{
      readonly capability_key: string;
      readonly delegate_app_id: string | null;
      readonly outcome: string;
      readonly reasons_json: readonly { readonly code: string }[];
    }>(
      "select capability_key, outcome, reasons_json, delegate_app_id from core.access_decision_logs where capability_key like '%.admit-purchase-candidate.read' order by decided_at",
    )
    .pipe(Effect.orDie);

const DECISION_READS =
  /issue-purchase-eligibility|current-availability|purchase-purpose-(?:pricing|tax)|quantity-preparation/u;

const sorted = <Entry extends { readonly owner: string }>(entries: readonly Entry[]) =>
  entries.toSorted((left, right) => left.owner.localeCompare(right.owner));

const admissionJourney = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* admission() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true));
      const purchase = yield* seeded(accessCase, world);
      yield* grantPortalCapabilities(accessCase, {
        capabilityKeys: CAPABILITIES,
        companies: [world.companyA],
        principalId: world.customer.principalId,
        tenantId: world.tenantA,
      });
      const calls: OwnerCall[] = [];
      yield* world.intercept(recording(calls));
      const bearer = yield* world.accessToken(world.storefront);
      const cookie = yield* signIn(world);
      const market = `marketId=${world.marketId}`;
      const addAdd = () =>
        world.storefrontCall({
          bearer,
          body: addOf(purchase),
          cookie,
          idempotencyKey: randomUUID(),
          path: `carts/current/lines?${market}`,
        });
      const admissions = () => calls.filter(({ path }) => path.endsWith('admit-purchase-candidate'));

      // 0. Without the capability the customer holds no right to the admission: each owner refuses on the customer's own
      // rights, and nothing is stored (this form admits nothing beyond the customer's own granted capability).
      const refused = yield* addAdd();
      expect(refused.status, refused.text).toBe(422);
      expect(
        sorted(
          admissions().map(({ body, owner, status }) => ({
            forbidden: body.includes('AdmitPurchaseCandidateForbiddenProblem'),
            owner,
            status,
          })),
        ),
      ).toEqual(ADMISSION_TABLES.map(([owner]) => ({ forbidden: true, owner, status: 403 })));
      const denied = yield* admissionDecisions(accessCase);
      expect(denied.map(({ outcome }) => outcome)).toEqual(['DENIED', 'DENIED', 'DENIED', 'DENIED']);
      expect(denied.map(({ reasons_json }) => reasons_json.map(({ code }) => code))).toEqual(
        denied.map(() => ['deny.insufficient_grant']),
      );
      expect(Object.values(yield* admissionRows(accessCase, world.customer.principalId)).flat()).toEqual([]);
      calls.length = 0;
      const refusedDecisions = denied.length;

      // 1. One Retail add: the customer's own first hop reaches the four owners, each admits it (200) and stores one row
      // for this Principal; the access engine allowed it on the customer's own granted capability, not on an actor.
      yield* grantPortalCapabilities(accessCase, {
        capabilityKeys: ADMISSION_CAPABILITIES,
        companies: [world.companyA],
        principalId: world.customer.principalId,
        tenantId: world.tenantA,
      });
      const first = yield* addAdd();
      expect(sorted(admissions().map(({ owner, status }) => ({ owner, status })))).toEqual(
        ADMISSION_TABLES.map(([owner]) => ({ owner, status: 200 })),
      );
      expect(admissions().every(({ body }) => body.includes('"status":"ADMITTED"'))).toBe(true);
      const rows = yield* admissionRows(accessCase, world.customer.principalId);
      expect(Object.values(rows).map((entries) => entries.length)).toEqual([1, 1, 1, 1]);
      const allowed = (yield* admissionDecisions(accessCase)).slice(refusedDecisions);
      expect(allowed.map(({ outcome }) => outcome)).toEqual(['ALLOWED', 'ALLOWED', 'ALLOWED', 'ALLOWED']);
      expect(
        allowed.every(({ delegate_app_id }) => delegate_app_id === null),
        'the customer’s first hop states no verified gateway actor; its own capability admitted it',
      ).toBe(true);
      // The decisions follow (the owners find an admission for exactly this Principal, candidate and context).
      expect(calls.some(({ path }) => path.endsWith('issue-purchase-eligibility'))).toBe(true);
      expect(first.status, first.text).toBe(503);

      // 2. The credential Assortment received is a customer assertion; offered for a relay to Customer Context it is refused.
      const taken =
        admissions()
          .find(({ owner }) => owner === 'assortment')
          ?.authorization.replace(/^Bearer\s+/iu, '') ?? '';
      expect(taken.length).toBeGreaterThan(0);
      const relay = yield* issueDelegatedGatewayContext(
        {
          audience: 'commerce-customer-context',
          compositionRevision: world.compositionRevision,
          exchangeId: yield* uuid,
          legalEntityScope: 'subject',
          subject: { _tag: 'Assertion', sourceAssertion: taken },
        },
        {
          apiKey: Redacted.make(world.assortmentModule.secret),
          baseUrl: `${world.shellOrigin}${apiPrefix}`,
          requestCorrelation: 'e29-q2-second-hop',
        },
      ).pipe(Effect.flip, Effect.orDie);
      expect(relay).toMatchObject({ status: 403, type: 'https://ontos.dev/problems/gateway-forbidden' });

      // 3. Customer A's session with customer B's context: B adds first (B's own admissions, B's own context); then A's add is
      // made to carry the context the Customer Context owner issued to B. Every owner decides for the Principal it
      // admitted: nothing is decided on B's context for A.
      const other = yield* seedPortalCustomer(accessCase, { legalEntityId: world.companyA, tenantId: world.tenantA });
      yield* grantPortalCapabilities(accessCase, {
        capabilityKeys: [...CAPABILITIES, ...ADMISSION_CAPABILITIES],
        companies: [world.companyA],
        principalId: other.principalId,
        tenantId: world.tenantA,
      });
      const otherCookie = yield* signIn(world, other.email);
      calls.length = 0;
      yield* world.storefrontCall({
        bearer,
        body: addOf(purchase),
        cookie: otherCookie,
        idempotencyKey: randomUUID(),
        path: `carts/current/lines?${market}`,
      });
      const otherRows = yield* admissionRows(accessCase, other.principalId);
      expect(Object.values(otherRows).map((entries) => entries.length)).toEqual([1, 1, 1, 1]);
      const othersContext = calls.find(({ path }) => path.endsWith('issue-purchase-purpose-context'))?.body ?? '';
      expect(othersContext).toContain('PURCHASE_CONTEXT_ISSUED');
      calls.length = 0;
      yield* world.intercept(
        recording(calls, {
          before: ({ path }) =>
            path.endsWith('issue-purchase-purpose-context') ? Response.json(JSON.parse(othersContext)) : undefined,
        }),
      );
      const crossed = yield* addAdd();
      expect(crossed.status, crossed.text).toBe(403);
      // The owner of the context says the context is not for this candidate and holder; no owner is asked to admit or
      // decide for A on B's context, and A's own admissions are untouched.
      const verified = calls.find(({ path }) => path.endsWith('verify-purchase-purpose-context'));
      expect(verified?.body).toBe('{"_tag":"PURCHASE_CONTEXT_MISMATCH","reason":"CANDIDATE_MISMATCH"}');
      expect(
        calls.filter(
          ({ path }) =>
            path.endsWith('admit-purchase-candidate') || DECISION_READS.test(path) || path.endsWith('add-cart-item'),
        ),
      ).toEqual([]);
      expect(
        Object.values(yield* admissionRows(accessCase, world.customer.principalId)).map((owned) => owned.length),
      ).toEqual([1, 1, 1, 1]);

      // 4. The edge made to claim every owner admitted the customer: the owner that holds no admission refuses the decision.
      calls.length = 0;
      const forgedRows = yield* admissionRows(accessCase, world.customer.principalId);
      yield* Effect.forEach(
        ADMISSION_TABLES,
        ([, table]) => accessCase.admin.unsafe(`delete from ${table}`).pipe(Effect.orDie),
        { concurrency: 1 },
      );
      expect(Object.values(forgedRows).flat()).not.toEqual([]);
      yield* world.intercept(
        recording(calls, {
          before: ({ path }) =>
            path.endsWith('admit-purchase-candidate')
              ? Response.json({ status: 'ADMITTED', validUntil: '2099-01-01T00:00:00.000Z' })
              : undefined,
        }),
      );
      const forged = yield* addAdd();
      expect(forged.status, forged.text).toBe(422);
      const eligibility = calls.find(({ path }) => path.endsWith('issue-purchase-eligibility'));
      expect({ body: eligibility?.body, status: eligibility?.status }).toEqual({
        body: '{"reason":"CONTEXT_MISMATCH","status":"REJECTED"}',
        status: 200,
      });
      expect(
        calls.some(({ path }) => /current-availability|purchase-purpose-(?:pricing|tax)|add-cart-item/u.test(path)),
      ).toBe(false);
      // 5. A right revoked between the admissions and the write: the customer's Retail binding is revoked by its owner's own
      // routine once the first owner decision is asked; the Cart is not written.
      calls.length = 0;
      yield* world.intercept(
        recording(calls, {
          after: ({ path }) =>
            path.endsWith('issue-purchase-eligibility')
              ? revokeRetailBinding(
                  accessCase,
                  { legalEntityId: world.companyA, tenantId: world.tenantA },
                  world.customer.profileId,
                  world.customer,
                ).pipe(Effect.asVoid)
              : Effect.void,
        }),
      );
      const revoked = yield* addAdd();
      expect(revoked.status, revoked.text).toBe(403);
      expect(revoked.text).toContain('PROFILE_ACCESS_DENIED');
      // Assortment decided before the right was revoked; the next owner (Availability) refuses the customer's own
      // context, and nothing after it is asked: the Cart is never written.
      expect(
        calls
          .map(({ path, status }) => `${path}:${status}`)
          .filter((entry) =>
            /issue-purchase-eligibility|current-availability|purchase-purpose-(?:pricing|tax)|add-cart-item/u.test(
              entry,
            ),
          ),
      ).toEqual(['reads/issue-purchase-eligibility:200', 'reads/current-availability:403']);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  'the composed customer admissions of a Cart candidate',
  (suite) => {
    describe('Retail customer', () => {
      suite.effect(
        'is refused without the capability and admitted with it at all four owners; its credential is refused a relay; another customer’s context, an unadmitted customer and a revoked right stop the add',
        () => admissionJourney,
        1_200_000,
      );
    });
  },
);
