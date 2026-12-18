/*
 * The one record a Read or a change of a publication target acts on (#1742). A role that names targets reaches those
 * alone, and every other target of the Tenant answers it like one that does not exist.
 */
export const publicationTargetAccess = ({ targetId }: { readonly targetId: string }) => ({
  moduleKey: 'commerce.channel-publication',
  recordKey: targetId,
});
