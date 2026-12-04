export const LEGAL_ENTITY_SCOPES = ['required', 'optional', 'forbidden'] as const;
/**
 * Whether an entrypoint runs in one selected legal entity, independently of its tenant scope.
 * `required` for data a legal entity owns: a request without a selection is denied, and access is
 * decided in that legal entity. `optional` for tenant-level work: a selection is still revalidated,
 * but access is decided tenant-wide, so `optional` on entity-owned data lets tenant permission reach
 * every legal entity. `forbidden` for work that must never carry a selection, such as system work.
 */
export type LegalEntityScope = (typeof LEGAL_ENTITY_SCOPES)[number];
