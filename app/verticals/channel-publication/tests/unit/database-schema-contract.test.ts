import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'effect-rstest';

import {
  CHANNEL_PUBLICATION_SCHEMA_NAME,
  CHANNEL_PUBLICATION_TENANT_TABLES,
  databaseSchema,
  gatewayAssertionRedemptions,
  publicationTargets,
} from '../../src/database/schema.ts';

describe('Channel Publication database schema contract', () => {
  it('keeps the unscoped replay ledger in the owner schema with one redemption identity', () => {
    const ledger = getTableConfig(gatewayAssertionRedemptions);
    expect(ledger.schema).toBe(CHANNEL_PUBLICATION_SCHEMA_NAME);
    expect(ledger.policies).toHaveLength(0);
    expect(ledger.uniqueConstraints.map(({ columns }) => columns.map((column) => column.name))).toEqual([
      ['issuer', 'audience', 'jti'],
    ]);
  });

  it('scopes every table but the replay ledger to a Tenant through the shared policies', () => {
    const configs = Object.values(databaseSchema).map((table) => getTableConfig(table));
    const scoped = configs.filter((config) => config.policies.length > 0).map((config) => config.name);
    expect(scoped.toSorted((left, right) => left.localeCompare(right))).toEqual(
      [...CHANNEL_PUBLICATION_TENANT_TABLES].toSorted(),
    );
    expect(configs.map((config) => config.name).toSorted()).toEqual(
      [...CHANNEL_PUBLICATION_TENANT_TABLES, 'gateway_assertion_redemptions'].toSorted(),
    );
    for (const config of configs.filter((candidate) => candidate.policies.length > 0)) {
      expect(config.schema).toBe(CHANNEL_PUBLICATION_SCHEMA_NAME);
      expect(config.columns.some((column) => column.name === 'tenant_id')).toBe(true);
      expect(
        config.policies.map((policy) => policy.for ?? 'all').toSorted((left, right) => left.localeCompare(right)),
      ).toEqual(['delete', 'insert', 'select', 'update']);
    }
  });

  it('declares one scope key per sitemap site scope and one per feed context, both partial and unique', () => {
    const indexes = getTableConfig(publicationTargets).indexes.map(({ config }) => ({
      name: config.name,
      partial: config.where !== undefined,
      unique: config.unique,
    }));
    expect(indexes).toEqual(
      expect.arrayContaining([
        { name: 'publication_target_sitemap_scope_uk', partial: true, unique: true },
        { name: 'publication_target_feed_scope_uk', partial: true, unique: true },
      ]),
    );
  });
});
