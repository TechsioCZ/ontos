#!/usr/bin/env node
import { isDeepStrictEqual } from 'node:util';
import { NodeServices } from '@effect/platform-node';
import { Config, Console, DateTime, Effect, Exit, FileSystem, Layer, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient } from 'effect/http';
import { AkrosManifestSchema } from '../akros-catalog-import/manifest.mts';
import { operatorSession, SetupFailure } from '../inventory-sharing-setup/operator.mts';
import { resolveStorefrontApplicationId } from '../inventory-sharing-setup/storefront.mts';
import { StorefrontApplicationIdentitySchema } from '../../packages/storefront-url-contracts/src/identity.ts';
import { GovernDiscoveryAuthorityResultSchema } from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { executeGovernDiscoveryAuthorityWithAuthorization } from '../../verticals/catalog/src/api/govern-discovery-authority-action-client.ts';
import { failure, planCatalog, PublicationFailure, validateManifest } from './plan.mts';
import type { Step } from './plan.mts';
import { owners, snapshot } from './owners.mts';
import { applyRegistry, planRegistry, readRegistry } from './registry.mts';

const report = (steps: Readonly<Record<string, Step>>) =>
  Effect.forEach(
    Object.entries(steps),
    ([name, details]) => Console.log({ step: name, ...details, reasons: Object.fromEntries(details.reasons) }),
    { discard: true },
  );
const cli = Command.make(
  'akros-publication-setup',
  {
    apply: Flag.Boolean('apply').pipe(Flag.withDefault(false)),
    catalogLocale: Flag.String('catalog-locale').pipe(Flag.withDefault('cs')),
    clientPrincipalId: Flag.String('client-principal-id'),
    effectiveFrom: Flag.String('effective-from').pipe(
      Flag.withDescription('Approved ISO instant (UTC). Reuse it for retries.'),
    ),
    host: Flag.String('host'),
    language: Flag.String('language').pipe(Flag.withDefault('cs')),
    manifest: Flag.String('manifest').pipe(Flag.withDefault('akros-listing-manifest.json')),
    marketId: Flag.String('market-id'),
    productAddresses: Flag.Boolean('product-addresses').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Only for shops with a one-to-one Product URL per listing, not AKROS groups'),
    ),
    shellOrigin: Flag.String('shell-origin'),
    storefrontAppId: Flag.String('storefront-app-id'),
  },
  (args) =>
    Effect.gen(function* setup() {
      const fs = yield* FileSystem.FileSystem;
      const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(AkrosManifestSchema))(
        yield* fs.readFileString(args.manifest),
      );
      yield* validateManifest(manifest, args.apply);
      const effective = yield* Schema.decodeUnknownEffect(Schema.DateTimeUtcFromString)(args.effectiveFrom);
      if (DateTime.isGreaterThan(effective, yield* DateTime.now)) {
        return yield* failure('Approval must already be in force');
      }
      const { legalEntityId: sellerId, tenantId } = manifest;
      const target = { ...args, sellerId, tenantId };
      const issue = yield* operatorSession(target);
      const storefrontApplicationId = yield* resolveStorefrontApplicationId(target, issue);
      const application = yield* Schema.decodeUnknownEffect(StorefrontApplicationIdentitySchema)({
        storefrontAppId: args.storefrontAppId,
        storefrontApplicationId,
        tenantId,
      });
      const owner = owners(issue, tenantId);
      const catalog = snapshot(manifest, args, issue).pipe(
        Effect.flatMap((current) => planCatalog(manifest, args, current)),
      );
      yield* Console.log({
        application,
        language: args.language,
        locale: args.catalogLocale,
        mode: args.apply ? 'apply' : 'dry-run',
        sellerId,
        tenantId,
      });
      const before = yield* catalog;
      yield* report(before.steps);
      if (before.steps.members.alreadySet === 0) {
        return yield* failure('No publishable members; check import, lifecycle and exact localized Product names');
      }
      const publicationReader = yield* Config.Redacted('ONTOS_PUBLICATION_READER_API_KEY').pipe(
        Effect.mapError(() =>
          failure('Set ONTOS_PUBLICATION_READER_API_KEY to the dedicated Registry reader credential'),
        ),
      );
      const registry = readRegistry(owner, application, publicationReader);
      const routing = yield* planRegistry(application, target, before.addresses, registry);
      yield* report(routing.steps);
      if (!args.apply) {
        return yield* Effect.void;
      }
      for (const payload of before.batches) {
        const result = yield* owner.write(
          'discovery',
          payload,
          executeGovernDiscoveryAuthorityWithAuthorization,
          GovernDiscoveryAuthorityResultSchema,
        );
        if (
          result.changes.length !== payload.changes.length ||
          result.changes.some((change, index) => change.revision !== 1 || change.kind !== payload.changes[index]?.kind)
        ) {
          return yield* failure('Unexpected Catalog decision receipt');
        }
      }
      const after = yield* catalog;
      if (
        after.batches.length > 0 ||
        !isDeepStrictEqual(before.readyVariants, after.readyVariants) ||
        !isDeepStrictEqual(before.addresses, after.addresses)
      ) {
        return yield* failure('Catalog no longer matches the plan. Check current decisions and listing membership.');
      }
      const created = yield* applyRegistry(routing, owner);
      const verified = yield* planRegistry(application, target, after.addresses, registry);
      yield* Console.log({
        addresses: verified.steps.addresses.alreadySet,
        catalogBatches: before.batches.length,
        client: created ? 'registered' : 'already set',
      });
      if (
        verified.claim !== undefined ||
        verified.languages.length > 0 ||
        verified.addresses.length > 0 ||
        Object.values({ ...after.steps, ...verified.steps }).some((row) => row.blocked > 0)
      ) {
        return yield* failure('Publication incomplete; review blocked selections and repeat the dry run');
      }
      return yield* Effect.void;
    }).pipe(
      Effect.tapError((cause) =>
        Console.error(
          Schema.is(PublicationFailure)(cause) || Schema.is(SetupFailure)(cause)
            ? cause.reason
            : 'Invalid publication input or unreadable manifest; response bodies and credentials withheld.',
        ),
      ),
    ),
).pipe(
  Command.withDescription(`Review the applied listing manifest against current owner facts. Dry run unless --apply. Requires an existing ACTIVE B2C app, Market association and enrolled Storefront Client principal.
ONTOS_OPERATOR_API_KEY run permissions (seller): commerce.storefront-registry.storefront-application.list, commerce.market-catalog.market-catalog.read.
Tenant reads: commerce.catalog.listing-group-state.read, commerce.catalog.listing-groups.read, commerce.catalog.product-page.read, commerce.catalog.product-category.list.
Tenant Actions (--apply): commerce.catalog.discovery-authority.govern, commerce.storefront-registry.storefront-client-binding.register, commerce.storefront-registry.storefront-host.claim, commerce.storefront-registry.storefront-language.change, commerce.storefront-registry.storefront-address.change.
ONTOS_PUBLICATION_READER_API_KEY: commerce.storefront-registry.address-reader workload and current PUBLICATION reader grant for this exact application (storefront-addresses Read only).
Missing projections are create-only candidates; existing decisions, disabled routes, and path reservations are never overwritten. Up to 100 serial Actions per invocation; repeat the dry run after a partial apply.`),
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
