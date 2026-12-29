import { HttpApi } from 'effect/http-api';
import { Hex } from 'effect/encoding';
import { commerceOrderManifest } from '../../vertical.manifest.ts';
import {
  DirectSubmissionApi,
  directSubmissionOperation,
} from '@app/commerce-cart-finalization-contracts/direct-submission';
import {
  makeApplicationCompositionSnapshotFixture,
  makeModuleContractFixture,
} from '@app/core-runtime/testing/module-contract';
import { Digest } from 'effect/crypto';
import { commerceOrderRegistration } from '../../vertical.registration.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import {
  applicationCompositionContentRevision,
  defineTenantModuleEntrypoint,
  ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY,
  canonicalOntosPublicApiKey,
  extractVerticalRuntimeSafeDescriptors,
  OntosModuleDeploymentContractSchema,
  validateActiveApplicationCompositionSnapshot,
} from '@app/core-runtime';
import { Array as EffectArray, Effect, Schema } from 'effect';

export class OrderDrainSetupFailed extends Schema.TaggedError<OrderDrainSetupFailed>()('OrderDrainSetupFailed', {
  reason: Schema.String,
}) {}

const metadataDigest = Effect.fn('OrderFinalizationDrainTests.metadataDigest')(function* metadataDigest(
  document: string,
) {
  const crypto = yield* Digest.Digest;
  return Hex.encode(new Uint8Array(yield* crypto.digest(Digest.sha256, new TextEncoder().encode(document))));
});
const compareOperationKeys = (left: string, right: string): -1 | 0 | 1 => {
  const compared = left.localeCompare(right);
  if (compared < 0) {
    return -1;
  }
  if (compared > 0) {
    return 1;
  }
  return 0;
};

const cartAppId = 'commerce-cart';
const cartContract = () => {
  const { entrypointKey, moduleId, schemaVersion } = directSubmissionOperation.provider;
  const base = makeModuleContractFixture({ appId: cartAppId, buildMarker: ultramodernApiMarker.buildMarker, moduleId });
  const apiKey = canonicalOntosPublicApiKey(moduleId, 'direct-submission');
  const group = DirectSubmissionApi.groups.directSubmission;
  const operationKey = `${group.identifier}.${group.endpoints.execute.identifier}`;
  const entrypoint = defineTenantModuleEntrypoint({
    access: directSubmissionOperation.kind,
    authorization: { kind: 'protected' },
    entrypointKey,
    moduleKey: moduleId,
    role: 'api',
  });
  return Schema.decodeUnknownEffect(OntosModuleDeploymentContractSchema)({
    ...base,
    manifest: {
      ...base.manifest,
      publicSurface: {
        ...base.manifest.publicSurface,
        api: [{ key: apiKey, operationKeys: [operationKey] }],
        operationContracts: [{ apiKey, entrypoint, operationKey, schemaVersion }],
      },
    },
  });
};

/** Full controlled SOURCE owner metadata, independent of any packaged receiver claim. */
export const makeOrderSnapshot = Effect.fn('OrderFinalizationDrainTests.sourceSnapshot')(function* sourceSnapshot() {
  const snapshot = yield* makeApplicationCompositionSnapshotFixture(
    [cartAppId, ultramodernApiMarker.appId],
    ultramodernApiMarker.buildMarker,
  );
  const owner = yield* Effect.try({
    catch: () => new OrderDrainSetupFailed({ reason: 'The genuine Order owner registration is unavailable' }),
    try: () => extractVerticalRuntimeSafeDescriptors(commerceOrderRegistration),
  });
  const manifest = commerceOrderManifest;
  const events = yield* Effect.all(
    manifest.publicSurface.events.map((event) =>
      Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(
        Schema.toJsonSchemaDocument(event.payloadSchema),
      ).pipe(
        Effect.flatMap((document) => metadataDigest(`${document}\n`)),
        Effect.map((payloadContract) => ({
          key: event.key,
          owningModuleId: event.owningModuleId,
          payloadContract,
          referencesResourceTypes: event.referencesResourceTypes,
          tense: event.tense,
          visibility: event.visibility,
        })),
      ),
    ),
  );
  const apis = yield* Effect.forEach(Object.entries(manifest.publicSurface.api), ([key, api]) => {
    if (!HttpApi.isHttpApi(api)) {
      return Effect.fail(new OrderDrainSetupFailed({ reason: 'The actual Order owner API is not an HttpApi' }));
    }
    return Effect.succeed({
      key: canonicalOntosPublicApiKey(owner.moduleId, key),
      operationKeys: EffectArray.sort(
        Object.values(api.groups).flatMap((group) =>
          Object.values(group.endpoints).map((endpoint) =>
            group.topLevel ? endpoint.identifier : `${group.identifier}.${endpoint.identifier}`,
          ),
        ),
        compareOperationKeys,
      ),
    });
  });
  const authoredManifest = {
    activation: manifest.activation,
    module: manifest.module,
    originatorActions: manifest.originatorActions,
    publicSurface: {
      actions: owner.actions,
      api: apis,
      businessPermissions: manifest.publicSurface.businessPermissions ?? [],
      components: Object.values(manifest.publicSurface.components),
      events,
      operationContracts: owner.operationContracts,
      reports: manifest.publicSurface.reports,
      resourceTypes: manifest.publicSurface.resourceTypes,
      search: manifest.publicSurface.search,
      shellContributions: owner.shellContributions,
    },
  };
  if (owner.requirements !== undefined) {
    Object.assign(authoredManifest, { requirements: owner.requirements });
  }
  const order = yield* Schema.decodeUnknownEffect(OntosModuleDeploymentContractSchema, {
    onExcessProperty: 'error',
  })({
    deployment: { appId: ultramodernApiMarker.appId, buildMarker: ultramodernApiMarker.buildMarker },
    manifest: authoredManifest,
    runtime: { outboxSubscriptions: owner.outboxSubscriptions },
    schemaVersion: '2',
  });
  const cart = yield* cartContract();
  const project = Effect.fnUntraced(function* project(module: (typeof snapshot.composition.modules)[number]) {
    const contract = module.deployment.appId === cartAppId ? cart : order;
    const {
      module: { id },
      publicSurface,
      requirements,
    } = contract.manifest;
    const contractDocument = yield* Schema.encodeEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema))(
      contract,
    );
    const sha256 = yield* metadataDigest(contractDocument);
    return {
      ...module,
      allowedContributions: Object.values(publicSurface.shellContributions).flatMap((items) =>
        items.map(({ contributionKey }) => contributionKey),
      ),
      contract: { ...module.contract, sha256 },
      contractDocument,
      dependencies: EffectArray.sort(
        (requirements?.intrinsic ?? []).map(({ moduleId }) => moduleId),
        compareOperationKeys,
      ),
      deployment: contract.deployment,
      moduleId: id,
      publicContract: { id, sha256, version: contract.schemaVersion },
      requiredCoreCapabilities: requirements?.coreCapabilities ?? [],
    };
  });
  const modules = yield* Effect.all(snapshot.composition.modules.map((module) => project(module)));
  const composition = {
    ...snapshot.composition,
    modules,
    shell: {
      ...snapshot.composition.shell,
      coreCapabilities: [ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY],
    },
  };
  const revision = yield* applicationCompositionContentRevision(composition);
  return yield* validateActiveApplicationCompositionSnapshot({
    ...snapshot,
    composition: { ...composition, revision },
  });
});
