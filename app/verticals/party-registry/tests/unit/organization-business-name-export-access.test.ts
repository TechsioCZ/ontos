import {
  ReadHandlerUnavailable,
  ReadPermissionDenied,
  ReadPermissionUnavailable,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { organizationBusinessNameExportRead } from '../../src/api/organization-business-name-export.read.ts';
import { partyRegistryBackendRegistration } from '../../vertical.runtime-declaration.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const scope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000001',
    authContextRef: 'api_key:business-name-export-access',
    authMethod: 'api_key',
    principalId: '20000000-0000-4000-8000-000000000002',
    tenantId,
  }),
  correlationId: 'business-name-export-access',
};

const exportName = {
  input: {
    partyRef: {
      moduleId: 'party.registry',
      resourceId: '30000000-0000-4000-8000-000000000001',
      resourceType: 'party.registry.party',
      tenantId,
    },
    sourceReference: {
      occurrenceId: 'occurrence',
      recordId: 'record',
      source: { issuer: 'fixture', namespace: 'customers', recordType: 'organization', routeRef: 'route' },
    },
  },
  principal: scope,
  registration: organizationBusinessNameExportRead,
  transport: { correlationId: scope.correlationId },
} as const;

it.layer(NodeCrypto.layer)('organization business-name export access (PRIV-02-T07)', (suite) => {
  // The allowed row is the control: the same call reaches the owner, which still discloses nothing
  // here because no source enrollment or Privacy decision is configured.
  for (const [decision, refusal, reachesOwner] of [
    ['denied', ReadPermissionDenied, false],
    ['unavailable', ReadPermissionUnavailable, false],
    ['allowed', ReadHandlerUnavailable, true],
  ] as const) {
    suite.effect(`discloses nothing and reads no Party fact when access is ${decision}`, () =>
      Effect.gen(function* refusedExport() {
        const harness = yield* makeReadTestHarness({
          access: { 'party.registry.organization-business-name-export.read': decision },
          executeOwnerQuery: () => Effect.die('No Party fact may be read without access'),
          operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-01T12:00:00.000Z')),
          ownerAuthorizationDecision: 'allowed',
          ownerRegistration: partyRegistryBackendRegistration,
          scope,
        });
        const failure = yield* harness.runtime.runRead(exportName).pipe(Effect.flip);
        expect(Schema.is(refusal)(failure)).toBe(true);
        expect(harness.snapshot().ownerQueries).toEqual([]);
        expect(harness.snapshot().stages.includes('scope_installed')).toBe(reachesOwner);
      }),
    );
  }
});
