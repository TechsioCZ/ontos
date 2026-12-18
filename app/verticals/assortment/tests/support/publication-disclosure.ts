import type { OperationalScope } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { Schema } from 'effect';

const uuid = (prefix: string) => `${prefix}-0000-4000-8000-000000000000`;
const principalId = uuid('c2000000');
const ownerReads = 'commerce.channel-publication.owner-reads';
const jobKey = 'commerce.channel-publication.revision-builder';

export const publicationSystemScope = (tenantId: string): OperationalScope => ({
  authContextRef: `job:${jobKey}:run:${uuid('c3000000')}`,
  authMethod: 'system',
  correlationId: 'publication-disclosure',
  principalId,
  tenantId,
});

/** The scope Core builds for Channel Publication's enrolled builder; `claim` states who else asks in its place. */
export const publicationWorkloadScope = (
  tenantId: string,
  claim: { readonly sourceAppId?: string; readonly sourceMode?: string; readonly workloadKey?: string } = {},
) =>
  trustVerifiedGatewayPrincipalContext(
    publicationSystemScope(tenantId),
    'a'.repeat(64),
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: uuid('c4000000'),
      bindingIncarnation: uuid('c5000000'),
      declarationKey: 'commerce.assortment.publication-disclosure.read',
      entrypointKey: 'commerce.assortment.api.publication-disclosure',
      jobKey,
      legalEntityScope: 'forbidden',
      originalOwnerBindingIncarnation: uuid('c6000000'),
      originalPrincipalId: principalId,
      originalWorkloadBindingIncarnation: uuid('c7000000'),
      originalWorkloadKey: ownerReads,
      runReference: uuid('c3000000'),
      schemaVersion: '1',
      sourceAppId: 'channel-publication',
      sourceBuildMarker: 'test-build',
      sourceMode: 'worker',
      workerKey: 'commerce.channel-publication.build-revision',
      workloadKey: ownerReads,
      ...claim,
    }),
  );
