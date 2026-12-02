import { foreignReferencePaths } from '@app/content-contracts/tenant-references';
import type { ActionDeniedAuditEvidenceValue } from '@app/core-runtime';
import { Effect, Schema } from 'effect';

import { ForeignTenantReference } from '../../shared/content-errors.ts';

export const MODULE_KEY = 'commerce.content';

/** What Content states about an Action in the audit trail: ids, versions, positions and the outcome. Never text. */
export const auditEvidence = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Struct({ ...fields, outcome: Schema.Literals(['APPLIED', 'NOT_PUBLISHED', 'STALE', 'UNCHANGED']) });

export const auditId = Schema.String.check(Schema.isUUID());
export const auditCount = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
/** The record key of a use determination: use, subject, language and target, no text. */
export const auditSelectionScope = Schema.String.check(Schema.isMaxLength(500));

/**
 * What Core's audit of a refused attempt names beside the Principal, Tenant, Action and target: the records the
 * request was about, as ids. It never takes a name, a document or a note from the payload.
 */
export const refusedAttempt = <const Fields extends Schema.Struct.Fields, Payload>(
  fields: Fields,
  resolve: (payload: Payload) => ActionDeniedAuditEvidenceValue,
) => ({ resolve, schema: Schema.Struct(fields) });

/** Refuses a reference to another Tenant before anything is stored. */
export const requireOwnTenant = (value: Schema.Json, tenantId: string) =>
  foreignReferencePaths(value, tenantId).length === 0
    ? Effect.void
    : Effect.fail(new ForeignTenantReference({ code: 'foreign_tenant_reference' }));
