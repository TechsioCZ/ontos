import type { OperationalScope } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { admitsAssortmentClassification } from '../../src/api/assortment-product-classification-batch-v1.read.ts';

const uuid = (prefix: string) => `${prefix}-0000-4000-8000-000000000000`;
const principalId = uuid('c2000000');
const ownerReads = 'commerce.channel-publication.owner-reads';
const jobKey = 'commerce.channel-publication.revision-builder';

const systemScope: OperationalScope = {
  authContextRef: `job:${jobKey}:run:${uuid('c3000000')}`,
  authMethod: 'system',
  correlationId: 'classification-batch-admission',
  principalId,
  tenantId: uuid('c1000000'),
};

/** The claim Core gives the call Assortment relays for the builder's delivery. */
const workloadScope = (claim: { readonly sourceAppId?: string; readonly workloadKey?: string } = {}) =>
  trustVerifiedGatewayPrincipalContext(
    systemScope,
    'a'.repeat(64),
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: uuid('c4000000'),
      bindingIncarnation: uuid('c5000000'),
      declarationKey: 'commerce.catalog.assortment-product-classification-batch-v1.read',
      entrypointKey: 'commerce.catalog.api.assortment-product-classification-batch-v1',
      jobKey,
      legalEntityScope: 'forbidden',
      originalOwnerBindingIncarnation: uuid('c6000000'),
      originalPrincipalId: principalId,
      originalWorkloadBindingIncarnation: uuid('c7000000'),
      originalWorkloadKey: ownerReads,
      runReference: uuid('c3000000'),
      schemaVersion: '1',
      sourceAppId: 'assortment',
      sourceBuildMarker: 'test-build',
      sourceMode: 'worker',
      workloadKey: ownerReads,
      ...claim,
    }),
  );

/** An API key's context names its binding, without which no verified provenance can be read back from it. */
const keyScope: OperationalScope = {
  ...systemScope,
  authBindingId: uuid('c8000000'),
  authContextRef: 'integration-key',
  authMethod: 'api_key',
};

const relayed = (appId: string) =>
  trustVerifiedGatewayPrincipalContext(keyScope, 'a'.repeat(64), undefined, {
    appId,
    buildMarker: `${appId}-build`,
    principalId,
  });

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('admits a person, Assortment’s relay and the builder’s delivery, and no key on its own', () =>
    Effect.gen(function* classificationAdmission() {
      expect(admitsAssortmentClassification({ ...systemScope, authMethod: 'session' })).toBe(true);
      // the storefront client, relayed by Assortment
      expect(admitsAssortmentClassification(relayed('assortment'))).toBe(true);
      expect(admitsAssortmentClassification(workloadScope())).toBe(true);
      for (const refused of [
        // the publication integration's key with no delivery
        keyScope,
        relayed('commerce-search'),
        workloadScope({ workloadKey: 'commerce.search.catalog-projection' }),
        workloadScope({ sourceAppId: 'commerce-search' }),
      ]) {
        expect(admitsAssortmentClassification(refused)).toBe(false);
      }
      yield* Effect.void;
    }),
  );
});
