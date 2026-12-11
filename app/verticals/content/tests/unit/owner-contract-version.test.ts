import { defineTenantModuleEntrypoint, OntosModuleDeploymentContractSchema } from '@app/core-runtime';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { currentStorefrontApplicationOperation } from '@app/storefront-registry-contracts/current-storefront-application';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { withModuleOperationExecution } from '../../../../packages/core-runtime/src/modules/module-operation-execution.ts';
import {
  getVerticalRuntimeActions,
  getVerticalRuntimeReads,
} from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';
import { requireModuleOperation } from '../../../../packages/core-runtime/src/modules/module-operation-requirement.ts';
import { makeInstalledCatalogFixture } from '../../../../packages/core-runtime/tests/support/installed-catalog.ts';
import { contentManifest } from '../../vertical.manifest.ts';
import { contentRegistration } from '../../vertical.registration.ts';

/*
 * DOWN-03-C08, contract versions. Every Content operation that asks Storefront Registry requires one exact version of
 * its published Current read. These are Content's real declarations and registrations and the version the Registry's
 * public contract states, judged by Core's own requirement check over a composition that publishes the read.
 */

const { provider } = currentStorefrontApplicationOperation;
const decodeContract = Schema.decodeUnknownSync(OntosModuleDeploymentContractSchema);
const manifest = contentManifest;
const consumer = decodeContract({
  ...makeModuleContractFixture({ appId: 'content', moduleId: manifest.module.id }),
  manifest: {
    ...makeModuleContractFixture({ appId: 'content', moduleId: manifest.module.id }).manifest,
    requirements: manifest.requirements,
  },
});

/** The installed composition with the Registry publishing its Current read at `schemaVersion`. */
const composedWith = (schemaVersion: string) => {
  const base = makeModuleContractFixture({ appId: 'storefront-registry', moduleId: provider.moduleId });
  const apiKey = `${provider.moduleId}.public`;
  return makeInstalledCatalogFixture(
    consumer,
    decodeContract({
      ...base,
      manifest: {
        ...base.manifest,
        publicSurface: {
          ...base.manifest.publicSurface,
          api: [{ key: apiKey, operationKeys: ['execute'] }],
          operationContracts: [
            {
              apiKey,
              entrypoint: defineTenantModuleEntrypoint({
                access: 'read',
                authorization: { kind: 'protected' },
                entrypointKey: provider.entrypointKey,
                moduleKey: provider.moduleId,
                role: 'api',
              }),
              operationKey: 'execute',
              schemaVersion,
            },
          ],
        },
      },
    }),
  );
};

const registryRequirements = (manifest.requirements?.operations ?? []).filter(
  (requirement) => requirement.provider.moduleId === provider.moduleId,
);
const registrations = [
  ...getVerticalRuntimeActions(contentRegistration),
  ...getVerticalRuntimeReads(contentRegistration),
];

/** Core's answer for each of those operations: `SATISFIED`, or the code it refuses with. */
const judged = (schemaVersion: string) =>
  Effect.all(
    registryRequirements.map(({ entrypointKey, key }) => {
      const registration = registrations.find(
        ({ descriptor }) => descriptor.entrypoint.entrypointKey === entrypointKey,
      );
      return registration === undefined
        ? Effect.die(`${key} names no registered Content operation`)
        : withModuleOperationExecution(
            {
              loadCatalog: Effect.succeed(composedWith(schemaVersion)),
              ownerRegistration: contentRegistration,
              phase: 'execution',
              registration,
              revision: 'a'.repeat(64),
              scope: { tenantId: 'trusted-tenant' },
            },
            requireModuleOperation(key),
          ).pipe(
            Effect.match({
              onFailure: ({ code }) => [entrypointKey, code],
              onSuccess: () => [entrypointKey, 'SATISFIED'],
            }),
          );
    }),
  );

const askingOperations = [
  'commerce.content.api.content-changes',
  'commerce.content.api.content-media-current',
  'commerce.content.api.published-content',
  'commerce.content.api.published-content-set',
  'commerce.content.change-selection',
];

describe('the Storefront Registry contract version Content requires', () => {
  it.effect('is met for every operation that asks, at the version the Registry publishes', () =>
    Effect.gen(function* published() {
      const answers = yield* judged(provider.schemaVersion);

      expect(
        answers.map(([entrypointKey]) => String(entrypointKey)).toSorted((left, right) => left.localeCompare(right)),
      ).toEqual(askingOperations);
      expect(answers.map(([, answer]) => answer)).toEqual(askingOperations.map(() => 'SATISFIED'));
    }),
  );

  it.effect('is refused as unsatisfied for every one of them at any other version', () =>
    Effect.gen(function* incompatible() {
      const answers = yield* judged(`${provider.schemaVersion}-next`);

      expect(answers.map(([, answer]) => answer)).toEqual(
        askingOperations.map(() => 'module_operation_requirement_unsatisfied'),
      );
    }),
  );
});
