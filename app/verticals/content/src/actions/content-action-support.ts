import { foreignReferencePaths } from '@app/content-contracts/tenant-references';
import { Effect, Schema } from 'effect';

import { ForeignTenantReference } from '../../shared/content-errors.ts';

export const MODULE_KEY = 'commerce.content';

/** What Content states about an Action in the audit trail: ids, versions, positions and the outcome. Never text. */
export const auditEvidence = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Struct({ ...fields, outcome: Schema.Literals(['APPLIED', 'NOT_PUBLISHED', 'STALE', 'UNCHANGED']) });

export const auditId = Schema.String.check(Schema.isUUID());
export const auditCount = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));

/** Refuses a reference to another Tenant before anything is stored. */
export const requireOwnTenant = (value: Schema.Json, tenantId: string) =>
  foreignReferencePaths(value, tenantId).length === 0
    ? Effect.void
    : Effect.fail(new ForeignTenantReference({ code: 'foreign_tenant_reference' }));
