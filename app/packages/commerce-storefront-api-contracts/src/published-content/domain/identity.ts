import { Schema } from 'effect';

const isLowerCase = Schema.makeFilter((value: string) => value === value.toLowerCase() || 'Expected a lower-case UUID');

/**
 * Content keeps one spelling of every identity, the one PostgreSQL returns, so a stored key, a dependency and a
 * reference compare as text.
 */
const checkedId = Schema.String.check(Schema.isUUID(), isLowerCase).pipe(Schema.brand('ContentIdentity'));
export const ContentIdSchema = Schema.toEncoded(checkedId);

/** The same rule for a reference another owner publishes. */
export const isCanonicalReference = Schema.makeFilter(
  ({ resourceId, tenantId }: { readonly resourceId: string; readonly tenantId: string }) =>
    (resourceId === resourceId.toLowerCase() && tenantId === tenantId.toLowerCase()) ||
    'Expected lower-case reference identifiers',
);
