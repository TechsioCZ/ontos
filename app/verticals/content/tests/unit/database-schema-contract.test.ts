import { getTableConfig } from 'drizzle-orm/pg-core';
import { Array as EffectArray, Order } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  CONTENT_SCHEMA_NAME,
  CONTENT_TABLES,
  CONTENT_TABLE_INVENTORY,
  gatewayAssertionRedemptions,
} from '../../src/database/schema.ts';

const configs = CONTENT_TABLES.map((table) => getTableConfig(table));
const sorted = (values: readonly string[]) => EffectArray.sort(values, Order.String);

describe('Content database schema contract', () => {
  it('owns exactly the inventoried tables in the content schema', () => {
    expect(sorted(configs.map((config) => config.name))).toEqual(sorted(CONTENT_TABLE_INVENTORY));
    expect(configs.every((config) => config.schema === CONTENT_SCHEMA_NAME)).toBe(true);
  });

  it('isolates every business table by Tenant and leaves only the replay ledger unscoped', () => {
    for (const config of configs) {
      expect(config.policies, config.name).toHaveLength(4);
      expect(config.enableRLS, config.name).toBe(true);
    }
    expect(getTableConfig(gatewayAssertionRedemptions).policies).toHaveLength(0);
  });

  it('carries the Tenant in every reference, so no row can point into another Tenant', () => {
    for (const config of configs) {
      for (const foreignKey of config.foreignKeys) {
        const reference = foreignKey.reference();
        expect(reference.columns[0]?.name, reference.name).toBe('tenant_id');
        expect(reference.foreignColumns[0]?.name, reference.name).toBe('tenant_id');
      }
    }
  });
});
