import { orderedRecordEvidence } from '../api/ordered-record-evidence.ts';
import {
  OperationContextUnavailable,
  ReadHandlerUnavailable,
  ReadPermissionDenied,
  defineRead,
  defineTenantModuleEntrypoint,
} from '@app/core-runtime';
import type { ReadServiceFactory } from '@app/core-runtime';
import { Effect, Schema } from 'effect';

import { OpportunitySchema } from '../../shared/model/opportunity.ts';
import { finishSalesPipelineRecords, persistenceService } from '../services/persistence.service.ts';
import type { SalesPipelineRecordsGrants } from '../services/persistence.service.ts';

type Services = Effect.Success<ReturnType<typeof persistenceService>>;

const moduleKey = 'demo.sales-pipeline';

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'Opportunities are unavailable' }),
    'cause',
    { configurable: false, enumerable: false, value: cause, writable: false },
  );

const makeServices: ReadServiceFactory<Services> = (transaction, scope) =>
  persistenceService(transaction, { scope }).pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        new OperationContextUnavailable({
          code: 'operation_context_unavailable',
          reason: 'Opportunity services are temporarily unavailable',
        }),
        'cause',
        { configurable: false, enumerable: false, value: cause, writable: false },
      ),
    ),
  );

/**
 * The staff LIST read of Opportunities: the company's open (not archived) Opportunities the caller's own reach admits,
 * decided on `demo.sales-pipeline.opportunity.list` with the same record selectors as the Sales Pipeline records read
 * (`all`, or `entrusted`: the Opportunities entrusted to the caller, within the caller's amount ceiling). It is the list
 * authority the Opportunity staff search unit is shown under.
 */
export const opportunityListRead = defineRead(
  {
    accessDeclaration: {
      key: 'demo.sales-pipeline.opportunity.list',
      kind: 'read',
      modes: ['run'],
      placement: { group: 'sales-pipeline', level: 'basic' },
      risk: 'sensitive',
      selectors: ['all', 'entrusted'],
    },
    accessKind: 'list',
    entrypoint: defineTenantModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'protected' },
      entrypointKey: 'demo.sales-pipeline.api.opportunity-list',
      moduleKey,
      role: 'api',
    }),
    evidencePolicy: {
      captureMode: 'hash_only',
      policyKey: 'demo.sales-pipeline.api.opportunity-list.evidence.v2',
    },
    inputSchema: Schema.Struct({}),
    legalEntityScope: 'required',
    owningModuleKey: moduleKey,
    policies: [],
    readKey: 'demo.sales-pipeline.api.opportunity-list',
    resultSchema: Schema.Struct({ items: Schema.Array(OpportunitySchema) }),
    schemaVersion: '1',
  },
  {
    prepare: (_input, context) =>
      context.listAccess === undefined
        ? Effect.fail(
            new ReadPermissionDenied({ code: 'read_permission_denied', reason: 'Opportunities are forbidden' }),
          )
        : Effect.succeed<SalesPipelineRecordsGrants>({
            predicate: context.listAccess,
            readAll: context.listAccess.groups.length === 0,
            writeAll: false,
          }),
    load: (_input, context) => context.services.loadRecords(context.prepared).pipe(Effect.mapError(unavailable)),
    finish: (_input, context) =>
      finishSalesPipelineRecords({}, context.loaded, context.prepared, context.scope).pipe(
        Effect.mapError(unavailable),
        Effect.map(({ items }) => ({
          evidence: orderedRecordEvidence(
            'demo.sales-pipeline.api.opportunity-list.ordered-ids.v1',
            items.map((row) => row.id),
          ),
          result: { items },
        })),
      ),
  },
  makeServices,
);
