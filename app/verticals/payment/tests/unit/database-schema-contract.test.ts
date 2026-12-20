import { describe, expect, it } from 'effect-rstest';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { Array as EffectArray, Order } from 'effect';

import { PAYMENT_SCHEMA_NAME, PAYMENT_TABLE_INVENTORY, PAYMENT_TABLES } from '../../src/database/schema.ts';
import { PSP_WORKER_ROUTINES } from '../../src/persistence/psp-worker-routines.ts';

const configs = PAYMENT_TABLES.map((table) => getTableConfig(table));
const byName = new Map(configs.map((config) => [config.name, config]));

describe('#1148 Payment database schema contract', () => {
  it('owns exactly the inventoried tables in the payment schema', () => {
    expect(
      EffectArray.sort(
        configs.map((config) => config.name),
        Order.String,
      ),
    ).toEqual(EffectArray.sort(PAYMENT_TABLE_INVENTORY, Order.String));
    expect(configs.every((config) => config.schema === PAYMENT_SCHEMA_NAME)).toBe(true);
  });

  it('scopes every business table by Tenant and Selling Legal Entity with four RLS policies', () => {
    for (const config of configs.filter((candidate) => candidate.name !== 'gateway_assertion_redemptions')) {
      expect(config.enableRLS).toBe(true);
      expect(config.policies).toHaveLength(4);
      expect(config.columns.map((column) => column.name)).toEqual(
        expect.arrayContaining(['tenant_id', 'legal_entity_id']),
      );
    }
    expect(byName.get('gateway_assertion_redemptions')?.enableRLS).toBe(false);
  });

  it('records truthful execution provenance on every governed row', () => {
    for (const config of configs.filter(
      (candidate) =>
        ![
          'gateway_assertion_redemptions',
          'refund_item_claims',
          'psp_provider_dispatches',
          'psp_provider_evidence',
          'psp_operation_payer_contacts',
          'psp_binding_routes',
        ].includes(candidate.name),
    )) {
      expect(config.columns.map((column) => column.name)).toEqual(
        expect.arrayContaining(['action_invocation_id', 'actor_principal_id', 'composition_revision']),
      );
    }
  });
});

const workerOriginColumns = [
  'origin_action_invocation_id',
  'origin_composition_revision',
  'worker_key',
  'delivery_id',
  'recorded_at',
];

describe('#1155/#1157/#1158 Gateway adapter database schema contract', () => {
  it('#1158 worker-written rows reference the admitting invocation and never name a human actor', () => {
    for (const name of ['psp_provider_dispatches', 'psp_provider_evidence']) {
      const columns = byName.get(name)?.columns.map((column) => column.name) ?? [];
      expect(columns).toEqual(expect.arrayContaining(workerOriginColumns));
      expect(columns).not.toContain('actor_principal_id');
      expect(columns).not.toContain('action_invocation_id');
    }
  });

  it('#1157 a captured notification keeps the capture provenance next to its processing columns', () => {
    expect(byName.get('psp_provider_notifications')?.columns.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        'action_invocation_id',
        'actor_principal_id',
        'composition_revision',
        'state',
        'correlated_operation_id',
        'processed_delivery_id',
        'processed_at',
      ]),
    );
  });

  it('#1158 one dispatch per Payment Operation and per order reference', () => {
    const dispatches = byName.get('psp_provider_dispatches');
    const uniqueColumns = (name: string) =>
      dispatches?.uniqueConstraints
        .find((constraint) => constraint.getName() === name)
        ?.columns.map((column) => column.name);

    expect(uniqueColumns('payment_psp_dispatches_operation_uk')).toEqual([
      'tenant_id',
      'legal_entity_id',
      'operation_id',
    ]);
    expect(uniqueColumns('payment_psp_dispatches_order_reference_uk')).toEqual([
      'tenant_id',
      'legal_entity_id',
      'binding_id',
      'order_reference',
    ]);
  });

  it('#1158 evidence can pin one optional submission executor next to its submission columns', () => {
    const columns = byName.get('psp_provider_evidence')?.columns ?? [];
    const executor = columns.find((column) => column.name === 'submission_executor_principal_id');

    expect(executor?.getSQLType()).toBe('uuid');
    expect(executor?.notNull).toBe(false);
    expect(columns.map((column) => column.name)).toEqual(
      expect.arrayContaining(['submission_state', 'submitted_at', 'submitted_delivery_id', 'observation_id']),
    );
  });

  it('#1158 workers reach the ledger only through scoped routines, each named once', () => {
    const names = PSP_WORKER_ROUTINES.map((routine) => routine.name);

    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(
      expect.arrayContaining(['psp_read_operation_for_execution', 'psp_pin_evidence_submission_executor']),
    );
    for (const routine of PSP_WORKER_ROUTINES) {
      expect(routine.schema).toBe(PAYMENT_SCHEMA_NAME);
      expect(routine.parameters.slice(0, 2).map((parameter) => parameter.source)).toEqual([
        'tenantId',
        'legalEntityId',
      ]);
    }
  });

  it('#1157/#1153 a payer contact is one transient row per operation, never operation material', () => {
    const contacts = byName.get('psp_operation_payer_contacts');
    const columns = contacts?.columns.map((column) => column.name) ?? [];

    expect(contacts?.primaryKeys.map((key) => key.columns.map((column) => column.name))).toEqual([
      ['tenant_id', 'legal_entity_id', 'operation_id'],
    ]);
    expect(columns).toEqual(expect.arrayContaining(['full_name', 'email', 'phone', 'created_at', 'operation_id']));
    expect(columns).not.toContain('action_invocation_id');
    expect(contacts?.foreignKeys.map((key) => key.getName())).toEqual(['payment_psp_payer_contacts_operation_fk']);
    expect(contacts?.checks.map((constraint) => constraint.name)).toEqual(
      expect.arrayContaining(['payment_psp_payer_contacts_present_ck']),
    );
  });
});
