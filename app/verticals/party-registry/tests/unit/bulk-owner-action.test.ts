import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { OnboardCounterpartyCustomersBulkPayloadSchema } from '../../shared/actions/onboard-counterparty-customers-bulk.ts';
import {
  BULK_OWNER_ACTION_ITEM_LIMIT,
  bulkOwnerActionAuditEvidence,
  BulkOwnerActionAuditEvidenceSchema,
} from '@app/shared-contracts/bulk-owner-action';
import { addContactPointAction } from '../../src/actions/add-contact-point.action.ts';
import { addContactPointsBulkAction } from '../../src/actions/add-contact-points-bulk.action.ts';
import { updatePartiesBulkAction } from '../../src/actions/update-parties-bulk.action.ts';
import { updatePartyAction } from '../../src/actions/update-party.action.ts';
import { partyRegistryRegisteredWorkloadCalls } from '../../src/registered-workload-calls.ts';
import {
  bulkOwnerActionItemEvidenceHash,
  bulkOwnerActionItemInvocationId,
} from '@app/shared-contracts/bulk-owner-action-items';
import { partyRegistryRuntimeManifest } from '../../vertical.runtime-declaration.ts';

const invocationId = 'b0000000-0000-4000-8000-000000000001';
const decode = Schema.decodeUnknownOption(OnboardCounterpartyCustomersBulkPayloadSchema);
const accepts = (payload: Parameters<typeof decode>[0]) => Option.isSome(decode(payload));
const provenance = {
  evidenceReference: 'internal-bulk',
  method: 'APPROVED_COMMERCIAL_RELATIONSHIP',
  source: 'internal-bulk',
};
const onboarding = {
  counterpartyProvenance: { ...provenance, reason: 'Internal bulk contract' },
  customerEvidence: { ...provenance, method: 'APPROVED_PURCHASING_RELATIONSHIP' },
  partyRef: {
    moduleId: 'party.registry',
    resourceId: 'b0000000-0000-4000-8000-0000000000a1',
    resourceType: 'party.registry.party',
    tenantId: 'b0000000-0000-4000-8000-0000000000a2',
  },
  validFrom: '2020-01-01T00:00:00.000Z',
};
const items = (count: number) => ({
  items: Array.from({ length: count }, (_, index) => ({ itemKey: `effect-${index}`, payload: onboarding })),
});

it('takes one to sixteen items, each under a key of its own', () => {
  expect(accepts(items(0))).toBe(false);
  expect(accepts(items(1))).toBe(true);
  expect(accepts(items(BULK_OWNER_ACTION_ITEM_LIMIT))).toBe(true);
  expect(accepts(items(BULK_OWNER_ACTION_ITEM_LIMIT + 1))).toBe(false);
  const [first] = items(1).items;
  expect(accepts({ items: [first, first] })).toBe(false);
});

it('gives each item of an invocation one stable id that no other item and no other invocation has', () => {
  const itemId = bulkOwnerActionItemInvocationId(invocationId, 'effect-1');
  expect(Schema.is(Schema.String.check(Schema.isUUID()))(itemId)).toBe(true);
  expect(bulkOwnerActionItemInvocationId(invocationId, 'effect-1')).toBe(itemId);
  expect(
    new Set([
      itemId,
      invocationId,
      bulkOwnerActionItemInvocationId(invocationId, 'effect-2'),
      bulkOwnerActionItemInvocationId('b0000000-0000-4000-8000-000000000002', 'effect-1'),
    ]).size,
  ).toBe(4);
});

it('states in the audit record how every item ended and hashes what the completed ones recorded', () => {
  const answers = [
    { itemKey: 'a', outcome: 'COMPLETED' },
    { itemKey: 'b', outcome: 'REFUSED' },
    { itemKey: 'c', outcome: 'UNAVAILABLE' },
  ];
  const hash = bulkOwnerActionItemEvidenceHash(answers, new Map([['a', { matched: 1 }]]));
  const evidence = bulkOwnerActionAuditEvidence(answers, hash);
  expect(Schema.is(BulkOwnerActionAuditEvidenceSchema)(evidence)).toBe(true);
  expect(evidence).toMatchObject({ completed: 1, itemCount: 3, refused: 1, refusedItems: ['b'], unavailable: 1 });
  // Core takes at most 4096 bytes of evidence, also when a full call refused every item under the longest key.
  const refused = Array.from({ length: BULK_OWNER_ACTION_ITEM_LIMIT }, (_, index) => ({
    itemKey: `${index}`.padStart(200, 'x'),
    outcome: 'REFUSED',
  }));
  expect(
    new TextEncoder().encode(JSON.stringify(bulkOwnerActionAuditEvidence(refused, hash, () => []))).length,
  ).toBeLessThan(4096);
  expect(bulkOwnerActionItemEvidenceHash(answers, new Map([['a', { matched: 2 }]]))).not.toBe(hash);
});

it('lets a source writer ask Privacy about the items of a bulk Party Action in one declared set read', () => {
  const provider = 'privacy.core.api.source-processing-eligibility-set';
  for (const action of [
    'add-contact-points-bulk',
    'create-parties-bulk',
    'onboard-counterparty-customers-bulk',
    'update-parties-bulk',
  ]) {
    expect(
      partyRegistryRuntimeManifest.requirements?.operations?.filter(
        (requirement) =>
          requirement.entrypointKey === `party.registry.${action}` && requirement.provider.entrypointKey === provider,
      ),
    ).toHaveLength(1);
  }
  expect(
    partyRegistryRegisteredWorkloadCalls.filter(
      (call) => call.entrypointKey === provider && call.sourceWorkloadKey === 'party.registry.source-write',
    ),
  ).toHaveLength(1);
});

it('opens a bulk contact or name command to nobody its single command does not serve', () => {
  for (const [bulk, single] of [
    [addContactPointsBulkAction.descriptor, addContactPointAction.descriptor],
    [updatePartiesBulkAction.descriptor, updatePartyAction.descriptor],
  ] as const) {
    expect(bulk.accessWorkload?.workloads).toEqual(single.accessWorkload?.workloads);
    // No caller may act for somebody else through it, and no Role level includes it: only a sensitive grant by name does.
    expect('accessActor' in bulk).toBe(false);
    expect(bulk.accessDeclaration).toMatchObject({
      modes: single.accessDeclaration?.modes,
      placement: single.accessDeclaration?.placement,
      risk: 'sensitive',
    });
    expect(single.accessDeclaration?.risk).toBe('sensitive');
    expect(bulk.legalEntityScope).toBe(single.legalEntityScope);
    expect(bulk.policies).toEqual(single.policies);
  }
});
