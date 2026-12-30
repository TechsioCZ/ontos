import type { PrivacySourceRecordIdentity } from '@app/privacy-contracts/domain/privacy-subject';
import type { Effect, Option } from 'effect';
import type {
  SourceChildPreparationSchema,
  SourceProcessingEligibilityRequest,
} from '@app/privacy-contracts/source-processing-eligibility';
import { Context, Schema } from 'effect';

import type {
  SourceProcessingAuthorization,
  SourceProcessingRoute,
} from '../../shared/domain/privacy-source-processing-authorization.ts';
import { PrivacyIsoTimestampSchema } from '../../shared/domain/privacy-subject.ts';
import type { PrivacySubjectRecord } from '../../shared/domain/privacy-subject.ts';

import type { PrivacyOperationPersistenceError } from './privacy-operation-persistence-error.ts';

/** A SUBJECT record is the subject's own source; a CHILD record (contact, address) describes that subject. */
const SourceProcessingAdmissionRoleSchema = Schema.Literals(['SUBJECT', 'CHILD']);
export type SourceProcessingAdmissionRole = typeof SourceProcessingAdmissionRoleSchema.Type;

const SourceProcessingAdmissionRowSchema = Schema.Struct({
  firstAdmittedAt: PrivacyIsoTimestampSchema,
  lastAdmittedAt: PrivacyIsoTimestampSchema,
  role: SourceProcessingAdmissionRoleSchema,
  subjectId: Schema.String.check(Schema.isUUID()).pipe(
    Schema.brand('PrivacySourceAdmittedSubjectId'),
    Schema.decodeTo(Schema.String),
  ),
});
export type SourceProcessingAdmissionRow = typeof SourceProcessingAdmissionRowSchema.Type;
/** What a source record resolves to: its Privacy subject, and whether the record is the subject's own or describes it. */
export type SourceProcessingAdmissionBinding = Pick<SourceProcessingAdmissionRow, 'role' | 'subjectId'>;

interface SourceProcessingAdmittedSource {
  readonly role: SourceProcessingAdmissionRole;
  readonly source: PrivacySourceRecordIdentity;
}

/** One subject of an admission: its own source and the child records that describe it, or its one membership. */
interface SourceProcessingAdmissionItem {
  /** Only set when Commerce has identified the existing customer source of this membership. */
  readonly membershipRoot?: PrivacySourceRecordIdentity;
  readonly sources: readonly SourceProcessingAdmittedSource[];
  readonly subjectId: string;
}

/** Owner-local, transaction-scoped access to standing source authorizations and the subjects they admitted. */
export interface SourceProcessingAuthorizationRepositoryService {
  /** Every ACTIVE authorization of the route; the active-route key keeps it to at most one. */
  readonly activeForRoute: (
    route: Pick<SourceProcessingRoute, 'issuer' | 'namespace' | 'routeRef'>,
    lock?: 'admission',
  ) => Effect.Effect<readonly SourceProcessingAuthorization[], PrivacyOperationPersistenceError>;
  /** The subject a source record resolves to across grant incarnations. */
  readonly admission: (
    source: PrivacySourceRecordIdentity,
  ) => Effect.Effect<Option.Option<SourceProcessingAdmissionBinding>, PrivacyOperationPersistenceError>;
  /** The same for several records in one statement, by source identity key; an unresolved record has no entry. */
  readonly admissions: (
    sources: readonly PrivacySourceRecordIdentity[],
  ) => Effect.Effect<ReadonlyMap<string, SourceProcessingAdmissionBinding>, PrivacyOperationPersistenceError>;
  /**
   * Records each subject's own source, all or none, and answers the items in their order. Children are validated only;
   * the fenced job consumes their receipt.
   */
  readonly admit: (input: {
    readonly actionInvocationId: string;
    readonly admittedAt: string;
    readonly authorizationId: string;
    readonly items: readonly SourceProcessingAdmissionItem[];
    readonly preparation?: typeof SourceChildPreparationSchema.Type;
  }) => Effect.Effect<readonly SourceProcessingAdmissionRow[], PrivacyOperationPersistenceError>;
  readonly create: (
    authorization: SourceProcessingAuthorization,
    actionInvocationId: string,
  ) => Effect.Effect<SourceProcessingAuthorization, PrivacyOperationPersistenceError>;
  /** Creates the SOURCE_ASSERTED subjects of source records no subject stands for yet. */
  readonly createSourceSubjects: (
    subjects: readonly PrivacySubjectRecord[],
  ) => Effect.Effect<void, PrivacyOperationPersistenceError>;
  /** Ends an ACTIVE authorization at its expected revision. */
  readonly end: (
    ended: SourceProcessingAuthorization,
    expectedRevision: number,
    actionInvocationId: string,
  ) => Effect.Effect<SourceProcessingAuthorization, PrivacyOperationPersistenceError>;
  readonly get: (
    authorizationId: string,
  ) => Effect.Effect<Option.Option<SourceProcessingAuthorization>, PrivacyOperationPersistenceError>;
  /** Includes an ended route so its old contexts can never authorize new uses. */
  readonly historyForRoute: SourceProcessingAuthorizationRepositoryService['activeForRoute'];
  readonly preparedSubject: (
    source: PrivacySourceRecordIdentity,
    preparation: NonNullable<SourceProcessingEligibilityRequest['preparation']>,
  ) => Effect.Effect<Option.Option<string>, PrivacyOperationPersistenceError>;
  readonly sourceSubjectId: (
    source: PrivacySourceRecordIdentity,
  ) => Effect.Effect<Option.Option<string>, PrivacyOperationPersistenceError>;
  /** The subjects of several source records in one statement, by source identity key. */
  readonly sourceSubjectIds: (
    sources: readonly PrivacySourceRecordIdentity[],
  ) => Effect.Effect<ReadonlyMap<string, string>, PrivacyOperationPersistenceError>;
}

export class SourceProcessingAuthorizationRepository extends Context.Service<
  SourceProcessingAuthorizationRepository,
  SourceProcessingAuthorizationRepositoryService
>()('@app/privacy/persistence/source-processing-authorization-repository/SourceProcessingAuthorizationRepository') {}
