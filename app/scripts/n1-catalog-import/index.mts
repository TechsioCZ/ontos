#!/usr/bin/env node
import { NodeServices } from '@effect/platform-node';
import { Config, Console, Effect, Exit, FileSystem, Layer, Option, Ref, Schema } from 'effect';
import type { Redacted } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import type { Cookies } from 'effect/http';
import {
  GatewayContextRequestSchema,
  GatewayContextResponseSchema,
} from '../../packages/shared-contracts/src/gateway-context.ts';
import {
  connectSeedClient,
  DemoSeedError,
  SeedLegalEntityId,
  SeedTenantId,
  validateSeedTarget,
} from '../demo/seed-client.mts';
import type { SeedClient, SeedWriteCheckpoint } from '../demo/seed-client.mts';
import { fail, identity, ImportError, owners } from './owner.mts';
import type { Shop } from './owner.mts';
import { snapshot } from './source.mts';
import { AkrosManifestSchema } from '../akros-catalog-import/manifest.mts';
import { importGroups, verifyAddresses } from './listings.mts';
import { importContent } from './content.mts';
import { importCatalog } from './import.mts';

const n1 = {
  currency: 'CZK',
  legalEntityId: 'd7ad363a-ddb0-46c6-bb11-8d9362281297',
  namespace: 'n1',
  tenantId: 'cfcd7ae8-90b9-4c49-927c-b5d66224a618',
};
export const checkpoint = (shop: Shop): SeedWriteCheckpoint => {
  const { id } = identity(shop);
  return (audience, path, payload) => Effect.succeed(id(`${audience}:${path}:${payload}`));
};

/** Catalog and Inventory writes forbid a company selection. Use an independent Shell session, not the seller cookie. */
export const tenantSession = (shop: Shop, origin: string, email: string, password: Redacted.Redacted) =>
  Effect.gen(function* openTenant() {
    const { legalEntityId, tenantId } = shop;
    const actionKey = checkpoint(shop);
    const base = `${origin}/shell-super-app-api`;
    const jar = yield* Ref.make<readonly Cookies.Cookie[]>([]);
    const http = (yield* HttpClient.HttpClient).pipe(
      HttpClient.withCookiesRef(jar),
      HttpClient.mapRequest(HttpClientRequest.setHeader('origin', origin)),
      HttpClient.filterStatusOk,
    );
    const post = <P extends Schema.Top>(path: string, schema: P, value: P['Type']) =>
      HttpClientRequest.schemaBodyJson(schema)(HttpClientRequest.post(`${base}${path}`), value).pipe(
        Effect.flatMap(http.execute),
        Effect.timeout('30 seconds'),
      );
    const empty = Schema.Struct({});
    yield* post('/auth/sign-in', Schema.Struct({ email: Schema.String, password: Schema.Redacted(Schema.String) }), {
      email,
      password,
    });
    yield* Effect.addFinalizer(() => post('/auth/sign-out', empty, {}).pipe(Effect.ignore));
    yield* post('/auth/tenant/switch', Schema.Struct({ tenantId: SeedTenantId }), { tenantId });
    yield* post('/auth/legal-entity/switch', Schema.Struct({ legalEntityId: SeedLegalEntityId }), { legalEntityId });
    const { compositionRevision } = yield* http
      .get(`${base}/shell/composition`)
      .pipe(
        Effect.flatMap(
          HttpClientResponse.schemaBodyJson(
            Schema.Struct({ compositionRevision: Schema.String, state: Schema.Literal('available') }),
          ),
        ),
      );
    yield* post('/auth/context/tenant', empty, {});
    yield* http.get(`${base}/auth/session`).pipe(
      Effect.flatMap(
        HttpClientResponse.schemaBodyJson(
          Schema.Struct({
            identity: Schema.Struct({ tenantId: Schema.Literal(tenantId) }),
            state: Schema.Literal('tenant_authenticated'),
          }),
        ),
      ),
    );
    const call: SeedClient['call'] = (audience, path, schema, value, result, write) =>
      Effect.gen(function* callTenant() {
        const question = yield* Schema.decodeUnknownEffect(GatewayContextRequestSchema)({
          audience,
          compositionRevision,
        });
        const assertion = yield* post('/auth/gateway-context', GatewayContextRequestSchema, question).pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(GatewayContextResponseSchema)),
        );
        const key =
          write === true
            ? yield* actionKey(audience, path, yield* Schema.encodeEffect(Schema.fromJsonString(schema))(value))
            : undefined;
        const request = yield* HttpClientRequest.schemaBodyJson(schema)(
          HttpClientRequest.post(`${origin}${assertion.apiBaseUrl}${path}`, {
            headers: {
              authorization: `Bearer ${assertion.token}`,
              'idempotency-key': key,
              'x-ontos-composition-revision': assertion.compositionRevision,
            },
          }),
          value,
        );
        const response = yield* HttpClient.execute(request).pipe(Effect.timeout('30 seconds'));
        if (response.status !== 200 && response.status !== 201) {
          return yield* new DemoSeedError({ reason: `${path}: HTTP ${response.status}` });
        }
        return yield* HttpClientResponse.schemaBodyJson(result)(response);
      }).pipe(Effect.mapError((problem) => new DemoSeedError({ reason: `${path}: ${problem._tag}` })));
    return { call };
  });

const cli = Command.make(
  'n1-catalog-import',
  {
    apply: Flag.Boolean('apply').pipe(Flag.withDefault(false)),
    customerConfigurationId: Flag.String('customer-configuration-id'),
    locationId: Flag.String('location-id'),
    manifest: Flag.String('manifest').pipe(Flag.optional),
    marketId: Flag.String('market-id'),
    resume: Flag.String('resume').pipe(Flag.optional),
  },
  ({ apply, manifest, resume, ...target }) =>
    Effect.gen(function* runImport() {
      const { legalEntityId, tenantId } = n1;
      const config = yield* Config.all({
        email: Config.String('ONTOS_DEMO_SEED_EMAIL'),
        hosts: Config.String('STOREFRONT_IMAGE_HOSTS').pipe(Config.withDefault('')),
        legalEntityId: Config.String('ONTOS_DEMO_SEED_LEGAL_ENTITY_ID'),
        password: Config.Redacted('ONTOS_DEMO_SEED_PASSWORD'),
        shellUrl: Config.String('ONTOS_DEMO_SEED_URL'),
        tenantId: Config.String('ONTOS_DEMO_SEED_TENANT_ID'),
      });
      const origin = yield* validateSeedTarget(config);
      if (config.tenantId !== tenantId || config.legalEntityId !== legalEntityId) {
        return yield* fail('Expected N1 tenant and company.');
      }
      const company = yield* Effect.acquireRelease(
        connectSeedClient({ legalEntityId, shellUrl: origin, tenantId }, config.email, config.password, checkpoint(n1)),
        (session) => session.signOut.pipe(Effect.ignore),
      );
      const tenant = yield* tenantSession(n1, origin, config.email, config.password);
      const api = owners(tenant, company, apply, n1);
      const input = yield* snapshot(api, target.marketId);
      yield* Console.log({
        legacySql: input.products.filter((row) => row.sourceProductId?.startsWith('n1legacy:sql:') === true).length,
        seeded: input.products.filter((row) => row.sourceProductId?.startsWith('n1-export:') === true).length,
      });
      yield* verifyAddresses(input);
      const { categoryRefs, imported, ...report } = yield* importCatalog(
        api,
        target,
        new Set(config.hosts.split(',').map((host) => host.trim())),
        input,
        Option.getOrUndefined(resume),
      );
      const publication = yield* importGroups(api, input, imported, categoryRefs);
      if (!publication.unresolved.length) {
        yield* importContent(api, input.products, imported);
      }
      if (Option.isSome(manifest)) {
        const fs = yield* FileSystem.FileSystem;
        const json = yield* Schema.encodeEffect(Schema.fromJsonString(AkrosManifestSchema))(publication);
        yield* fs.writeFileString(manifest.value, json, { flag: 'wx' });
      }
      const actions = Object.fromEntries(api.actions);
      const writes = [...api.actions.values()].reduce((sum, value) => sum + value, 0);
      const extraReads = apply
        ? 0
        : (actions['/catalog/actions/decide-product-type-unnecessary'] ?? 0) +
          (actions['/catalog/actions/assign-catalog-media'] ?? 0) +
          2 * (actions['/pricing/actions/manage-quantity-tier'] ?? 0);
      yield* Console.log({
        ...report,
        actions,
        calls: api.calls,
        formerSlugs: input.products.flatMap((row) => Object.values(row.formerSlugs ?? {}).flat()).length,
        groups: publication.groups.length,
        ownerCallsUpperBound: api.calls.reads + writes + extraReads,
        unresolved: publication.unresolved.length,
      });
      if (publication.unresolved.length) {
        return yield* fail('Unresolved listing groups. Do not publish.');
      }
      return yield* Effect.void;
    }).pipe(
      Effect.scoped,
      Effect.tapError((problem) =>
        Console.error(
          Schema.is(ImportError)(problem)
            ? problem.reason
            : `N1 import stopped (${problem._tag}). Credentials and response bodies withheld.`,
        ),
      ),
    ),
);

if (import.meta.main) {
  const exit = await Effect.runPromiseExit(
    Command.run(cli, { version: '1.0.0' }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          FetchHttpClient.layer,
          Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'error' }),
        ),
      ),
    ),
  );
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
