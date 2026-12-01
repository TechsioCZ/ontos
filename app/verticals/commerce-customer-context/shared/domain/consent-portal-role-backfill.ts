import { Schema } from 'effect';

/*
 * Operator backfill of the Consent Subject portal role (#332): a binding activated before the role existed has no
 * assignment of it. One call handles one page of the company's ACTIVE Retail Portal bindings and states where the next
 * page starts. A repeated page writes nothing again.
 */
export const ConsentPortalRoleBindingIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('RetailPortalProfileBindingId'),
);

export const AssignConsentPortalRolesPayloadSchema = Schema.Struct({
  /** Left out for the first page, then the previous answer's `nextAfterBindingId`. */
  afterBindingId: Schema.optionalKey(ConsentPortalRoleBindingIdSchema),
  limit: Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 1 })),
});
export type AssignConsentPortalRolesPayload = typeof AssignConsentPortalRolesPayloadSchema.Type;

export const AssignConsentPortalRolesResultSchema = Schema.Struct({
  /** Assignments this call created; the rest already existed. */
  assigned: Schema.Int,
  examined: Schema.Int,
  /** Present while a further page may exist. */
  nextAfterBindingId: Schema.optionalKey(ConsentPortalRoleBindingIdSchema),
});
export type AssignConsentPortalRolesResult = typeof AssignConsentPortalRolesResultSchema.Type;
