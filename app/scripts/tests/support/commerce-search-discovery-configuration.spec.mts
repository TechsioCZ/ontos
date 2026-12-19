import { randomUUID } from 'node:crypto';

import { Effect, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { previewFixture } from './commerce-search-discovery-preview.spec.mts';
import { groupFixture, groupClient, rankingProductIds } from './commerce-search-discovery-groups.spec.mts';
import {
  runDiscoveryGroups,
  runDiscoveryProductsOnly,
  verifyDiscoveryPolicyIsolation,
} from '../../integration/support/commerce-search-discovery-groups.mts';

import { AttributeDefinitionRefSchema } from '../../../verticals/catalog/shared/resources/attribute-definition.ts';
import {
  activateDiscoveryMaximum,
  restoreDiscoveryDefaults,
  activateDiscoveryProductsOnly,
  rejectDiscoveryPrivatePolicy,
} from '../../integration/support/commerce-search-discovery-configuration.mts';
import { discoveryOwnerActionLayer } from '../../integration/support/commerce-search-discovery-owner-facts.mts';

export const compositionRevision = 'b'.repeat(64);
export const storefrontAppId = 'czech-mugs';
export const optionsRevisionId = randomUUID();
export const revisionId = randomUUID();
export const validationId = randomUUID();
export const privateRevisionId = randomUUID();
export const privateValidationId = randomUUID();
export const maximumRevisionId = randomUUID();
export const restoredRevisionId = randomUUID();
export const maximumValidationId = randomUUID();
export const restoredValidationId = randomUUID();
const replies = [
  { draftVersion: 1, revisionId: maximumRevisionId },
  {
    observedGeneration: 0,
    outcome: 'READY',
    problems: [],
    revisionId: maximumRevisionId,
    validationId: maximumValidationId,
    warnings: [],
  },
  { activationId: randomUUID(), generation: 1, revisionId: maximumRevisionId },
  { draftVersion: 2, revisionId: restoredRevisionId },
  {
    observedGeneration: 1,
    outcome: 'READY',
    problems: [],
    revisionId: restoredRevisionId,
    validationId: restoredValidationId,
    warnings: [],
  },
  { activationId: randomUUID(), generation: 2, revisionId: restoredRevisionId },
  { draftVersion: 3, revisionId: optionsRevisionId },
  { draftVersion: 4, revisionId },
  { observedGeneration: 2, outcome: 'READY', problems: [], revisionId, validationId, warnings: [] },
  { activationId: randomUUID(), generation: 3, revisionId },
  { draftVersion: 5, revisionId: privateRevisionId },
  {
    observedGeneration: 3,
    outcome: 'BLOCKED',
    problems: ['CATALOG_USE_NOT_GRANTED', 'PROFILE_GENERATION_REQUIRED'],
    revisionId: privateRevisionId,
    validationId: privateValidationId,
    warnings: [],
  },
  {
    _tag: 'ActivateStorefrontSearchConfigurationActionConflictProblem',
    code: 'stale_validation',
    detail: 'The Action conflicts with current state.',
    status: 409,
    title: 'Action conflict',
    type: 'https://ontos.dev/problems/action-conflict',
  },
];
interface Override {
  at: number;
  patch: object;
  status?: number;
}
const fixture = (
  override?: Override,
  appId = storefrontAppId,
  deployment = compositionRevision,
  projectionRevision = `${randomUUID()}:2:4:0`,
) => {
  const tenantId = randomUUID();
  const fixturePreview = previewFixture({
    compositionRevision: deployment,
    hiddenProductId: groupFixture.catalog.hidden,
    productId: groupFixture.catalog.permitted,
    rankingProductIds,
    storefrontAppId: appId,
    tenantId,
  });
  const calls: { body: Schema.Json; headers: Headers; url: string }[] = [];
  const provideFetch = Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (
      pathname.startsWith('/commerce-search-api/reads/') ||
      pathname === '/shell-super-app-api/auth/delegated/gateway-context'
    ) {
      return fixturePreview.respond(request, await request.text());
    }
    const index = calls.length;
    const body = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(await request.text());
    calls.push({ body, headers: request.headers, url: request.url });
    const reply = replies[index];
    const status = index === 12 ? 409 : 200;
    if (override?.at === index) {
      return Response.json(override.status === undefined ? { ...reply, ...override.patch } : override.patch, {
        status: override.status ?? status,
      });
    }
    return Response.json(reply, { status });
  });
  let signatures = 0;
  const input = { ...groupFixture, projectionRevision };
  const activate = Effect.gen(function* runConfiguration() {
    const groupsProof = yield* runDiscoveryGroups(input).pipe(
      Effect.provideService(HttpClient.HttpClient, groupClient(false)),
    );
    const access = {
      compositionRevision: deployment,
      groupsProof,
      ownerBaseUrl: (app: string) => `https://fixture.invalid/${app}-api`,
      preview: fixturePreview.preview,
      signBuyer: (audience: string, legalEntity: boolean) =>
        Effect.sync(() => {
          signatures += 1;
          return Redacted.make(`Bearer ${audience}-${String(legalEntity)}-${signatures}`);
        }),
      storefrontAppId: appId,
      tenantId,
    };
    const maximumProof = yield* activateDiscoveryMaximum(access).pipe(
      Effect.provide(discoveryOwnerActionLayer),
      provideFetch,
    );
    const restoredProof = yield* restoreDiscoveryDefaults({ ...access, maximumProof }).pipe(
      Effect.provide(discoveryOwnerActionLayer),
      provideFetch,
    );
    const configurationProof = yield* activateDiscoveryProductsOnly({ ...access, restoredProof }).pipe(
      Effect.provide([discoveryOwnerActionLayer, SecureRandom.layerWebCrypto]),
      provideFetch,
    );
    return { access, configurationProof, groupsProof, maximumProof, restoredProof };
  });
  const products = ({ configurationProof, groupsProof }: Effect.Success<typeof activate>) =>
    runDiscoveryProductsOnly({ ...input, configurationProof, groupsProof }).pipe(
      Effect.provideService(HttpClient.HttpClient, groupClient(true)),
    );
  return { activate, calls, input, products, provideFetch, tenantId };
};

export const maximumFetch = () => fixture().provideFetch;

export const exerciseActivation = (projectionRevision: string) =>
  fixture(undefined, storefrontAppId, compositionRevision, projectionRevision).activate;

export const exercise = (...args: Parameters<typeof fixture>) => {
  const { activate, calls, products } = fixture(...args);
  const run = Effect.gen(function* productsOnly() {
    const activated = yield* activate;
    const { configurationProof, groupsProof } = activated;
    const productsOnlyProof = yield* products(activated);
    return { configurationProof, groupsProof, productsOnlyProof };
  });
  return { calls, run };
};

export const exerciseRefusal = (deployment?: string, projectionRevision?: string, override?: Override) => {
  const { activate, calls, input, products, provideFetch, tenantId } = fixture(
    override,
    storefrontAppId,
    deployment,
    projectionRevision,
  );
  const definitionRef = Schema.decodeUnknownSync(AttributeDefinitionRefSchema)({
    moduleId: 'commerce.catalog',
    resourceId: randomUUID(),
    resourceType: 'commerce.catalog.attribute-definition',
    tenantId,
  });
  const run = Effect.gen(function* refusal() {
    const activated = yield* activate;
    const { access, configurationProof, groupsProof } = activated;
    const productsOnlyProof = yield* products(activated);
    const refusedPolicyProof = yield* rejectDiscoveryPrivatePolicy({
      ...access,
      configurationProof,
      definitionRef,
    }).pipe(Effect.provide(discoveryOwnerActionLayer), provideFetch);
    const policyIsolationProof = yield* verifyDiscoveryPolicyIsolation({
      ...input,
      configurationProof,
      productsOnlyProof,
      refusedPolicyProof,
    }).pipe(Effect.provideService(HttpClient.HttpClient, groupClient(true)));
    return {
      configurationProof,
      groupsProof,
      policyIsolationProof,
      productsOnlyProof,
      rankingConfiguration: access,
      refusedPolicyProof,
    };
  });
  return { calls, definitionRef, run };
};
