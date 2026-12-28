import { ReadHandlerUnavailable, ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { RequestExecutionSchema } from '@app/core-runtime/sdk';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { ConfigProvider, DateTime, Effect, Option, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient, HttpClient, HttpClientResponse } from 'effect/http';

import { runCatalogDocumentDisclosure } from '../../src/api/catalog-document-disclosure.read.ts';
import {
  CatalogDocumentAssetCheck,
  CatalogDocumentBytesUnavailable,
  checkCatalogDocumentAsset,
} from '../../src/integrations/core-media-document-bytes.ts';
import type {
  CatalogDocumentAssignment,
  CatalogDocumentDisclosureReads,
} from '../../src/persistence/catalog-document-reads.ts';
import { CatalogDocumentDisclosureRequestSchema } from '@app/catalog-customer-product-contracts/catalog-document-disclosure';

/**
 * [#1791] Who may ask Catalog about one of its documents and what it answers, over the labelled stand-in of its own
 * assignment table. The same decision over the real table is proven by Communications'
 * `catalog-document-owner.test.ts`.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const documentId = '22222222-2222-4222-8222-222222222222';
const assetId = '33333333-3333-4333-8333-333333333333';
const id = '44444444-4444-4444-8444-444444444444';

const recipientRef = { moduleId: 'party.registry', resourceId: 'contact-1', resourceType: 'party.registry.contact' };
const requestFor = (documentTenant = tenantId, recipientTenant = tenantId) =>
  Schema.decodeUnknownSync(CatalogDocumentDisclosureRequestSchema)({
    attemptId: 'attempt-1',
    documentRef: {
      moduleId: 'commerce.catalog',
      resourceId: documentId,
      resourceType: 'commerce.catalog.document-assignment',
      tenantId: documentTenant,
    },
    recipientRef: { ...recipientRef, tenantId: recipientTenant },
  });

const handoff = {
  admissionInvocationId: id,
  bindingIncarnation: id,
  declarationKey: 'commerce.catalog.catalog-document-disclosure.read',
  entrypointKey: 'commerce.catalog.api.catalog-document-disclosure',
  jobKey: 'internal-1791-communications',
  legalEntityScope: 'optional',
  originalOwnerBindingIncarnation: id,
  originalPrincipalId: id,
  originalWorkloadBindingIncarnation: id,
  originalWorkloadKey: 'communications.core.request-source',
  runReference: id,
  schemaVersion: '2',
  sourceAppId: 'communications',
  sourceBuildMarker: 'internal-test-source',
  sourceMode: 'worker',
  workerKey: 'communications.core.prepare-message-handoff',
  workloadKey: 'commerce.catalog.communications-document-disclosure',
};

const scopeOf = (workload: typeof handoff | undefined) =>
  Effect.gen(function* scope() {
    const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authContextRef: 'job:internal-1791-communications:run:1',
      authMethod: 'system',
      principalId: id,
      tenantId,
    });
    const named = { ...principal, correlationId: 'catalog-document-disclosure-read' };
    return workload === undefined
      ? named
      : trustVerifiedGatewayPrincipalContext(
          named,
          'a'.repeat(64),
          { assertion: Redacted.make('test-only-redeemed-token'), audience: 'catalog' },
          undefined,
          yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)(workload),
        );
  });

const assignment: CatalogDocumentAssignment = {
  ownerModuleId: 'core.media',
  ownerResourceId: assetId,
  ownerResourceType: 'core.media.asset',
  ownerTenantId: tenantId,
  resourceKind: 'DOCUMENT',
  state: 'ACTIVE',
};

const ask = (options: {
  /** Core Media's answer about the asset: readable by default; `silent` is no answer, `unconfirmed` its 503. */
  readonly asset?: 'readable' | 'silent' | 'unavailable' | 'unconfirmed';
  readonly assignment?: CatalogDocumentAssignment | undefined;
  readonly base?: string | undefined;
  /** Collects the (document, asset) pairs Core Media was asked about. */
  readonly checked?: (readonly [string, string])[];
  readonly request?: ReturnType<typeof requestFor>;
  readonly workload?: typeof handoff | undefined;
}) => {
  const asked: string[] = [];
  const checked = options.checked ?? [];
  const services: CatalogDocumentDisclosureReads = {
    assignment: (requested) => {
      asked.push(requested);
      return Effect.succeed(Option.fromNullishOr('assignment' in options ? options.assignment : assignment));
    },
  };
  const base = 'base' in options ? options.base : 'https://shell.example.test/api/';
  return scopeOf('workload' in options ? options.workload : handoff).pipe(
    Effect.flatMap((scope) => {
      const standIn = makeExecutionStandIn(
        {},
        { answers: {}, operationAt: DateTime.makeUnsafe('2026-12-10T00:00:00.000Z'), services: () => services },
      );
      return runCatalogDocumentDisclosure(options.request ?? requestFor(), {
        access: {},
        call: standIn.call,
        execution: {
          compositionRevision: 'composition-revision-1',
          identity: RequestExecutionSchema.make({ via: 'person' }),
          operationKey: 'commerce.catalog.api.catalog-document-disclosure',
          owningModuleKey: 'commerce.catalog',
        },
        readKey: 'commerce.catalog.api.catalog-document-disclosure',
        scope,
        transaction: standIn.transaction,
      });
    }),
    Effect.provideService(CatalogDocumentAssetCheck, ({ documentRef, mediaAssetRef }) => {
      checked.push([documentRef.resourceId, mediaAssetRef.resourceId]);
      if (options.asset === 'unconfirmed') {
        return Effect.fail(new CatalogDocumentBytesUnavailable({ reason: 'REFUSED', status: 503 }));
      }
      return options.asset === 'silent'
        ? Effect.fail(new CatalogDocumentBytesUnavailable({ reason: 'UNREACHABLE' }))
        : Effect.succeed(options.asset !== 'unavailable');
    }),
    Effect.map(({ result }) => ({ asked, result })),
    // the production check would use this client; the check above is a stand-in, so nothing is ever sent
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(base === undefined ? {} : { ONTOS_DOCUMENT_LINK_BASE_URL: base }),
    ),
  );
};

describe('Catalog decides the disclosure of its own document (#1791)', () => {
  it.effect('approves its active document with the exact asset and the link of that asset', () =>
    Effect.gen(function* approved() {
      const checked: (readonly [string, string])[] = [];
      expect((yield* ask({ checked })).result).toEqual({
        assetRef: { moduleId: 'core.media', resourceId: assetId, resourceType: 'core.media.asset', tenantId },
        attemptId: 'attempt-1',
        link: `https://shell.example.test/api/core/media/assets/${assetId}/content`,
        recipientRef: { ...recipientRef, tenantId },
        revision: 1,
        status: 'APPROVED',
      });
      // Core Media is asked for the assignment's own document and the asset that assignment holds
      expect(checked).toEqual([[documentId, assetId]]);
    }),
  );

  it.effect('refuses an unknown, removed or media assignment alike, and another tenant without a query', () =>
    Effect.gen(function* refused() {
      for (const other of [undefined, { ...assignment, state: 'REMOVED' }, { ...assignment, resourceKind: 'MEDIA' }]) {
        expect((yield* ask({ assignment: other })).result).toEqual({ status: 'FORBIDDEN' });
      }
      const foreign = '55555555-5555-4555-8555-555555555555';
      for (const request of [requestFor(foreign), requestFor(tenantId, foreign)]) {
        expect(yield* ask({ request })).toEqual({ asked: [], result: { status: 'FORBIDDEN' } });
      }
    }),
  );

  it.effect('answers that the media is unavailable when the document is no Core Media asset', () =>
    Effect.gen(function* external() {
      const other = { ...assignment, ownerModuleId: 'fixture.files', ownerResourceType: 'fixture.files.file' };
      expect((yield* ask({ assignment: other })).result).toEqual({ status: 'MEDIA_UNAVAILABLE' });
    }),
  );

  it.effect('approves nothing Core Media would not hand it now, and decides nothing without its answer', () =>
    Effect.gen(function* asset() {
      expect((yield* ask({ asset: 'unavailable' })).result).toEqual({ status: 'MEDIA_UNAVAILABLE' });
      expect(yield* Effect.flip(ask({ asset: 'silent' }))).toBeInstanceOf(ReadHandlerUnavailable);
      // The stored object no longer proves to be the confirmed one (#2360): Core Media answers 503, never a yes.
      expect(yield* Effect.flip(ask({ asset: 'unconfirmed' }))).toBeInstanceOf(ReadHandlerUnavailable);
    }),
  );

  it.effect('refuses every caller but the Communications handoff worker before it reads anything', () =>
    Effect.gen(function* callers() {
      for (const workload of [
        undefined,
        { ...handoff, sourceAppId: 'pricing' },
        { ...handoff, workloadKey: 'commerce.catalog.source-reader' },
        { ...handoff, workerKey: 'communications.core.reconcile-message-delivery' },
        { ...handoff, sourceMode: 'admission' },
      ]) {
        expect(yield* Effect.flip(ask({ workload }))).toBeInstanceOf(ReadPermissionDenied);
      }
    }),
  );

  it.effect('decides nothing without a plain https link base', () =>
    Effect.gen(function* base() {
      for (const link of [undefined, 'http://shell.example.test', 'https://user@shell.example.test']) {
        expect(yield* Effect.flip(ask({ base: link }))).toBeInstanceOf(ReadHandlerUnavailable);
      }
    }),
  );
});

/** A Shell that answers every byte request with this status and no body. */
const answering = (status: number) =>
  HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status }))));

/** The owner's content check of the one linked asset against such a Shell. */
const checkAnswered = (status: number) =>
  checkCatalogDocumentAsset(
    {
      documentRef: requestFor().documentRef,
      mediaAssetRef: { moduleId: 'core.media', resourceId: assetId, resourceType: 'core.media.asset', tenantId },
    },
    'correlation-1',
  ).pipe(
    Effect.provideService(HttpClient.HttpClient, answering(status)),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        ONTOS_GATEWAY_MODULE_API_KEY: 'module-key',
        ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test/api',
      }),
    ),
  );

it.effect('reads a disposed asset, 410, as content this owner does not have, not as a silent Shell', () =>
  Effect.gen(function* disposedAsset() {
    expect(yield* checkAnswered(410)).toBe(false);
    expect(yield* Effect.flip(checkAnswered(503))).toBeInstanceOf(CatalogDocumentBytesUnavailable);
  }),
);
