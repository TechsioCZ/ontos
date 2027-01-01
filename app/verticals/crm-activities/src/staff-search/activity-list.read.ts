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

import { ActivitySchema } from '../../shared/apis/records.ts';
import {
  crmActivitiesRecordsGrants,
  finishCrmActivitiesRecords,
  persistenceService,
} from '../services/persistence.service.ts';

type Services = Effect.Success<ReturnType<typeof persistenceService>>;

const moduleKey = 'crm.activities';

const readFailure = (
  failure:
    | Effect.Error<ReturnType<typeof crmActivitiesRecordsGrants>>
    | Effect.Error<ReturnType<Services['loadRecords']>>
    | Effect.Error<ReturnType<typeof finishCrmActivitiesRecords>>,
) =>
  Match.value(failure).pipe(
    Match.tag(
      'ActivityPermissionDenied',
      () => new ReadPermissionDenied({ code: 'read_permission_denied', reason: 'Activities are forbidden' }),
    ),
    Match.tag(
      'ActivityPersistenceUnavailable',
      'ActivityReferenceUnavailable',
      () => new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'Activities are unavailable' }),
    ),
    Match.exhaustive,
  );

const makeServices: ReadServiceFactory<Services> = (transaction, scope) =>
  persistenceService(transaction, { scope }).pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        new OperationContextUnavailable({
          code: 'operation_context_unavailable',
          reason: 'Activity services are temporarily unavailable',
        }),
        'cause',
        { configurable: false, enumerable: false, value: cause, writable: false },
      ),
    ),
  );

/**
 * The staff LIST read of Activities: the company's Activities the caller's own reach admits, decided on
 * `crm.activities.activity.list` with the same record selectors as the Activities records read (`all`, or `assigned`:
 * the Activities the caller owns). It is the list authority the Activity staff search unit is shown under.
 */
export const activityListRead = defineRead(
  {
    accessDeclaration: {
      key: 'crm.activities.activity.list',
      kind: 'read',
      modes: ['run'],
      placement: { group: 'crm-activities', level: 'basic' },
      risk: 'sensitive',
      selectors: ['all', 'assigned'],
    },
    accessKind: 'list',
    entrypoint: defineTenantModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'protected' },
      entrypointKey: 'crm.activities.api.activity-list',
      moduleKey,
      role: 'api',
    }),
    evidencePolicy: { captureMode: 'hash_only', policyKey: 'crm.activities.api.activity-list.evidence.v2' },
    inputSchema: Schema.Struct({}),
    legalEntityScope: 'required',
    owningModuleKey: moduleKey,
    policies: [],
    readKey: 'crm.activities.api.activity-list',
    resultSchema: Schema.Struct({ items: Schema.Array(ActivitySchema) }),
    schemaVersion: '1',
  },
  {
    prepare: (_input, context) =>
      crmActivitiesRecordsGrants(context.scope, context.listAccess).pipe(Effect.mapError(readFailure)),
    load: (_input, context) =>
      context.services.loadRecords(context.prepared.predicate).pipe(Effect.mapError(readFailure)),
    finish: (_input, context) =>
      finishCrmActivitiesRecords({}, context.loaded, context.prepared, context.scope).pipe(
        Effect.mapError(readFailure),
        Effect.map(({ items }) => ({
          evidence: orderedRecordEvidence(
            'crm.activities.api.activity-list.ordered-ids.v1',
            items.map((row) => row.ref.resourceId),
          ),
          result: { items },
        })),
      ),
  },
  makeServices,
);
