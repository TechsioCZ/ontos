import { Effect, Schema } from 'effect';

import { ConfigurationRecordIdSchema } from '@app/commerce-search-contracts/domain/configuration-identity';
import { ConfigurationTargetSchema } from '../../../shared/configuration/policy.ts';
import { ConfigurationPersistenceUnavailable } from './errors.ts';
import type { ConfigurationCommandRecords } from './save.ts';

/**
 * What a Search configuration change records on its Core `action.executed` Audit Event (#1599): the Tenant or the one
 * Storefront it changed, what it did, and the revision before and after it. Core writes the actor beside it (principal,
 * authentication method and binding, impersonator) and, for a per-shop Action, the Storefront as the audit target. A
 * refused attempt is Core's own `action.rejected` Audit Event and changes nothing, so it carries none of this.
 * A draft save names the draft head it was based on and the revision it wrote; an activation names the revision that
 * was live before it and the revision it made live. The Tenant's first draft and first activation have no previous
 * revision, so the key is absent. Every value is read back from the rows this transaction wrote, never from the request.
 */
export const ConfigurationAuditEvidenceSchema = Schema.Struct({
  businessDefaultsVersion: Schema.optionalKey(Schema.String),
  operation: Schema.Literals([
    'OPTIONS',
    'LEXICON',
    'MERCHANDISING',
    'DEFAULTS_ADOPTION',
    'ACTIVATE',
    'ROLLBACK',
    'RESET',
    'ADOPT_DEFAULTS',
  ]),
  previousRevisionId: Schema.optionalKey(ConfigurationRecordIdSchema),
  revisionId: ConfigurationRecordIdSchema,
  target: ConfigurationTargetSchema,
});

const decodeEvidence = Schema.decodeUnknownEffect(ConfigurationAuditEvidenceSchema, { onExcessProperty: 'error' });

/** A row this transaction wrote that cannot be read back or decoded is a storage inconsistency, never a missing record. */
const storageInconsistency = <Cause>(cause: Cause) => Effect.fail(new ConfigurationPersistenceUnavailable({ cause }));
const storageFailures = { CONFIGURATION_NOT_FOUND: storageInconsistency, SchemaError: storageInconsistency };

/** The previous revision as an evidence field: none for the Tenant's first draft or first activation. */
const previousRevision = (revisionId: string | null) => (revisionId === null ? {} : { previousRevisionId: revisionId });

const readDraftEvidence = Effect.fn('CommerceSearch.draftAuditEvidence')(function* readDraftEvidence(
  records: ConfigurationCommandRecords,
  revisionId: string,
) {
  const revision = yield* records.loadRevision(revisionId);
  const evidence = {
    operation: revision.editedSection,
    ...previousRevision(revision.basedOnRevisionId),
    revisionId: revision.revisionId,
    target: revision.editedTarget,
  };
  return yield* decodeEvidence(
    revision.editedSection === 'DEFAULTS_ADOPTION'
      ? { ...evidence, businessDefaultsVersion: revision.businessDefaultsVersion }
      : evidence,
  );
}, Effect.catchTags(storageFailures));

const readActivationEvidence = Effect.fn('CommerceSearch.activationAuditEvidence')(function* readActivationEvidence(
  records: ConfigurationCommandRecords,
  activationId: string,
) {
  const activation = yield* records.loadActivation(activationId);
  const previous =
    activation.previousActivationId === null ? null : yield* records.loadActivation(activation.previousActivationId);
  return yield* decodeEvidence({
    operation: activation.operation,
    ...previousRevision(previous === null ? null : previous.revisionId),
    revisionId: activation.revisionId,
    target: activation.target,
  });
}, Effect.catchTags(storageFailures));

/** The evidence of the draft revision a save wrote: its edited section and target and the draft head it was based on. */
export const draftAuditEvidence = (records: ConfigurationCommandRecords, revisionId: string) =>
  readDraftEvidence(records, revisionId);

/** The evidence of an activation: its operation and target, the revision it made live and the one live before it. */
export const activationAuditEvidence = (records: ConfigurationCommandRecords, activationId: string) =>
  readActivationEvidence(records, activationId);
