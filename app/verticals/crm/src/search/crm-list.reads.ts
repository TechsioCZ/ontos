import {
  OperationContextUnavailable,
  ReadHandlerUnavailable,
  defineRead,
  defineTenantModuleEntrypoint,
} from '@app/core-runtime';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { Effect, Schema } from 'effect';

import { crmRecordSelectorOf } from '../../shared/domain/access.ts';
import type { CrmGrants } from '../../shared/domain/access.ts';
import { ClientSchema, ContactPersonSchema } from '../../shared/domain/clients.ts';
import { finishCrmRecords, persistenceService } from '../services/persistence.service.ts';

type Services = Effect.Success<ReturnType<typeof persistenceService>>;

const moduleKey = 'demo.crm';

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'CRM records are unavailable' }),
    'cause',
    { configurable: false, enumerable: false, value: cause, writable: false },
  );

const makeServices: ReadServiceFactory<Services> = (transaction, scope) =>
  persistenceService(transaction, { scope }).pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        new OperationContextUnavailable({
          code: 'operation_context_unavailable',
          reason: 'CRM services are temporarily unavailable',
        }),
        'cause',
        { configurable: false, enumerable: false, value: cause, writable: false },
      ),
    ),
  );

/**
 * The CRM reach a list read's own row predicate stands for (`crmRecordSelectorOf`): all clients, the clients the
 * caller's salesperson owns, or none. The read only lists, so it decides no write and no reassignment.
 */
const listGrants = (listAccess: ListAccessPredicate | undefined, scope: OperationalScope): CrmGrants => {
  const readSelector = listAccess === undefined ? undefined : crmRecordSelectorOf(listAccess, scope.principalId);
  return readSelector === undefined ? { assign: false, write: false } : { assign: false, readSelector, write: false };
};

/** The records of the company's CRM document the caller's reach admits, exactly as the CRM records read projects them. */
const listedState = (listAccess: ListAccessPredicate | undefined, scope: OperationalScope, services: Services) => {
  const grants = listGrants(listAccess, scope);
  return services.loadRecords(grants).pipe(
    Effect.flatMap((loaded) => finishCrmRecords({}, loaded, grants, scope)),
    Effect.map(({ state }) => state),
    Effect.mapError(unavailable),
  );
};

/**
 * The staff LIST read of CRM clients: the company's clients the caller's reach admits, decided on
 * `demo.crm.client.list` with the CRM record selectors (`all`; `assigned` and `entrusted`: the clients the caller's
 * active salesperson owns). It is the list authority the client staff search unit is shown under.
 */
export const clientListRead = defineRead(
  {
    accessDeclaration: {
      key: 'demo.crm.client.list',
      kind: 'read',
      modes: ['run'],
      placement: { group: 'crm', level: 'basic' },
      risk: 'sensitive',
      selectors: ['all', 'assigned', 'entrusted'],
    },
    accessKind: 'list',
    entrypoint: defineTenantModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'protected' },
      entrypointKey: 'demo.crm.api.client-list',
      moduleKey,
      role: 'api',
    }),
    evidencePolicy: { captureMode: 'metadata_only', policyKey: 'demo.crm.api.client-list.evidence.v1' },
    inputSchema: Schema.Struct({}),
    legalEntityScope: 'required',
    owningModuleKey: moduleKey,
    policies: [],
    readKey: 'demo.crm.api.client-list',
    resultSchema: Schema.Struct({ items: Schema.Array(ClientSchema) }),
    schemaVersion: '1',
  },
  {
    load: (_input, context) => listedState(context.listAccess, context.scope, context.services),
    finish: (_input, context) =>
      Effect.succeed({
        evidence: { resultCount: context.loaded.clients.items.length },
        result: { items: context.loaded.clients.items },
      }),
  },
  makeServices,
);

/**
 * The staff LIST read of CRM contact persons: the contacts of the clients the caller's reach admits, decided on
 * `demo.crm.contact.list` with the CRM record selectors. It is the list authority the contact staff search unit is
 * shown under.
 */
export const contactListRead = defineRead(
  {
    accessDeclaration: {
      key: 'demo.crm.contact.list',
      kind: 'read',
      modes: ['run'],
      placement: { group: 'crm', level: 'basic' },
      risk: 'sensitive',
      selectors: ['all', 'assigned', 'entrusted'],
    },
    accessKind: 'list',
    entrypoint: defineTenantModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'protected' },
      entrypointKey: 'demo.crm.api.contact-list',
      moduleKey,
      role: 'api',
    }),
    evidencePolicy: { captureMode: 'metadata_only', policyKey: 'demo.crm.api.contact-list.evidence.v1' },
    inputSchema: Schema.Struct({}),
    legalEntityScope: 'required',
    owningModuleKey: moduleKey,
    policies: [],
    readKey: 'demo.crm.api.contact-list',
    resultSchema: Schema.Struct({ items: Schema.Array(ContactPersonSchema) }),
    schemaVersion: '1',
  },
  {
    load: (_input, context) => listedState(context.listAccess, context.scope, context.services),
    finish: (_input, context) =>
      Effect.succeed({
        evidence: { resultCount: context.loaded.clients.contacts.length },
        result: { items: context.loaded.clients.contacts },
      }),
  },
  makeServices,
);
