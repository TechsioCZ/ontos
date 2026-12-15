import { randomUUID } from 'node:crypto';

import { Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { groupFixture, groupClient } from './commerce-search-discovery-groups.spec.mts';
import {
  runDiscoveryGroups,
  runDiscoveryProductsOnly,
} from '../../integration/support/commerce-search-discovery-groups.mts';

import { activateDiscoveryProductsOnly } from '../../integration/support/commerce-search-discovery-configuration.mts';
import { discoveryOwnerActionLayer } from '../../integration/support/commerce-search-discovery-owner-facts.mts';

export const compositionRevision = 'b'.repeat(64);
export const storefrontAppId = 'czech-mugs';
export const revisionId = randomUUID();
export const validationId = randomUUID();
const replies = [
  { draftVersion: 1, revisionId },
  { observedGeneration: 0, outcome: 'READY', problems: [], revisionId, validationId, warnings: [] },
  { activationId: randomUUID(), generation: 1, revisionId },
];
export const exercise = (
  override?: { at: number; patch: object },
  appId = storefrontAppId,
  deployment = compositionRevision,
  projectionRevision = `${randomUUID()}:2:4:0`,
) => {
  const calls: { body: Schema.Json; headers: Headers; url: string }[] = [];
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const index = calls.length;
    const body = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(await request.text());
    calls.push({ body, headers: request.headers, url: request.url });
    const reply = replies[index];
    return Response.json(override?.at === index ? { ...reply, ...override.patch } : reply);
  };
  let signatures = 0;
  const run = Effect.gen(function* runConfiguration() {
    const input = { ...groupFixture, projectionRevision };
    const groupsProof = yield* runDiscoveryGroups(input).pipe(
      Effect.provideService(HttpClient.HttpClient, groupClient(false)),
    );
    const configurationProof = yield* activateDiscoveryProductsOnly({
      compositionRevision: deployment,
      groupsProof,
      ownerBaseUrl: (app) => `https://fixture.invalid/${app}-api`,
      signBuyer: (audience, legalEntity) =>
        Effect.sync(() => {
          signatures += 1;
          return Redacted.make(`Bearer ${audience}-${String(legalEntity)}-${signatures}`);
        }),
      storefrontAppId: appId,
      tenantId: randomUUID(),
    }).pipe(Effect.provide(discoveryOwnerActionLayer), Effect.provideService(FetchHttpClient.Fetch, send));
    const productsOnlyProof = yield* runDiscoveryProductsOnly(input).pipe(
      Effect.provideService(HttpClient.HttpClient, groupClient(true)),
    );
    return { configurationProof, groupsProof, productsOnlyProof };
  });
  return { calls, run };
};
