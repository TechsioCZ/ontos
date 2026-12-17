import { Clock, DateTime, Effect, Match, Option, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';
import { expect, it } from 'effect-rstest';

import {
  ShellAuthenticationApi,
  shellAuthenticationApiContract,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import { AddProductCategoryAssignmentPayloadSchema } from '../../verticals/catalog/shared/actions/add-product-category-assignment.ts';
import { GovernDiscoveryAuthorityPayloadSchema } from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { ProofRecorder, ProofRecorderLive } from './report.mts';
import { seedRun } from './seed.mts';

const shellOrigin = 'https://shell.invalid';
const compositionRevision = 'a'.repeat(64);
const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const runId = '2324e814-2274-41bc-92bf-10803cb30c8a';
const catalog = { moduleId: 'commerce.catalog', tenantId };
const productRef = {
  ...catalog,
  resourceId: 'c0d13f23-ec57-44f9-a10d-c43ddcaed4d9',
  resourceType: 'commerce.catalog.product',
};
const categoryRef = {
  ...catalog,
  resourceId: 'e29a7891-69c0-47e3-a14a-fab9c5e1b4e1',
  resourceType: 'commerce.catalog.product-category',
};
const variantId = '8715a75f-28d9-46e9-8be8-0d337d03672b';
const variantRef = { ...catalog, resourceId: variantId, resourceType: 'commerce.catalog.variant' };
const grantId = 'add6e223-5aff-4fc7-b9bd-bbfc7d4920ca';
const instant = '2026-01-01T00:00:00.000Z';
const reason = `Search DEV proof run ${runId}`;

const reply = (value: Schema.JsonObject, status = 200) => Response.json(value, { status });
const refuse = () => reply({}, 403);
const sharedSeed = 'shared seed';
const grantRefused = 'grant refused';
const wrongRevision = 'wrong revision';
const exercise = (
  scenario:
    | 'shared seed'
    | 'granted'
    | 'foreign category'
    | 'foreign product'
    | 'assignment refused'
    | 'grant refused'
    | 'wrong revision',
) =>
  Effect.gen(function* seed() {
    const assignments: (typeof AddProductCategoryAssignmentPayloadSchema.Type)[] = [];
    const grants: (typeof GovernDiscoveryAuthorityPayloadSchema.Type)[] = [];
    const send: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const body = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(await request.text());
      return Match.value(new URL(request.url).pathname).pipe(
        Match.when('/shell-super-app-api/auth/gateway-context', () =>
          body['audience'] === 'catalog'
            ? reply({ apiBaseUrl: '/catalog-api', compositionRevision, expiresAt: 2_000_000_000, token: 'unused' })
            : refuse(),
        ),
        Match.when('/catalog-api/catalog/actions/create-product-category', () =>
          reply({
            category: {
              categoryRef,
              lifecycle: 'ACTIVE',
              name: Schema.decodeUnknownSync(Schema.String)(body['name']),
              revision: 1,
            },
            changed: true,
            hierarchyRevision: 1,
          }),
        ),
        Match.when('/catalog-api/catalog/actions/create-product', () =>
          reply({
            product: {
              catalogReady: false,
              createdAt: instant,
              lifecycle: 'DRAFT',
              name: Schema.decodeUnknownSync(Schema.String)(body['name']),
              productRef,
              revision: 1,
              updatedAt: instant,
              variants: [{ lifecycle: 'WORK_IN_PROGRESS', productRef, variantId, variantRef }],
            },
            variantId,
          }),
        ),
        Match.when('/catalog-api/catalog/actions/set-product-localized-facts', () =>
          reply({ changed: true, revision: 1 }),
        ),
        Match.when('/catalog-api/catalog/actions/add-product-category-assignment', () => {
          assignments.push(Schema.decodeUnknownSync(AddProductCategoryAssignmentPayloadSchema)(body));
          return scenario === 'assignment refused'
            ? refuse()
            : reply({
                assignmentRevision: 17,
                categoryRef: scenario === 'foreign category' ? { ...categoryRef, resourceId: runId } : categoryRef,
                changed: true,
                productRef: scenario === 'foreign product' ? { ...productRef, resourceId: runId } : productRef,
              });
        }),
        Match.when('/catalog-api/catalog/actions/govern-discovery-authority', () => {
          grants.push(Schema.decodeUnknownSync(GovernDiscoveryAuthorityPayloadSchema)(body));
          return scenario === grantRefused
            ? refuse()
            : reply({
                changes: [{ id: grantId, kind: 'FIELD_GRANT', revision: scenario === wrongRevision ? 2 : 1 }],
              });
        }),
        Match.orElse((path) => {
          throw new Error(`unexpected request ${path}`);
        }),
      );
    };
    const client = yield* HttpApiClient.make(ShellAuthenticationApi, {
      baseUrl: `${shellOrigin}${shellAuthenticationApiContract.apiPrefix}`,
    }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, send));
    const session = {
      client,
      compositionRevision,
      email: 'owner@example.invalid',
      principalId: runId,
      shellOrigin,
      tenantId,
    };
    const context = { runId, session, token: 'zzorchid' };
    const result = yield* seedRun(
      scenario === sharedSeed ? context : { ...context, grantGuestCategoryFacet: true },
    ).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, send));
    expect(assignments).toEqual([{ categoryRef, productRef, reason }]);
    const product = Option.getOrThrow(result.product);
    expect(product.productId).toBe(productRef.resourceId);
    expect(product.assignedCategoryId).toBe(scenario === 'granted' ? categoryRef.resourceId : undefined);
    if (scenario === sharedSeed) {
      expect(Option.isSome(result.renameCategory)).toBe(true);
      expect(grants).toEqual([]);
      return;
    }
    const assigned = scenario === 'granted' || scenario === grantRefused || scenario === wrongRevision;
    expect(Option.isSome(result.renameCategory)).toBe(assigned);
    if (!assigned) {
      expect(grants).toEqual([]);
      return;
    }
    const { resourceId, resourceType } = categoryRef;
    expect(grants).toEqual([
      {
        changes: [
          {
            decision: {
              effectiveFrom: DateTime.makeUnsafe(yield* Clock.currentTimeMillis),
              revision: 1,
              state: 'GRANTED',
              target: { field: 'CATEGORY_IDENTITY', resourceId, resourceType, scope: 'B2C_GUEST_DISCOVERY', tenantId },
              use: 'FACET',
            },
            evidenceRefs: [`search-dev-proof:${runId}`],
            expectedRevision: 0,
            kind: 'FIELD_GRANT',
          },
        ],
        reason,
      },
    ]);
    const recorder = yield* ProofRecorder;
    const grant = (yield* recorder.checks).find(({ step }) => step === `grant guest facet for category ${resourceId}`);
    if (scenario === 'granted') {
      expect(grant).toMatchObject({ fields: { grantId, resourceId }, verdict: 'PASS' });
    } else {
      expect(grant?.verdict).toBe('FAIL');
    }
  }).pipe(Effect.provide(ProofRecorderLive));

it.effect('does not grant Guest authority to a shared seed by default', () => exercise(sharedSeed));
it.effect('enables filtering only after the run assignment and guest FACET receipt', () => exercise('granted'));
it.effect('skips grant and rename for another Category', () => exercise('foreign category'));
it.effect('skips grant and rename for another Product', () => exercise('foreign product'));
it.effect('keeps the Product after assignment refusal', () => exercise('assignment refused'));
it.effect('keeps rename but blocks filtering after grant refusal', () => exercise(grantRefused));
it.effect('rejects a grant receipt at the wrong revision', () => exercise(wrongRevision));
