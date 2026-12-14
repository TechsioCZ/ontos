import { defineRead, defineTenantModuleEntrypoint } from '@app/core-runtime';
import { Effect, Schema } from 'effect';

import { ContactPersonSchema } from '../../shared/domain/clients.ts';
import { listedCrmState, crmListServices } from './crm-list.ts';

const moduleKey = 'demo.crm';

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
    load: (_input, context) => listedCrmState(context.listAccess, context.scope, context.services),
    finish: (_input, context) =>
      Effect.succeed({
        evidence: { resultCount: context.loaded.clients.contacts.length },
        result: { items: context.loaded.clients.contacts },
      }),
  },
  crmListServices,
);
