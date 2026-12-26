#!/usr/bin/env node
import { NodeServices } from '@effect/platform-node';
import { Config, Console, Effect, Exit, FileSystem, Layer, Option, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient } from 'effect/http';
import { connectSeedClient, validateSeedTarget } from '../demo/seed-client.mts';
import { checkpoint, tenantSession } from '../n1-catalog-import/index.mts';
import { fail, ImportError, owners } from '../n1-catalog-import/owner.mts';
import { importListings } from './import.mts';
import { AkrosManifestSchema, SourceKey } from './manifest.mts';
import { CorrectionsSchema } from './plan.mts';

const akros = {
  currency: 'CZK',
  legalEntityId: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7',
  namespace: 'akros',
  tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
};
const item = {
  id: Schema.NonEmptyString,
  imageSrc: Schema.optionalKey(Schema.String),
  name: Schema.NonEmptyString,
  sku: Schema.NonEmptyString,
};
const source = Schema.Array(
  Schema.Struct({
    ...item,
    categoryId: SourceKey,
    images: Schema.optionalKey(Schema.Array(Schema.String)),
    slug: Schema.String,
    variants: Schema.Array(Schema.Struct(item)),
  }),
);
const cli = Command.make(
  'akros-catalog-import',
  {
    apply: Flag.Boolean('apply').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Apply complete groups only. Unresolved groups block cutover.'),
    ),
    corrections: Flag.String('corrections').pipe(
      Flag.optional,
      Flag.withDescription('JSON file of explicit slug corrections: {"slugs":{"product-37841":"approved-slug"}}'),
    ),
    manifest: Flag.String('manifest').pipe(
      Flag.withDefault('akros-listing-manifest.json'),
      Flag.withDescription('Version 1 JSON manifest; use only applied output for display approvals.'),
    ),
  },
  ({ apply, corrections, manifest }) =>
    Effect.gen(function* runImport() {
      const fs = yield* FileSystem.FileSystem;
      if (Option.isSome(corrections) && corrections.value === manifest) {
        return yield* fail('Correction and manifest paths must differ.');
      }
      const overrides = Option.isSome(corrections)
        ? yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CorrectionsSchema))(
            yield* fs.readFileString(corrections.value),
          )
        : { slugs: {} };
      const { buildAkrosEncoded } = yield* Effect.tryPromise(
        async () => await import('../../verticals/merchandise/scripts/akros-catalog.mts'),
      );
      const seed = yield* buildAkrosEncoded();
      const products = yield* Schema.decodeUnknownEffect(source)(seed.products);
      if (
        seed.categories === undefined ||
        seed.categories.length === 0 ||
        !products.length ||
        Object.keys(overrides.slugs).some((id) => !products.some((row) => row.id === id))
      ) {
        return yield* fail('Missing AKROS seed or invalid correction key');
      }
      const config = yield* Config.all({
        email: Config.String('ONTOS_DEMO_SEED_EMAIL'),
        legalEntityId: Config.String('ONTOS_DEMO_SEED_LEGAL_ENTITY_ID'),
        password: Config.Redacted('ONTOS_DEMO_SEED_PASSWORD'),
        shellUrl: Config.String('ONTOS_DEMO_SEED_URL'),
        tenantId: Config.String('ONTOS_DEMO_SEED_TENANT_ID'),
      });
      const origin = yield* validateSeedTarget(config);
      const { legalEntityId, tenantId } = akros;
      if (config.tenantId !== tenantId || config.legalEntityId !== legalEntityId) {
        return yield* fail('Expected AKROS tenant and company.');
      }
      const company = yield* Effect.acquireRelease(
        connectSeedClient(
          { legalEntityId, shellUrl: origin, tenantId },
          config.email,
          config.password,
          checkpoint(akros),
        ),
        (session) => session.signOut.pipe(Effect.ignore),
      );
      const tenant = yield* tenantSession(akros, origin, config.email, config.password);
      const result = yield* importListings(owners(tenant, company, apply, akros), products, seed.categories, overrides);
      const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(AkrosManifestSchema))(result.manifest);
      yield* fs.writeFileString(manifest, encoded);
      yield* Console.log({ ...result.report, manifest });
      for (const issue of result.manifest.unresolved) {
        yield* Console.log(issue);
      }
      if (apply && !result.report.cutoverReady) {
        return yield* fail('Resolved listings saved. Unresolved listings still block cutover.');
      }
      return yield* Effect.void;
    }).pipe(
      Effect.scoped,
      Effect.tapError((problem) =>
        Console.error(
          Schema.is(ImportError)(problem)
            ? problem.reason
            : `AKROS import stopped (${problem._tag}). Credentials and response bodies withheld.`,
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
