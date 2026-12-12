import type { OperationalScope } from '@app/core-runtime';
import type { CoreSearchStaffEntryWriteInput } from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CommerceCustomerGroupSchema } from '../../shared/domain/group-contract.ts';
import { upsertCustomerGroupStaffIndexEntry } from '../../src/search/customer-group.staff-index.ts';
import { customerGroupStaffIndexEntry } from '../../src/services/customer-group-staff-index.service.ts';

/*
 * The Customer Group staff entry: titled by the group's current name, finding its description, purpose, membership
 * criteria and business code, in the group's Legal Entity.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const scope: OperationalScope = {
  authContextRef: 'job:customer-group-staff-index-test',
  authMethod: 'system',
  correlationId: 'customer-group-staff-index-test',
  legalEntityId,
  principalId: tenantId,
  tenantId,
};
const recordedAt = '2026-09-09T10:00:00.000Z';
const definition = {
  changeKind: 'CREATED',
  description: 'Velkoobchodní zákazníci s fakturací',
  membershipCriteria: 'Odběr nad milion ročně',
  name: 'Velkoobchod Morava',
  purpose: 'Cenová skupina pro velkoobchod',
  reason: 'Initial definition',
  recordedAt,
  revision: 1,
} as const;
const group = Schema.decodeUnknownSync(CommerceCustomerGroupSchema)({
  businessCode: 'VELKOOBCHOD_MORAVA',
  currentDefinition: definition,
  currentState: 'ACTIVE',
  definitionHistory: [definition],
  groupRef: {
    moduleId: 'commerce.customer-context',
    resourceId: '30000000-0000-4000-8000-000000000001',
    resourceType: 'commerce.customer-context.customer-group',
    tenantId,
  },
  lifecycleHistory: [{ activeFrom: recordedAt, archivedAt: null, reason: 'Initial activation', recordedAt }],
  meaningKey: 'customer.wholesale-moravia',
  revision: 1,
});

describe('Customer Group staff entry', () => {
  it.effect('is titled by the current name and finds the description, purpose, criteria and business code', () =>
    Effect.gen(function* customerGroupEntry() {
      const writes: CoreSearchStaffEntryWriteInput[] = [];
      const entry = customerGroupStaffIndexEntry({ group, legalEntityId });
      expect(entry).toMatchObject({ legalEntityId, title: 'Velkoobchod Morava', version: '1' });
      yield* upsertCustomerGroupStaffIndexEntry(entry, scope).pipe(
        Effect.provideService(CoreSearchStaffWriter, {
          alias: () => Effect.die('no staff alias is written here'),
          changeEpoch: () => Effect.die('the entry test changes no epoch'),
          write: (write: CoreSearchStaffEntryWriteInput) =>
            Effect.sync(() => {
              writes.push(write);
              return { applied: true };
            }),
        }),
      );
      const [upsert] = writes;
      expect(upsert).toMatchObject({ kind: 'upsert', resourceId: group.groupRef.resourceId });
      const texts = upsert?.kind === 'upsert' ? upsert.structured.fields.map(({ text }) => text) : [];
      expect(texts).toEqual(
        expect.arrayContaining(['Velkoobchod Morava', 'Velkoobchodní zákazníci s fakturací', 'Odběr nad milion ročně']),
      );
      const codes = upsert?.kind === 'upsert' ? upsert.structured.codes.map(({ value }) => value) : [];
      expect(codes).toEqual(['VELKOOBCHOD_MORAVA']);
    }),
  );
});
