import { describe, expect, it } from 'effect-rstest';
import { Schema } from 'effect';

import {
  StorefrontCounterpartyAccessChangeGrantRequestSchema,
  StorefrontCounterpartyAccessChangeRevokeRequestSchema,
} from '../../src/counterparty-access-change.ts';
import {
  StorefrontCounterpartyAccessGrantSchema,
  StorefrontCounterpartyPermissionSchema,
} from '../../src/counterparty-access-grant.ts';

const principalId = '3f2c1b4a-0d5e-4f6a-8b7c-9d0e1f2a3b4c';
const statement = (permission: string) => ({ permission, principalId, scope: 'COUNTERPARTY' });

/** Permissions of steps no owner has delivered: D29 purchasing, D32 approval and D43 history and hierarchy (ACT-14). */
const undeliveredPermissions = [
  'counterparty.purchase.submit',
  'counterparty.approval.decide',
  'counterparty.history.read_all',
  'counterparty.approval_hierarchy.manage',
] as const;

describe('Counterparty access change permissions', () => {
  it('refuses to grant the permission of a step that is not delivered', () => {
    for (const permission of undeliveredPermissions) {
      expect(Schema.is(StorefrontCounterpartyAccessChangeGrantRequestSchema)(statement(permission))).toBe(false);
    }
  });

  it('grants a permission of a delivered step', () => {
    for (const permission of [
      'counterparty.profile.read',
      'counterparty.access.manage',
      'counterparty.address_book.use',
    ]) {
      expect(Schema.is(StorefrontCounterpartyAccessChangeGrantRequestSchema)(statement(permission))).toBe(true);
    }
  });

  it('still names and revokes any grant that exists, whatever its permission', () => {
    for (const permission of undeliveredPermissions) {
      expect(Schema.is(StorefrontCounterpartyPermissionSchema)(permission)).toBe(true);
      expect(Schema.is(StorefrontCounterpartyAccessChangeRevokeRequestSchema)(statement(permission))).toBe(true);
      expect(
        Schema.is(StorefrontCounterpartyAccessGrantSchema)({
          grantId: principalId,
          permission,
          principalId,
          scope: 'COUNTERPARTY',
          state: 'ACTIVE',
        }),
      ).toBe(true);
    }
  });
});
