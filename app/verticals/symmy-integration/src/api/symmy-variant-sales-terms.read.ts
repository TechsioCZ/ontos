import {
  ReadHandlerUnavailable,
  ReadPermissionDenied,
  defineRead,
  defineTenantModuleEntrypoint,
} from '@app/core-runtime';
import type { ReadHandlerContext } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';
import {
  SymmyVariantSalesTermsRequestSchema,
  SymmyVariantSalesTermsResponseSchema,
} from '../../shared/apis/symmy-variant-sales-terms.ts';
import type { SymmyVariantSalesTermsRequest } from '../../shared/apis/symmy-variant-sales-terms.ts';
import { symmyJobOperationFactory } from '../auth/symmy-job-operation-factory.ts';

type Services = Effect.Success<ReturnType<typeof symmyJobOperationFactory>>;

const symmyVariantSalesTermsEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: 'integration.symmy.api.symmy-variant-sales-terms',
  moduleKey: 'integration.symmy',
  role: 'api',
});

const unavailable = () =>
  new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'Variant sales terms are unavailable.' });
const denied = () =>
  new ReadPermissionDenied({
    code: 'read_permission_denied',
    reason: 'This variant sales terms read is not authorized.',
  });

/** The ERP sales terms kept per Catalog Variant, read by the Symmy integration's copy into the shop. */
const handleSymmyVariantSalesTerms = Effect.fn('SymmyVariantSalesTerms.handle')(function* readSalesTerms(
  input: SymmyVariantSalesTermsRequest,
  context: ReadHandlerContext<Services>,
) {
  if (context.scope.authMethod !== 'api_key') {
    return yield* denied();
  }
  const kind = yield* context.services
    .readPrincipalKind()
    .pipe(Effect.catchTag('AccessDecisionUnavailable', unavailable));
  if (Option.getOrUndefined(kind) !== 'integration') {
    return yield* denied();
  }
  const items = yield* context.services
    .readVariantSalesTerms(input.variantIds)
    .pipe(Effect.catchTag('SymmyJobStoreError', unavailable));
  const result = yield* Schema.decodeUnknownEffect(SymmyVariantSalesTermsResponseSchema)({ items }).pipe(
    Effect.catchTag('SchemaError', unavailable),
  );
  return { evidence: { resultCount: result.items.length }, result };
});

export const symmyVariantSalesTermsRead = defineRead(
  {
    accessKind: 'list',
    accessWorkload: {
      reason: 'Only enrolled Symmy integration workload principals may read the sales terms their imports stated',
      workloads: ['integration.symmy-admit', 'integration.symmy-poll'],
    },
    entrypoint: symmyVariantSalesTermsEntrypoint,
    evidencePolicy: {
      captureMode: 'metadata_only',
      policyKey: 'integration.symmy.api.symmy-variant-sales-terms.evidence.v1',
    },
    inputSchema: SymmyVariantSalesTermsRequestSchema,
    legalEntityScope: 'optional',
    owningModuleKey: 'integration.symmy',
    policies: [],
    readKey: 'integration.symmy.api.symmy-variant-sales-terms',
    resultSchema: SymmyVariantSalesTermsResponseSchema,
    schemaVersion: '1',
  },
  handleSymmyVariantSalesTerms,
  symmyJobOperationFactory,
);
