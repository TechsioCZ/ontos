import { orderedRecordEvidence } from '../api/ordered-record-evidence.ts';
import {
  OperationContextUnavailable,
  ReadHandlerUnavailable,
  ReadPermissionDenied,
  defineRead,
  defineTenantModuleEntrypoint,
} from '@app/core-runtime';
import type { ReadServiceFactory } from '@app/core-runtime';
import { Effect, Match, Schema } from 'effect';

import { MetricSchema } from '../../shared/apis/records.ts';
import {
  salesInsightsRecordsGrants,
  finishSalesInsightsRecords,
  persistenceService,
} from '../services/persistence.service.ts';

type Services = Effect.Success<ReturnType<typeof persistenceService>>;

const moduleKey = 'demo.sales-insights';

const readFailure = (
  failure:
    | Effect.Error<ReturnType<typeof salesInsightsRecordsGrants>>
    | Effect.Error<ReturnType<Services['loadRecords']>>
    | Effect.Error<ReturnType<typeof finishSalesInsightsRecords>>,
) =>
  Match.value(failure).pipe(
    Match.tag(
      'SalesInsightsPermissionDenied',
      () => new ReadPermissionDenied({ code: 'read_permission_denied', reason: 'Metrics are forbidden' }),
    ),
    Match.tag(
      'SalesInsightsPersistenceUnavailable',
      'SalesInsightsReferenceUnavailable',
      () => new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'Metrics are unavailable' }),
    ),
    Match.exhaustive,
  );

const makeServices: ReadServiceFactory<Services> = (transaction, scope) =>
  persistenceService(transaction, { scope }).pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        new OperationContextUnavailable({
          code: 'operation_context_unavailable',
          reason: 'Metric services are temporarily unavailable',
        }),
        'cause',
        { configurable: false, enumerable: false, value: cause, writable: false },
      ),
    ),
  );

/**
 * The staff LIST read of Metrics: the company's Metrics the caller's own reach admits, decided on
 * `demo.sales-insights.metric.list` with the same record selectors as the Sales Insights records read (`all`, or
 * `assigned`: the Metrics the caller owns). It is the list authority the Metric staff search unit is shown under.
 */
export const metricListRead = defineRead(
  {
    accessDeclaration: {
      key: 'demo.sales-insights.metric.list',
      kind: 'read',
      modes: ['run'],
      placement: { group: 'sales-insights', level: 'basic' },
      risk: 'sensitive',
      selectors: ['all', 'assigned'],
    },
    accessKind: 'list',
    entrypoint: defineTenantModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'protected' },
      entrypointKey: 'demo.sales-insights.api.metric-list',
      moduleKey,
      role: 'api',
    }),
    evidencePolicy: { captureMode: 'hash_only', policyKey: 'demo.sales-insights.api.metric-list.evidence.v2' },
    inputSchema: Schema.Struct({}),
    legalEntityScope: 'required',
    owningModuleKey: moduleKey,
    policies: [],
    readKey: 'demo.sales-insights.api.metric-list',
    resultSchema: Schema.Struct({ items: Schema.Array(MetricSchema) }),
    schemaVersion: '1',
  },
  {
    prepare: (_input, context) =>
      salesInsightsRecordsGrants(context.scope, context.listAccess).pipe(Effect.mapError(readFailure)),
    load: (_input, context) =>
      context.services.loadRecords(context.prepared.predicate).pipe(Effect.mapError(readFailure)),
    finish: (_input, context) =>
      finishSalesInsightsRecords({}, context.loaded, context.prepared, context.scope).pipe(
        Effect.mapError(readFailure),
        Effect.map(({ items }) => ({
          evidence: orderedRecordEvidence(
            'demo.sales-insights.api.metric-list.ordered-ids.v1',
            items.map((row) => row.ref.resourceId),
          ),
          result: { items },
        })),
      ),
  },
  makeServices,
);
