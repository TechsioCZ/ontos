import { inspect } from 'node:util';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  captureShellLog,
  expectOwnersCalled,
  expectRouteRecorded,
  followedCorrelationId,
  logOf,
  logsOf,
  recordsOf,
} from '../support/commerce-storefront-evidence.ts';
import { assortmentPolicyOf, seedCatalogProducts } from '../support/commerce-storefront-products.ts';
import {
  assortment,
  catalog,
  during,
  edge,
  expectProblem,
  isOwnerCall,
  makeWorld,
  registry,
  unavailableOwner,
} from '../support/commerce-storefront-world.ts';
import type { ShellInterceptor, Unit } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * The operational record of the composed Commerce Storefront API names the owner that produced a failure (#1426; #1427
 * rows SEC-01 and SEC-02): an outage injected into each owner of the two public Product reads, which call several
 * owners. A defect of the edge itself has no composed trigger: every input the edge can be sent is mapped to a declared
 * problem, so the defect record is proven through the real HTTP boundary in the vertical's own tests.
 */

const catalogPage = 'commerce.catalog.api.customer-product-page';

/** The one record the edge wrote for a followed request, with the owner it names. */
const recordOf = (transcript: string, correlationId: string) => {
  const records = recordsOf(transcript, correlationId);
  expect(records, correlationId).toHaveLength(1);
  return records[0];
};

interface OwnerOutage {
  readonly failedOwner: string;
  /** The one read of the owner that is made unavailable; the owner's other reads, and its callers, are served. */
  readonly failingRead?: string;
  /** Absent where the route declares several capabilities of the owner, so the record names the owner alone. */
  readonly ownerCapability?: string;
  readonly ownersCalled: readonly string[];
  readonly unit: Unit;
}

/** Each owner of the Product detail, in the order the edge asks it, with the owners called up to its failure. */
// Localized detail also resolves destinations. Registry, Assortment and Catalog each declare multiple
// reads on this route, so the record must name the failed owner without guessing a capability.
const detailOutages: readonly OwnerOutage[] = [
  {
    failedOwner: 'storefront-registry',
    ownersCalled: ['storefront-registry'],
    unit: registry,
  },
  {
    failedOwner: 'assortment',
    ownersCalled: ['storefront-registry', 'assortment'],
    unit: assortment,
  },
  {
    failedOwner: 'catalog',
    failingRead: 'customer-product-detail',
    ownersCalled: ['storefront-registry', 'assortment', 'catalog'],
    unit: catalog,
  },
];

/**
 * The owner answers unavailability to the edge's own read. Assortment calls Catalog itself, so an outage of the whole
 * owner would be Assortment's failure at the edge, not Catalog's.
 */
const readUnavailable =
  (unit: Unit, failingRead: string): ShellInterceptor =>
  (call, forward) =>
    isOwnerCall(call.pathname, unit) && call.pathname.includes(failingRead)
      ? Effect.succeed(new Response(null, { status: 503 }))
      : forward;

const unavailableRead =
  (outage: OwnerOutage): ShellInterceptor =>
  (call, forward) =>
    outage.failingRead === undefined
      ? unavailableOwner(outage.unit)(call, forward)
      : readUnavailable(outage.unit, outage.failingRead)(call, forward);

/** The Product list asks Catalog's page before Assortment's listing. */
const listOutages: readonly OwnerOutage[] = [
  {
    failedOwner: 'storefront-registry',
    // Admission and the batched destination read both use Registry. Only the owner is unambiguous.
    ownersCalled: ['storefront-registry'],
    unit: registry,
  },
  {
    failedOwner: 'catalog',
    failingRead: 'customer-product-page',
    ownerCapability: catalogPage,
    ownersCalled: ['storefront-registry', 'catalog'],
    unit: catalog,
  },
];

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'operational record of the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'names the owner that produced each failure on the public Product reads',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* ownerRecord() {
              const shellLog: string[] = [];
              yield* captureShellLog(shellLog);
              const world = yield* makeWorld(
                accessCase,
                {
                  makeAuthDatabase,
                  makeAuthenticationServiceDouble,
                  makeCompositionSnapshot,
                  makeExternalIdentityProviderDeployment,
                  makeGatewayIssuerLayer,
                  makeInstalledModuleCatalogLoader,
                  makeShellAuthenticationApiRuntime,
                },
                { routeDeadlineMillis: 60_000 },
              );
              const [product] = yield* seedCatalogProducts(world.accessCase, { count: 1, tenantId: world.tenantA });
              const productId = product?.productId ?? '';
              const bind = yield* assortmentPolicyOf(world.accessCase, {
                legalEntityId: world.companyA,
                marketId: world.marketId,
                storefrontApplicationId: world.applicationId,
                tenantId: world.tenantA,
              });
              yield* bind({ effect: 'ALLOW' }).pipe(Effect.orDie);
              const bearer = yield* world.accessToken(world.storefront);

              const followed: (readonly [name: string, correlationId: string, outage: OwnerOutage | undefined])[] = [];
              const ask = Effect.fn(function* ask(
                name: string,
                path: string,
                fault: ShellInterceptor | null,
                outage?: OwnerOutage,
              ) {
                const correlationId = yield* followedCorrelationId(name);
                followed.push([name, correlationId, outage]);
                const call = world.storefrontCall({ bearer, correlationId, path });
                return { answer: fault === null ? yield* call : yield* during(world, fault, call), correlationId };
              });

              // Without a fault, the detail names every owner it called and none as failed.
              const served = yield* ask('detail-served', `products/${productId}?locale=en`, null);
              expect(served.answer.status, served.answer.text).toBe(200);
              // SEC-03: the three public routes' served requests resolve in the edge's and every called owner's record.
              const recorded = [{ correlationId: served.correlationId, routeKey: 'products.detail' }];
              for (const [routeKey, path] of [
                ['products.list', 'products?locale=en'],
                ['context.read', 'context'],
              ] as const) {
                const { answer, correlationId } = yield* ask(`${routeKey}-served`, path, null);
                expect(answer.status, `${routeKey}: ${answer.text}`).toBe(200);
                recorded.push({ correlationId, routeKey });
              }
              for (const outage of detailOutages) {
                const { answer, correlationId } = yield* ask(
                  `detail-${outage.unit}`,
                  `products/${productId}?locale=en`,
                  unavailableRead(outage),
                  outage,
                );
                expect(answer.status, `${outage.unit}: ${answer.text}`).toBe(503);
                if (outage.unit === catalog) {
                  yield* expectProblem(world, answer, 503, 'PRODUCT_DATA_UNAVAILABLE', correlationId);
                  expect(answer.text).not.toContain(productId);
                  expect(answer.text).not.toContain('"variants"');
                }
              }
              for (const outage of listOutages) {
                const { answer } = yield* ask(
                  `list-${outage.unit}`,
                  'products?locale=en',
                  unavailableRead(outage),
                  outage,
                );
                expect(answer.status, `${outage.unit}: ${answer.text}`).toBe(503);
              }

              const logs = yield* logsOf(world, shellLog);
              const edgeLog = logOf(logs, edge);
              for (const request of recorded) {
                expectRouteRecorded(logs, request);
              }
              for (const [name, correlationId, outage] of followed) {
                const record = recordOf(edgeLog, correlationId);
                if (outage === undefined) {
                  expect(record?.['failedOwner'], name).toBeUndefined();
                  if (name === 'detail-served') {
                    expectOwnersCalled(record, ['storefront-registry', 'assortment', 'catalog']);
                  }
                  continue;
                }
                expect(record, `${name} ${record?.raw}`).toMatchObject({
                  failedOwner: outage.failedOwner,
                  outcomeClass: 'owner_unavailable',
                  status: '503',
                });
                expect(record?.['ownerCapability'], name).toBe(outage.ownerCapability);
                expectOwnersCalled(record, outage.ownersCalled);
              }
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      1_200_000,
    );
  },
);

it('links an unopened invitation only to the matching structured owner refusal', () => {
  const request = { correlationId: 'followed', routeKey: 'invitation-acceptance.accept' };
  const owner = 'commerce-customer-context';
  const refusal = { code: 'invitation_not_found', tag: 'AcceptCounterpartyAccessInvitationActionNotFoundProblem' };
  interface OwnerEvidence {
    readonly code?: string;
    readonly correlationId?: string;
    readonly failures?: readonly (typeof refusal)[];
    readonly invocationId?: string;
    readonly tag?: string;
  }
  const check = (evidence: OwnerEvidence, routeKey = request.routeKey) => {
    const edgeRecord = {
      ...request,
      outcomeClass: 'rejected',
      outcomeCode: 'INVITATION_NOT_FOUND',
      ownersCalled: [owner],
      routeKey,
      status: 404,
    };
    return expectRouteRecorded(
      [
        ['commerce-storefront-api', inspect(edgeRecord)],
        [owner, inspect({ correlationId: request.correlationId, ...evidence }, { depth: 5 })],
      ],
      { ...request, routeKey },
    );
  };

  expect(check({ failures: [refusal] })).toEqual([owner]);
  expect(() => check(refusal)).toThrow();
  expect(() => check({ failures: [{ ...refusal, tag: 'Unknown' }] })).toThrow();
  expect(() => check({ failures: [{ ...refusal, code: 'action_invocation_not_found' }] })).toThrow();
  expect(() => check({ failures: [refusal] }, 'me.read')).toThrow();
  expect(() => check({ correlationId: 'other', failures: [refusal] })).toThrow();
  const failures = [{ code: 'action_permission_denied', tag: 'ActionPermissionDenied' }];
  expect(() => check({ failures })).toThrow();
  expect(check({ failures, invocationId: 'invocation' })).toEqual([owner]);
});
