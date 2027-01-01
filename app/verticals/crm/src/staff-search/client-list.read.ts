import { orderedIds, orderedRecordEvidence } from '../api/ordered-record-evidence.ts';
import { defineRead, defineTenantModuleEntrypoint } from '@app/core-runtime';
import { Effect, Schema } from 'effect';

import { ClientSchema } from '../../shared/domain/clients.ts';
import { listedCrmState, crmListServices } from './crm-list.ts';

const moduleKey = 'demo.crm';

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
    evidencePolicy: { captureMode: 'hash_only', policyKey: 'demo.crm.api.client-list.evidence.v2' },
    inputSchema: Schema.Struct({}),
    legalEntityScope: 'required',
    owningModuleKey: moduleKey,
    policies: [],
    readKey: 'demo.crm.api.client-list',
    resultSchema: Schema.Struct({ items: Schema.Array(ClientSchema) }),
    schemaVersion: '1',
  },
  {
    load: (_input, context) => listedCrmState(context.listAccess, context.scope, context.services),
    finish: (_input, context) =>
      Effect.succeed({
        evidence: orderedRecordEvidence(
          'demo.crm.api.client-list.ordered-ids.v1',
          orderedIds(context.loaded.clients.items),
        ),
        result: { items: context.loaded.clients.items },
      }),
  },
  crmListServices,
);
