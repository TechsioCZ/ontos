import { sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import {
  canonicalizeApplicationComposition,
  canonicalOntosPublicApiKey,
  extractVerticalRuntimeSafeDescriptors,
  OntosModuleDeploymentContractSchema,
  validateActiveApplicationCompositionSnapshot,
} from '@app/core-runtime';
import { makeCoreDatabase, DATABASE_POOLS } from '@app/core-runtime/db/client';
import { makeOwnerApplicationCompositionFixture } from '@app/core-runtime/testing/module-contract';
import {
  GATEWAY_ASSERTION_TTL_SECONDS,
  GatewayContextProtectedHeaderSchema,
  GatewayContextV4ClaimsSchema,
  WORKLOAD_GATEWAY_ASSERTION_VERSION,
} from '@app/shared-contracts';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { sql } from 'drizzle-orm';
import { Array as EffectArray, DateTime, Effect, Order, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Hex } from 'effect/encoding';
import { HttpApi } from 'effect/http-api';
import { inventoryManifest } from '../../vertical.manifest.ts';
import { inventoryRegistration } from '../../vertical.registration.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { importSourceAssertionAction } from '../../src/actions/import-source-assertion.action.ts';

class InventorySourceCompositionFixtureUnavailable extends Schema.TaggedError<InventorySourceCompositionFixtureUnavailable>()(
  'InventorySourceCompositionFixtureUnavailable',
  { reason: Schema.String },
) {}
const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new InventorySourceCompositionFixtureUnavailable({
      reason: 'The actual Inventory source fixture contract is unavailable',
    }),
    'cause',
    { value: cause },
  );
const digest = (content: string) => Hex.encode(sha256(utf8ToBytes(content)));
const encodeSourceHeader = Schema.encodeSync(Schema.fromJsonString(GatewayContextProtectedHeaderSchema));
const encodeSourceClaims = Schema.encodeSync(Schema.fromJsonString(GatewayContextV4ClaimsSchema));

/** Derive the actual owner descriptors; only hosting placement is an internal test fixture. */
export const sourceImportCompositionFixture = Effect.gen(function* sourceImportCompositionFixture() {
  // Start with the native Shell's dependency enforcement, then publish the full API and event contracts below.
  const { snapshot: base } = yield* makeOwnerApplicationCompositionFixture({
    appId: ultramodernApiMarker.appId,
    buildMarker: ultramodernApiMarker.buildMarker,
    ownerRegistration: inventoryRegistration,
  });
  const owner = yield* Effect.try({
    catch: unavailable,
    try: () => extractVerticalRuntimeSafeDescriptors(inventoryRegistration),
  });
  const manifest = inventoryManifest;
  const api = yield* Effect.forEach(
    Object.entries(manifest.publicSurface.api),
    ([key, value]) => {
      if (!HttpApi.isHttpApi(value)) {
        return Effect.fail(unavailable('The Inventory API is not an HttpApi'));
      }
      return Effect.succeed({
        key: canonicalOntosPublicApiKey(owner.moduleId, key),
        operationKeys: EffectArray.sort(
          Object.values(value.groups).flatMap((group) =>
            Object.values(group.endpoints).map((endpoint) =>
              group.topLevel ? endpoint.identifier : `${group.identifier}.${endpoint.identifier}`,
            ),
          ),
          Order.String,
        ),
      });
    },
    { concurrency: 1 },
  );
  const events = yield* Effect.forEach(
    manifest.publicSurface.events,
    (event) =>
      Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(
        Schema.toJsonSchemaDocument(event.payloadSchema),
      ).pipe(
        Effect.map((document) => ({
          key: event.key,
          owningModuleId: event.owningModuleId,
          payloadContract: digest(`${document}\n`),
          referencesResourceTypes: event.referencesResourceTypes,
          tense: event.tense,
          visibility: event.visibility,
        })),
      ),
    { concurrency: 1 },
  );
  const authoredManifest = {
    activation: manifest.activation,
    module: manifest.module,
    originatorActions: manifest.originatorActions ?? [],
    publicSurface: {
      actions: owner.actions,
      api,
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
  const contract = yield* Schema.decodeUnknownEffect(OntosModuleDeploymentContractSchema)({
    deployment: { appId: ultramodernApiMarker.appId, buildMarker: ultramodernApiMarker.buildMarker },
    manifest: authoredManifest,
    runtime: { outboxSubscriptions: owner.outboxSubscriptions },
    schemaVersion: '2',
  });
  const contractDocument = yield* Schema.encodeEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema))(
    contract,
  );
  const contractDigest = digest(contractDocument);
  const composition = {
    ...base.composition,
    modules: base.composition.modules.map((module) => ({
      ...module,
      allowedContributions: Object.values(owner.shellContributions).flatMap((items) =>
        items.map(({ contributionKey }) => contributionKey),
      ),
      contract: { ...module.contract, sha256: contractDigest },
      contractDocument,
      dependencies: (owner.requirements?.intrinsic ?? []).map(({ moduleId }) => moduleId),
      deployment: contract.deployment,
      moduleId: owner.moduleId,
      publicContract: { id: owner.moduleId, sha256: contractDigest, version: contract.schemaVersion },
      requiredCoreCapabilities: owner.requirements?.coreCapabilities ?? [],
    })),
    revision: '0'.repeat(64),
  };
  return yield* validateActiveApplicationCompositionSnapshot({
    ...base,
    composition: { ...composition, revision: digest(canonicalizeApplicationComposition(composition)) },
  });
});

/** A signed source assertion for the Inventory receiver fixture. This is not a test of Shell issuance. */
export const sourceImportGatewayFixture = Effect.fn('InventorySourceImportTest.gateway')(function* gateway(input: {
  readonly admin: Parameters<typeof makeCoreDatabase>[0];
  readonly composition: Effect.Success<typeof sourceImportCompositionFixture>;
  readonly kid: string;
  readonly originalPrincipalId: string;
  readonly signingKey: KeyObject;
  readonly tenantId: string;
  readonly tokenIssuer: string;
}) {
  const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
  const principalId = yield* nextId;
  const admissionInvocationId = yield* nextId;
  const bindingIncarnation = yield* nextId;
  const originalOwnerBindingIncarnation = yield* nextId;
  const originalWorkloadBindingIncarnation = yield* nextId;
  const jobKey = 'integration.symmy.execute-symmy-job';
  const principal = {
    authContextRef: `job:${jobKey}:run:${admissionInvocationId}`,
    authMethod: 'system' as const,
    principalId,
    tenantId: input.tenantId,
  };
  const database = yield* makeCoreDatabase(input.admin, DATABASE_POOLS.operator);
  // These suites model the upstream source using a local signer and the existing fixture gate.
  // Keep Core's real receiver verification and transaction-time source fence in the execution path.
  yield* database.executor.transaction((transaction) =>
    transaction
      .execute(
        sql`insert into core.principals (tenant_id, principal_id, display_name, kind, status,system_workload_key)
      values (${input.tenantId}::uuid, ${principalId}::uuid, 'Inventory fixture source executor', 'system', 'active',${jobKey})`,
        'objects',
      )
      .pipe(
        Effect.andThen(
          transaction.execute(
            sql`insert into core.source_execution_fences (tenant_id, admission_invocation_id, state)
        values (${input.tenantId}::uuid, ${admissionInvocationId}::uuid, 'open')`,
            'objects',
          ),
        ),
      ),
  );
  const { descriptor } = importSourceAssertionAction;
  const { revision, shell } = input.composition.composition;
  const now = Math.floor(DateTime.toEpochMillis(input.composition.observedAt) / 1000);
  const authorization = Effect.fn('InventorySourceImportTest.sourceAuthorization')(function* authorization() {
    const header = Buffer.from(encodeSourceHeader({ alg: 'EdDSA', kid: input.kid, typ: 'JWT' })).toString('base64url');
    const claims = yield* Schema.decodeUnknownEffect(GatewayContextV4ClaimsSchema)({
      aud: 'inventory',
      compositionRevision: revision,
      exp: now + GATEWAY_ASSERTION_TTL_SECONDS,
      iat: now,
      iss: input.tokenIssuer,
      jti: yield* nextId,
      principal,
      sub: principalId,
      targetBuildMarker: ultramodernApiMarker.buildMarker,
      ver: WORKLOAD_GATEWAY_ASSERTION_VERSION,
      workload: {
        admissionInvocationId,
        bindingIncarnation,
        declarationKey: descriptor.accessDeclaration?.key,
        entrypointKey: descriptor.actionKey,
        jobKey,
        legalEntityScope: descriptor.legalEntityScope,
        originalOwnerBindingIncarnation,
        originalPrincipalId: input.originalPrincipalId,
        originalWorkloadBindingIncarnation,
        originalWorkloadKey: 'integration.symmy.source-ingress',
        runReference: admissionInvocationId,
        schemaVersion: descriptor.schemaVersion,
        sourceAppId: shell.deployment.appId,
        sourceBuildMarker: shell.deployment.buildMarker,
        sourceMode: 'admission',
        workloadKey: descriptor.accessWorkload?.workloads[0],
      },
    });
    const payload = Buffer.from(encodeSourceClaims(claims)).toString('base64url');
    const content = `${header}.${payload}`;
    return `Bearer ${content}.${sign(null, Buffer.from(content), input.signingKey).toString('base64url')}`;
  });
  return { authorization, principal };
});
