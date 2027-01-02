import { acceptRetailEnrollmentEvidenceAction } from '../src/actions/accept-retail-enrollment-evidence.action.ts';
import { addContactPointAction } from '../src/actions/add-contact-point.action.ts';
import { addPartyOfficialIdentifierAction } from '../src/actions/add-party-official-identifier.action.ts';
import { archivePartyAction } from '../src/actions/archive-party.action.ts';
import { confirmDuplicatePartiesAction } from '../src/actions/confirm-duplicate-parties.action.ts';
import { correctPartyFactAction } from '../src/actions/correct-party-fact.action.ts';
import { counterpartyCustomerOnboardAction } from '../src/actions/counterparty-customer-onboard.action.ts';
import { counterpartyCreateAction } from '../src/actions/counterparty-create.action.ts';
import { counterpartyRoleAddAction } from '../src/actions/counterparty-role-add.action.ts';
import { counterpartyRoleEndAction } from '../src/actions/counterparty-role-end.action.ts';
import { createPartyRelationshipAction } from '../src/actions/create-party-relationship.action.ts';
import { createPartiesBulkAction } from '../src/actions/create-parties-bulk.action.ts';
import { createPartyAction } from '../src/actions/create-party.action.ts';
import { dismissDuplicateCandidateAction } from '../src/actions/dismiss-duplicate-candidate.action.ts';
import { endContactPointAction } from '../src/actions/end-contact-point.action.ts';
import { endPartyOfficialIdentifierAction } from '../src/actions/end-party-official-identifier.action.ts';
import { endPartyRelationshipAction } from '../src/actions/end-party-relationship.action.ts';
import { markDuplicateCandidateNeedsEvidenceAction } from '../src/actions/mark-duplicate-candidate-needs-evidence.action.ts';
import { matchPartyAction } from '../src/actions/match-party.action.ts';
import { addContactPointsBulkAction } from '../src/actions/add-contact-points-bulk.action.ts';
import { updatePartiesBulkAction } from '../src/actions/update-parties-bulk.action.ts';
import { onboardCounterpartyCustomersBulkAction } from '../src/actions/onboard-counterparty-customers-bulk.action.ts';
import { replacePartyOfficialIdentifierAction } from '../src/actions/replace-party-official-identifier.action.ts';
import { requestSearchRebuildAction } from '../src/actions/request-search-rebuild.action.ts';
import { resolveDuplicateCandidateCreateAction } from '../src/actions/resolve-duplicate-candidate-create.action.ts';
import { resolveDuplicateCandidateMatchAction } from '../src/actions/resolve-duplicate-candidate-match.action.ts';
import { unarchivePartyAction } from '../src/actions/unarchive-party.action.ts';
import { updateContactPointAction } from '../src/actions/update-contact-point.action.ts';
import { updatePartyOfficialIdentifierAction } from '../src/actions/update-party-official-identifier.action.ts';
import { updatePartyRelationshipAction } from '../src/actions/update-party-relationship.action.ts';
import { updatePartyAction } from '../src/actions/update-party.action.ts';

// New generated registrations have one sorted owner-local composition slot. The HTTP group stays
// explicit in party-command-server.ts; problem typing derives from this same catalog.
export const partyCommandRegistrations = {
  acceptRetailEnrollmentEvidence: acceptRetailEnrollmentEvidenceAction,
  addContactPoint: addContactPointAction,
  addContactPointsBulk: addContactPointsBulkAction,
  addPartyOfficialIdentifier: addPartyOfficialIdentifierAction,
  archiveParty: archivePartyAction,
  confirmDuplicateParties: confirmDuplicatePartiesAction,
  correctPartyFact: correctPartyFactAction,
  counterpartyCustomerOnboard: counterpartyCustomerOnboardAction,
  counterpartyCreate: counterpartyCreateAction,
  counterpartyRoleAdd: counterpartyRoleAddAction,
  counterpartyRoleEnd: counterpartyRoleEndAction,
  createPartiesBulk: createPartiesBulkAction,
  createParty: createPartyAction,
  createPartyRelationship: createPartyRelationshipAction,
  dismissDuplicateCandidate: dismissDuplicateCandidateAction,
  endContactPoint: endContactPointAction,
  endPartyOfficialIdentifier: endPartyOfficialIdentifierAction,
  endPartyRelationship: endPartyRelationshipAction,
  markDuplicateCandidateNeedsEvidence: markDuplicateCandidateNeedsEvidenceAction,
  matchParty: matchPartyAction,
  onboardCounterpartyCustomersBulk: onboardCounterpartyCustomersBulkAction,
  replacePartyOfficialIdentifier: replacePartyOfficialIdentifierAction,
  requestSearchRebuild: requestSearchRebuildAction,
  resolveDuplicateCandidateCreate: resolveDuplicateCandidateCreateAction,
  resolveDuplicateCandidateMatch: resolveDuplicateCandidateMatchAction,
  unarchiveParty: unarchivePartyAction,
  updateContactPoint: updateContactPointAction,
  updatePartiesBulk: updatePartiesBulkAction,
  updateParty: updatePartyAction,
  updatePartyOfficialIdentifier: updatePartyOfficialIdentifierAction,
  updatePartyRelationship: updatePartyRelationshipAction,
} as const;
