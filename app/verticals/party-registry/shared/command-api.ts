import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
/* eslint-disable import/no-duplicates, no-duplicate-imports -- Canonical public command contracts re-export schema-only Action payloads and results. expires: 2026-12-31. */
import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import { HttpApiMiddleware } from 'effect/http-api';

import {
  AcceptRetailEnrollmentEvidencePayloadSchema,
  AcceptRetailEnrollmentEvidenceResultSchema,
} from './actions/accept-retail-enrollment-evidence.ts';
import { PartyCreateOutcomeSchema } from './domain/identity-contracts.ts';
import { AddContactPointPayloadSchema, AddContactPointResultSchema } from './actions/add-contact-point.ts';
import {
  AddPartyOfficialIdentifierPayloadSchema,
  AddPartyOfficialIdentifierResultSchema,
} from './actions/add-party-official-identifier.ts';
import { ArchivePartyPayloadSchema, ArchivePartyResultSchema } from './actions/archive-party.ts';
import {
  ConfirmDuplicatePartiesPayloadSchema,
  ConfirmDuplicatePartiesResultSchema,
} from './actions/confirm-duplicate-parties.ts';
import { CorrectPartyFactPayloadSchema, CorrectPartyFactResultSchema } from './actions/correct-party-fact.ts';
import {
  CounterpartyCustomerOnboardPayloadSchema,
  CounterpartyCustomerOnboardResultSchema,
} from './actions/counterparty-customer-onboard.ts';
import { CounterpartyCreatePayloadSchema, CounterpartyCreateResultSchema } from './actions/counterparty-create.ts';
import { CounterpartyRoleAddPayloadSchema, CounterpartyRoleAddResultSchema } from './actions/counterparty-role-add.ts';
import { CounterpartyRoleEndPayloadSchema, CounterpartyRoleEndResultSchema } from './actions/counterparty-role-end.ts';
import { CreatePartiesBulkPayloadJsonSchema, CreatePartiesBulkResultSchema } from './actions/create-parties-bulk.ts';
import { CreatePartyPayloadJsonSchema, CreatePartyResultSchema } from './actions/create-party.ts';
import type { CreatePartyPayloadSchema } from './actions/create-party.ts';
import {
  DismissDuplicateCandidatePayloadSchema,
  DismissDuplicateCandidateResultSchema,
} from './actions/dismiss-duplicate-candidate.ts';
import { EndContactPointPayloadSchema, EndContactPointResultSchema } from './actions/end-contact-point.ts';
import {
  EndPartyOfficialIdentifierPayloadSchema,
  EndPartyOfficialIdentifierResultSchema,
} from './actions/end-party-official-identifier.ts';
import {
  MarkDuplicateCandidateNeedsEvidencePayloadSchema,
  MarkDuplicateCandidateNeedsEvidenceResultSchema,
} from './actions/mark-duplicate-candidate-needs-evidence.ts';
import { MatchPartyPayloadSchema, MatchPartyResultSchema } from './actions/match-party.ts';
import {
  AddContactPointsBulkPayloadSchema,
  AddContactPointsBulkResultSchema,
} from './actions/add-contact-points-bulk.ts';
import { UpdatePartiesBulkPayloadSchema, UpdatePartiesBulkResultSchema } from './actions/update-parties-bulk.ts';
import {
  OnboardCounterpartyCustomersBulkPayloadSchema,
  OnboardCounterpartyCustomersBulkResultSchema,
} from './actions/onboard-counterparty-customers-bulk.ts';
import {
  ReplacePartyOfficialIdentifierPayloadSchema,
  ReplacePartyOfficialIdentifierResultSchema,
} from './actions/replace-party-official-identifier.ts';
import {
  RequestSearchRebuildPayloadSchema,
  RequestSearchRebuildResultSchema,
} from './actions/request-search-rebuild.ts';
import {
  ResolveDuplicateCandidateCreatePayloadSchema,
  ResolveDuplicateCandidateCreateResultSchema,
} from './actions/resolve-duplicate-candidate-create.ts';
import {
  ResolveDuplicateCandidateMatchPayloadSchema,
  ResolveDuplicateCandidateMatchResultSchema,
} from './actions/resolve-duplicate-candidate-match.ts';
import { UnarchivePartyPayloadSchema, UnarchivePartyResultSchema } from './actions/unarchive-party.ts';
import { UpdateContactPointPayloadSchema, UpdateContactPointResultSchema } from './actions/update-contact-point.ts';
import {
  UpdatePartyOfficialIdentifierPayloadSchema,
  UpdatePartyOfficialIdentifierResultSchema,
} from './actions/update-party-official-identifier.ts';
import { UpdatePartyPayloadSchema, UpdatePartyResultSchema } from './actions/update-party.ts';
import { ActionInvocationIdSchema, PartyCorrectionConflictRelationshipLimit } from './domain/correction-contracts.ts';
import {
  CreatePartyRelationshipPayloadSchema,
  CreatePartyRelationshipResultSchema,
} from './domain/relationship-contract.ts';
import {
  EndPartyRelationshipPayloadSchema,
  ChangePartyRelationshipResultSchema as EndPartyRelationshipResultSchema,
} from './domain/relationship-contract.ts';
import {
  UpdatePartyRelationshipPayloadSchema,
  ChangePartyRelationshipResultSchema as UpdatePartyRelationshipResultSchema,
} from './domain/relationship-contract.ts';
import { PartyRefSchema } from './resources/party.ts';
import { PartyRelationshipRefSchema } from './resources/party-relationship.ts';

export {
  AcceptRetailEnrollmentEvidencePayloadSchema,
  AcceptRetailEnrollmentEvidenceResultSchema,
  RetailEnrollmentEvidenceSchema,
} from './actions/accept-retail-enrollment-evidence.ts';
export type {
  AcceptRetailEnrollmentEvidencePayload,
  RetailEnrollmentEvidence,
} from './actions/accept-retail-enrollment-evidence.ts';
export { AddContactPointPayloadSchema, AddContactPointResultSchema } from './actions/add-contact-point.ts';
export type AddContactPointPayload = typeof AddContactPointPayloadSchema.Type;
export {
  AddPartyOfficialIdentifierPayloadSchema,
  AddPartyOfficialIdentifierResultSchema,
} from './actions/add-party-official-identifier.ts';
export type AddPartyOfficialIdentifierPayload = typeof AddPartyOfficialIdentifierPayloadSchema.Type;
export { ArchivePartyPayloadSchema, ArchivePartyResultSchema } from './actions/archive-party.ts';
export type ArchivePartyPayload = typeof ArchivePartyPayloadSchema.Type;
export {
  ConfirmDuplicatePartiesPayloadSchema,
  ConfirmDuplicatePartiesResultSchema,
} from './actions/confirm-duplicate-parties.ts';
export type ConfirmDuplicatePartiesPayload = typeof ConfirmDuplicatePartiesPayloadSchema.Type;
export { CorrectPartyFactPayloadSchema, CorrectPartyFactResultSchema } from './actions/correct-party-fact.ts';
export type CorrectPartyFactPayload = typeof CorrectPartyFactPayloadSchema.Type;
export {
  CounterpartyCustomerOnboardPayloadSchema,
  CounterpartyCustomerOnboardResultSchema,
} from './actions/counterparty-customer-onboard.ts';
export type CounterpartyCustomerOnboardPayload = typeof CounterpartyCustomerOnboardPayloadSchema.Type;
export { CounterpartyCreatePayloadSchema, CounterpartyCreateResultSchema } from './actions/counterparty-create.ts';
export type CounterpartyCreatePayload = typeof CounterpartyCreatePayloadSchema.Type;
export { CounterpartyRoleAddPayloadSchema, CounterpartyRoleAddResultSchema } from './actions/counterparty-role-add.ts';
export type CounterpartyRoleAddPayload = typeof CounterpartyRoleAddPayloadSchema.Type;
export { CounterpartyRoleEndPayloadSchema, CounterpartyRoleEndResultSchema } from './actions/counterparty-role-end.ts';
export type CounterpartyRoleEndPayload = typeof CounterpartyRoleEndPayloadSchema.Type;
export {
  CreatePartyRelationshipPayloadSchema,
  CreatePartyRelationshipResultSchema,
} from './domain/relationship-contract.ts';
export type CreatePartyRelationshipPayload = typeof CreatePartyRelationshipPayloadSchema.Type;
export {
  CreatePartyPayloadJsonSchema,
  CreatePartyPayloadSchema,
  CreatePartyResultSchema,
} from './actions/create-party.ts';
export type CreatePartyPayload = typeof CreatePartyPayloadSchema.Type;
export {
  DismissDuplicateCandidatePayloadSchema,
  DismissDuplicateCandidateResultSchema,
} from './actions/dismiss-duplicate-candidate.ts';
export type DismissDuplicateCandidatePayload = typeof DismissDuplicateCandidatePayloadSchema.Type;
export { EndContactPointPayloadSchema, EndContactPointResultSchema } from './actions/end-contact-point.ts';
export type EndContactPointPayload = typeof EndContactPointPayloadSchema.Type;
export {
  EndPartyOfficialIdentifierPayloadSchema,
  EndPartyOfficialIdentifierResultSchema,
} from './actions/end-party-official-identifier.ts';
export type EndPartyOfficialIdentifierPayload = typeof EndPartyOfficialIdentifierPayloadSchema.Type;
export {
  EndPartyRelationshipPayloadSchema,
  ChangePartyRelationshipResultSchema as EndPartyRelationshipResultSchema,
} from './domain/relationship-contract.ts';
export type EndPartyRelationshipPayload = typeof EndPartyRelationshipPayloadSchema.Type;
export {
  MarkDuplicateCandidateNeedsEvidencePayloadSchema,
  MarkDuplicateCandidateNeedsEvidenceResultSchema,
} from './actions/mark-duplicate-candidate-needs-evidence.ts';
export type MarkDuplicateCandidateNeedsEvidencePayload = typeof MarkDuplicateCandidateNeedsEvidencePayloadSchema.Type;
export { MatchPartyPayloadSchema, MatchPartyResultSchema } from './actions/match-party.ts';
export type MatchPartyPayload = typeof MatchPartyPayloadSchema.Type;
export {
  ReplacePartyOfficialIdentifierPayloadSchema,
  ReplacePartyOfficialIdentifierResultSchema,
} from './actions/replace-party-official-identifier.ts';
export type ReplacePartyOfficialIdentifierPayload = typeof ReplacePartyOfficialIdentifierPayloadSchema.Type;
export {
  RequestSearchRebuildPayloadSchema,
  RequestSearchRebuildResultSchema,
} from './actions/request-search-rebuild.ts';
export type RequestSearchRebuildPayload = typeof RequestSearchRebuildPayloadSchema.Type;
export {
  ResolveDuplicateCandidateCreatePayloadSchema,
  ResolveDuplicateCandidateCreateResultSchema,
} from './actions/resolve-duplicate-candidate-create.ts';
export type ResolveDuplicateCandidateCreatePayload = typeof ResolveDuplicateCandidateCreatePayloadSchema.Type;
export {
  ResolveDuplicateCandidateMatchPayloadSchema,
  ResolveDuplicateCandidateMatchResultSchema,
} from './actions/resolve-duplicate-candidate-match.ts';
export type ResolveDuplicateCandidateMatchPayload = typeof ResolveDuplicateCandidateMatchPayloadSchema.Type;
export { UnarchivePartyPayloadSchema, UnarchivePartyResultSchema } from './actions/unarchive-party.ts';
export type UnarchivePartyPayload = typeof UnarchivePartyPayloadSchema.Type;
export { UpdateContactPointPayloadSchema, UpdateContactPointResultSchema } from './actions/update-contact-point.ts';
export type UpdateContactPointPayload = typeof UpdateContactPointPayloadSchema.Type;
export {
  UpdatePartyOfficialIdentifierPayloadSchema,
  UpdatePartyOfficialIdentifierResultSchema,
} from './actions/update-party-official-identifier.ts';
export type UpdatePartyOfficialIdentifierPayload = typeof UpdatePartyOfficialIdentifierPayloadSchema.Type;
export {
  UpdatePartyRelationshipPayloadSchema,
  ChangePartyRelationshipResultSchema as UpdatePartyRelationshipResultSchema,
} from './domain/relationship-contract.ts';
export type UpdatePartyRelationshipPayload = typeof UpdatePartyRelationshipPayloadSchema.Type;
export { UpdatePartyPayloadSchema, UpdatePartyResultSchema } from './actions/update-party.ts';
export type UpdatePartyPayload = typeof UpdatePartyPayloadSchema.Type;

export const PartyCommandInvalidRequestProblemSchema = makeProblemDetailsSchema(
  'PartyCommandInvalidRequestProblem',
  400,
);

/** Converts framework payload decoding failures into the declared RFC 9457 shape. */
export class PartyCommandSchemaErrorMiddleware extends HttpApiMiddleware.Service<PartyCommandSchemaErrorMiddleware>()(
  'party-registry/PartyCommandSchemaErrorMiddleware',
  { error: PartyCommandInvalidRequestProblemSchema },
) {}

export const PartyCommandAuthenticationProblemSchema = makeProblemDetailsSchema(
  'PartyCommandAuthenticationProblem',
  401,
);

export const PartyCommandForbiddenProblemSchema = makeProblemDetailsSchema('PartyCommandForbiddenProblem', 403);

export const PartyCommandNotFoundProblemSchema = makeProblemDetailsSchema('PartyCommandNotFoundProblem', 404);

export const PartyCommandConflictProblemSchema = makeProblemDetailsSchema('PartyCommandConflictProblem', 409, {
  code: Schema.Literals([
    'action_request_hash_conflict',
    'action_invocation_state_invalid',
    'party_evidence_insufficient',
    'party_lifecycle_conflict',
    'party_unarchive_identity_conflict',
    'party_unarchive_identity_ambiguous',
    'party_unarchive_review_required',
    'party_identifier_claim_conflict',
    'party_official_identifier_update_conflict',
    'party_contact_point_already_exists',
    'party_contact_point_revision_conflict',
    'party_contact_point_lifecycle_conflict',
    'party_contact_point_correction_required',
    'party_correction_conflict',
    'counterparty_party_archived',
    'counterparty_role_overlap',
    'counterparty_role_already_ended',
    'counterparty_temporal_conflict',
    'duplicate_candidate_conflict',
    'claim_owned_by_different_party',
    'party_relationship_overlap_conflict',
    'party_relationship_revision_conflict',
    'party_relationship_correction_required',
  ]),
  conflictingRelationshipRefs: Schema.optionalKey(
    Schema.Array(PartyRelationshipRefSchema).check(Schema.isMaxLength(PartyCorrectionConflictRelationshipLimit)),
  ),
});

export const PartyCommandUnprocessableProblemSchema = makeProblemDetailsSchema(
  'PartyCommandUnprocessableProblem',
  422,
  {
    code: Schema.Literals([
      'action_policy_denied',
      'party_evidence_insufficient',
      'party_official_identifier_invalid',
      'party_contact_point_invalid',
      'counterparty_evidence_insufficient',
      'party_relationship_endpoint_type_mismatch',
      'party_relationship_type_unsupported',
      'party_relationship_invalid_interval',
    ]),
  },
);

export const PartyCommandPreconditionRequiredProblemSchema = makeProblemDetailsSchema(
  'PartyCommandPreconditionRequiredProblem',
  428,
);

export const PartyCommandUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'PartyCommandUnavailableProblem',
  503,
);

export const PartyCommandAlreadyCommittedProblemSchema = makeProblemDetailsSchema(
  'PartyCommandAlreadyCommittedProblem',
  409,
  {
    code: Schema.Literal('action_already_committed'),
    invocationId: ActionInvocationIdSchema,
    resolution: Schema.Literal('REFRESH_GOVERNED_READS'),
    retryCommand: Schema.Literal(false),
  },
);

/** Uncertainty is not a retry hint: resolve the durable invocation before any further command. */
export const PartyCommandCommitIndeterminateProblemSchema = makeProblemDetailsSchema(
  'PartyCommandCommitIndeterminateProblem',
  503,
  {
    invocationId: ActionInvocationIdSchema,
    resolution: Schema.Literal('RESOLVE_COMMIT'),
    retryCommand: Schema.Literal(false),
  },
);

export const DuplicateCandidateResolutionActionKeySchema = Schema.Literals([
  'party.registry.resolve-duplicate-candidate-match',
  'party.registry.resolve-duplicate-candidate-create',
  'party.registry.mark-duplicate-candidate-needs-evidence',
  'party.registry.dismiss-duplicate-candidate',
]);

export const ResolvePartyCommandCommitPayloadSchema = Schema.Union([
  Schema.Struct({
    invocationId: ActionInvocationIdSchema,
    actionKey: Schema.optionalKey(Schema.Never),
    idempotencyKey: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    invocationId: Schema.optionalKey(Schema.Never),
    actionKey: Schema.Union([
      Schema.Literals([
        'party.registry.create-party',
        'party.registry.accept-retail-enrollment-evidence',
        'party.registry.counterparty-customer-onboard',
        'party.registry.add-contact-point',
        'party.registry.enroll-retail-customer',
      ]),
      DuplicateCandidateResolutionActionKeySchema,
    ]),
    idempotencyKey: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(200)),
  }),
]);
export type ResolvePartyCommandCommitPayload = typeof ResolvePartyCommandCommitPayloadSchema.Type;

export const ResolvePartyCommandCommitResultSchema = Schema.Union([
  Schema.TaggedStruct('PartyCommandCommitResolution', {
    state: Schema.Literal('NOT_STARTED'),
    retryCommand: Schema.Literal(true),
  }),
  Schema.TaggedStruct('PartyCommandCommitResolution', {
    invocationId: ActionInvocationIdSchema,
    state: Schema.Literal('RETRYABLE'),
    retryCommand: Schema.Literal(true),
  }),
  Schema.TaggedStruct('PartyCommandCommitResolution', {
    invocationId: ActionInvocationIdSchema,
    state: Schema.Literals(['RUNNING', 'REJECTED']),
    retryCommand: Schema.Literal(false),
  }),
  Schema.TaggedStruct('PartyCommandCommitResolution', {
    invocationId: ActionInvocationIdSchema,
    state: Schema.Literal('COMMITTED'),
    retryCommand: Schema.Literal(false),
    createResult: Schema.optionalKey(PartyCreateOutcomeSchema),
  }),
]);
export type ResolvePartyCommandCommitResult = typeof ResolvePartyCommandCommitResultSchema.Type;

export const PartyCommandInternalProblemSchema = makeProblemDetailsSchema('PartyCommandInternalProblem', 500);

export const PartyCommandAliasWriteRejectedProblemSchema = makeProblemDetailsSchema(
  'PartyCommandAliasWriteRejectedProblem',
  409,
  {
    aliasPartyRef: PartyRefSchema,
    canonicalPartyRef: PartyRefSchema,
    code: Schema.Literal('party_alias_write_rejected'),
  },
);

export type PartyCommandProblem =
  | typeof PartyCommandInvalidRequestProblemSchema.Type
  | typeof PartyCommandAuthenticationProblemSchema.Type
  | typeof PartyCommandForbiddenProblemSchema.Type
  | typeof PartyCommandNotFoundProblemSchema.Type
  | typeof PartyCommandConflictProblemSchema.Type
  | typeof PartyCommandUnprocessableProblemSchema.Type
  | typeof PartyCommandPreconditionRequiredProblemSchema.Type
  | typeof PartyCommandUnavailableProblemSchema.Type
  | typeof PartyCommandCommitIndeterminateProblemSchema.Type
  | typeof PartyCommandAlreadyCommittedProblemSchema.Type
  | typeof PartyCommandInternalProblemSchema.Type
  | typeof PartyCommandAliasWriteRejectedProblemSchema.Type;

const commandErrors = [
  PartyCommandInvalidRequestProblemSchema,
  PartyCommandAuthenticationProblemSchema,
  PartyCommandForbiddenProblemSchema,
  PartyCommandNotFoundProblemSchema,
  PartyCommandConflictProblemSchema,
  PartyCommandUnprocessableProblemSchema,
  PartyCommandPreconditionRequiredProblemSchema,
  PartyCommandUnavailableProblemSchema,
  PartyCommandCommitIndeterminateProblemSchema,
  PartyCommandAlreadyCommittedProblemSchema,
  PartyCommandInternalProblemSchema,
  PartyCommandAliasWriteRejectedProblemSchema,
] as const;

/** One closed, statically named HTTP operation per registered Action; no dynamic dispatch envelope. */
export const partyRegistryCommandsApi = HttpApi.make('PartyRegistryCommandsApi').add(
  HttpApiGroup.make('partyCommands')
    .add(
      HttpApiEndpoint.post(
        'acceptRetailEnrollmentEvidence',
        '/party-registry/actions/accept-retail-enrollment-evidence',
        {
          error: commandErrors,
          payload: AcceptRetailEnrollmentEvidencePayloadSchema,
          success: AcceptRetailEnrollmentEvidenceResultSchema,
        },
      ),
    )
    .add(
      HttpApiEndpoint.post('addContactPoint', '/party-registry/actions/add-contact-point', {
        error: commandErrors,
        payload: Schema.toEncoded(AddContactPointPayloadSchema),
        success: AddContactPointResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('addContactPointsBulk', '/party-registry/actions/add-contact-points-bulk', {
        error: commandErrors,
        payload: Schema.toEncoded(AddContactPointsBulkPayloadSchema),
        success: AddContactPointsBulkResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('addPartyOfficialIdentifier', '/party-registry/actions/add-party-official-identifier', {
        error: commandErrors,
        payload: Schema.toEncoded(AddPartyOfficialIdentifierPayloadSchema),
        success: AddPartyOfficialIdentifierResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('archiveParty', '/party-registry/actions/archive-party', {
        error: commandErrors,
        payload: ArchivePartyPayloadSchema,
        success: ArchivePartyResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('confirmDuplicateParties', '/party-registry/actions/confirm-duplicate-parties', {
        error: commandErrors,
        payload: ConfirmDuplicatePartiesPayloadSchema,
        success: ConfirmDuplicatePartiesResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('correctPartyFact', '/party-registry/actions/correct-party-fact', {
        error: commandErrors,
        payload: CorrectPartyFactPayloadSchema,
        success: CorrectPartyFactResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('counterpartyCreate', '/party-registry/actions/counterparty-create', {
        error: commandErrors,
        payload: CounterpartyCreatePayloadSchema,
        success: CounterpartyCreateResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('counterpartyCustomerOnboard', '/party-registry/actions/counterparty-customer-onboard', {
        error: commandErrors,
        payload: CounterpartyCustomerOnboardPayloadSchema,
        success: CounterpartyCustomerOnboardResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('counterpartyRoleAdd', '/party-registry/actions/counterparty-role-add', {
        error: commandErrors,
        payload: CounterpartyRoleAddPayloadSchema,
        success: CounterpartyRoleAddResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('counterpartyRoleEnd', '/party-registry/actions/counterparty-role-end', {
        error: commandErrors,
        payload: CounterpartyRoleEndPayloadSchema,
        success: CounterpartyRoleEndResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('createPartyRelationship', '/party-registry/actions/create-party-relationship', {
        error: commandErrors,
        payload: CreatePartyRelationshipPayloadSchema,
        success: CreatePartyRelationshipResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('createPartiesBulk', '/party-registry/actions/create-parties-bulk', {
        error: commandErrors,
        payload: CreatePartiesBulkPayloadJsonSchema,
        success: CreatePartiesBulkResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('createParty', '/party-registry/actions/create-party', {
        error: commandErrors,
        payload: CreatePartyPayloadJsonSchema,
        success: CreatePartyResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('dismissDuplicateCandidate', '/party-registry/actions/dismiss-duplicate-candidate', {
        error: commandErrors,
        payload: DismissDuplicateCandidatePayloadSchema,
        success: DismissDuplicateCandidateResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('endContactPoint', '/party-registry/actions/end-contact-point', {
        error: commandErrors,
        payload: EndContactPointPayloadSchema,
        success: EndContactPointResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('endPartyOfficialIdentifier', '/party-registry/actions/end-party-official-identifier', {
        error: commandErrors,
        payload: EndPartyOfficialIdentifierPayloadSchema,
        success: EndPartyOfficialIdentifierResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('endPartyRelationship', '/party-registry/actions/end-party-relationship', {
        error: commandErrors,
        payload: EndPartyRelationshipPayloadSchema,
        success: EndPartyRelationshipResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post(
        'markDuplicateCandidateNeedsEvidence',
        '/party-registry/actions/mark-duplicate-candidate-needs-evidence',
        {
          error: commandErrors,
          payload: MarkDuplicateCandidateNeedsEvidencePayloadSchema,
          success: MarkDuplicateCandidateNeedsEvidenceResultSchema,
        },
      ),
    )
    .add(
      HttpApiEndpoint.post('matchParty', '/party-registry/actions/match-party', {
        error: commandErrors,
        payload: MatchPartyPayloadSchema,
        success: MatchPartyResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post(
        'onboardCounterpartyCustomersBulk',
        '/party-registry/actions/onboard-counterparty-customers-bulk',
        {
          error: commandErrors,
          payload: OnboardCounterpartyCustomersBulkPayloadSchema,
          success: OnboardCounterpartyCustomersBulkResultSchema,
        },
      ),
    )
    .add(
      HttpApiEndpoint.post(
        'replacePartyOfficialIdentifier',
        '/party-registry/actions/replace-party-official-identifier',
        {
          error: commandErrors,
          payload: ReplacePartyOfficialIdentifierPayloadSchema,
          success: ReplacePartyOfficialIdentifierResultSchema,
        },
      ),
    )
    .add(
      HttpApiEndpoint.post('requestSearchRebuild', '/party-registry/actions/request-search-rebuild', {
        error: commandErrors,
        payload: RequestSearchRebuildPayloadSchema,
        success: RequestSearchRebuildResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post(
        'resolveDuplicateCandidateCreate',
        '/party-registry/actions/resolve-duplicate-candidate-create',
        {
          error: commandErrors,
          payload: ResolveDuplicateCandidateCreatePayloadSchema,
          success: ResolveDuplicateCandidateCreateResultSchema,
        },
      ),
    )
    .add(
      HttpApiEndpoint.post(
        'resolveDuplicateCandidateMatch',
        '/party-registry/actions/resolve-duplicate-candidate-match',
        {
          error: commandErrors,
          payload: ResolveDuplicateCandidateMatchPayloadSchema,
          success: ResolveDuplicateCandidateMatchResultSchema,
        },
      ),
    )
    .add(
      HttpApiEndpoint.post('unarchiveParty', '/party-registry/actions/unarchive-party', {
        error: commandErrors,
        payload: UnarchivePartyPayloadSchema,
        success: UnarchivePartyResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('updateContactPoint', '/party-registry/actions/update-contact-point', {
        error: commandErrors,
        payload: UpdateContactPointPayloadSchema,
        success: UpdateContactPointResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post(
        'updatePartyOfficialIdentifier',
        '/party-registry/actions/update-party-official-identifier',
        {
          error: commandErrors,
          payload: UpdatePartyOfficialIdentifierPayloadSchema,
          success: UpdatePartyOfficialIdentifierResultSchema,
        },
      ),
    )
    .add(
      HttpApiEndpoint.post('updatePartyRelationship', '/party-registry/actions/update-party-relationship', {
        error: commandErrors,
        payload: UpdatePartyRelationshipPayloadSchema,
        success: UpdatePartyRelationshipResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('updateParty', '/party-registry/actions/update-party', {
        error: commandErrors,
        payload: Schema.toEncoded(UpdatePartyPayloadSchema),
        success: UpdatePartyResultSchema,
      }),
    )
    .add(
      HttpApiEndpoint.post('updatePartiesBulk', '/party-registry/actions/update-parties-bulk', {
        error: commandErrors,
        payload: Schema.toEncoded(UpdatePartiesBulkPayloadSchema),
        success: UpdatePartiesBulkResultSchema,
      }),
    )
    .middleware(PartyCommandSchemaErrorMiddleware),
);

/** Resolves only a durable invocation's commit state through Core; never dispatches an Action. */
export const partyRegistryCommandRecoveryApi = HttpApi.make('PartyRegistryCommandRecoveryApi').add(
  HttpApiGroup.make('partyCommandRecovery')
    .add(
      HttpApiEndpoint.post('resolve', '/party-registry/action-commits/resolve', {
        error: [
          PartyCommandInvalidRequestProblemSchema,
          PartyCommandAuthenticationProblemSchema,
          PartyCommandForbiddenProblemSchema,
          PartyCommandNotFoundProblemSchema,
          PartyCommandConflictProblemSchema,
          PartyCommandUnavailableProblemSchema,
          PartyCommandCommitIndeterminateProblemSchema,
          PartyCommandInternalProblemSchema,
        ],
        payload: ResolvePartyCommandCommitPayloadSchema,
        success: ResolvePartyCommandCommitResultSchema,
      }),
    )
    .middleware(PartyCommandSchemaErrorMiddleware),
);
