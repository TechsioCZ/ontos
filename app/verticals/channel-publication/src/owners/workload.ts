/*
 * The one workload key under which Channel Publication asks owners (#1722). The Tenant's enrolled integration holds it
 * to admit a due refresh, and the revision builder's system Principal holds it for the Reads of that build. Shell
 * delegates the builder only when both hold it and the integration admitted the refresh being built.
 */
export const ownerReadsWorkload = 'commerce.channel-publication.owner-reads';

/**
 * The Privacy workload under which a build asks which approved Retention Rule covers its records (#1734, O73). The
 * enrollment of the revision builder binds it to the builder's system Principal, and the integration's registration
 * binds it beside the owner-reads key.
 */
export const retentionCheckWorkload = 'privacy.core.retention-classification-check';
