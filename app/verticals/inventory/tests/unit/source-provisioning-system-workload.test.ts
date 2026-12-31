import { WorkloadKeySchema } from '../../../../packages/core-runtime/src/authorization/access-declaration.ts';
import { expect, it } from 'effect-rstest';
import { readFileSync } from 'node:fs';
import { Schema } from 'effect';

import { declaresSystemWorkload } from '../../../../packages/core-runtime/src/access/workloads/system-workload-enrollment.ts';
import { provisionSourceStockItemAction } from '../../src/actions/provision-source-stock-item.action.ts';
import { provisionSourceStockItemsBulkAction } from '../../src/actions/provision-source-stock-items-bulk.action.ts';
import { sourceStockItemProvisioningReceiptRead } from '../../src/api/source-stock-item-provisioning-receipt.read.ts';
import { inventoryManifest } from '../../vertical.manifest.ts';
import { inventorySourceProvisionSystemWorkload } from '../../src/source-provision-system-workload.ts';

const workloadKey = 'commerce.inventory.source-provision';

it('ships the actual provisioning receiver in the reviewed workload vocabulary', () => {
  const artifact = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({
        declaredWorkloadKeys: Schema.Array(WorkloadKeySchema),
      }),
    ),
  )(readFileSync(new URL('../../../../topology/authorization-catalog.json', import.meta.url), 'utf-8'));
  expect(artifact.declaredWorkloadKeys).toContain(workloadKey);
});

it('publishes the exact native SYSTEM workload accepted by Core enrollment for source provisioning', () => {
  // The deployment contract generator serializes these registrations to their job keys.
  const registrations = inventoryManifest.systemWorkloads ?? [];
  const contract = { manifest: { systemWorkloads: registrations.map(({ jobKey }) => jobKey) } };

  expect(declaresSystemWorkload(contract, workloadKey)).toBe(true);
  expect(contract.manifest.systemWorkloads).toEqual([workloadKey]);
  expect(registrations[0]).toBe(inventorySourceProvisionSystemWorkload);
  expect(registrations.every(({ allowServicePrincipal }) => !allowServicePrincipal)).toBe(true);
  expect(declaresSystemWorkload(contract, 'integration.symmy-admit')).toBe(false);
  expect(declaresSystemWorkload(contract, 'commerce.inventory.source-write')).toBe(false);
});

it('keeps provisioning and its receipt tenant-only under the exact enrolled workload', () => {
  expect(provisionSourceStockItemAction.descriptor.accessWorkload?.workloads).toEqual([workloadKey]);
  expect(provisionSourceStockItemAction.descriptor.legalEntityScope).toBe('forbidden');
  expect(provisionSourceStockItemAction.descriptor.accessDeclaration?.key).toBe(
    'commerce.inventory.source-stock-item.provision',
  );
  expect(sourceStockItemProvisioningReceiptRead.descriptor.accessWorkload?.workloads).toEqual([
    workloadKey,
    'commerce.inventory.source-read',
  ]);
  expect(sourceStockItemProvisioningReceiptRead.descriptor.legalEntityScope).toBe('forbidden');
});

it('admits the bulk provisioning to exactly the workload, scope, modes and placement of the single one', () => {
  const single = provisionSourceStockItemAction.descriptor;
  const bulk = provisionSourceStockItemsBulkAction.descriptor;
  expect(bulk.accessWorkload?.workloads).toEqual(single.accessWorkload?.workloads);
  expect(bulk.legalEntityScope).toBe(single.legalEntityScope);
  expect(bulk.auditProfile).toBe(single.auditProfile);
  expect(bulk.idempotency).toBe(single.idempotency);
  const { key, meaningVersion: _meaning, ...access } = bulk.accessDeclaration ?? {};
  const { key: singleKey, meaningVersion: _singleMeaning, ...singleAccess } = single.accessDeclaration ?? {};
  expect(access).toEqual(singleAccess);
  // A capability of its own: a role that holds the single one is not widened by the bulk one.
  expect(key).toBe('commerce.inventory.source-stock-item.provision-bulk');
  expect(key).not.toBe(singleKey);
});
