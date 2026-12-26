import { SYMMY_BATCH_MAX_PLAN_ITEMS, symmyCustomerSourceRecordId } from '@app/shared-contracts/symmy';
import {
  OrganizationBusinessCounterpartyContextReason,
  OrganizationBusinessCustomerRoleReason,
  OrganizationBusinessSourceStatement,
} from '@app/party-registry/apis/organization-record-facts';
import { Array as EffectArray, DateTime, Effect, Match, Option, Schema } from 'effect';

import {
  SYMMY_ADDRESS_REASON,
  SYMMY_CONTACT_PROVENANCE,
  SYMMY_COUNTERPARTY_PROVENANCE_METHOD,
  SYMMY_CUSTOMER_EVIDENCE_METHOD,
  SYMMY_CUSTOMER_DIC_EFFECT_KEY,
  SYMMY_CUSTOMER_EVIDENCE_REF,
  SYMMY_CUSTOMER_NAMES_EFFECT_KEY,
  SYMMY_CUSTOMER_PARTY_EFFECT_KEY,
  SYMMY_CUSTOMER_PERSON_STATEMENT,
  SYMMY_CUSTOMER_SOURCE_REVISION_STEM,
  SYMMY_EFFECT_ASSIGNED_AT_ADMISSION,
  symmyCustomerChildSeed,
  symmyCustomerDicOccurrence,
  symmyCustomerNamesOccurrence,
  symmyCustomerOccurrenceSeed,
} from '../../shared/domain/symmy-customer-batch.ts';
import type {
  SymmyCustomerAddress,
  SymmyCustomerContact,
  SymmyCustomerRow,
  SymmyCustomerRows,
} from '../../shared/domain/symmy-customer-batch.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyCustomerFact, SymmyCustomerFacts } from '../../shared/domain/symmy-customer-facts.ts';
import { uuidFromDigest } from './derived-identity.ts';
import { symmyAddressChanges } from './symmy-customer-address-changes.ts';
import type { SymmyAddressChange } from './symmy-customer-address-changes.ts';
import { symmyContactChanges } from './symmy-customer-contact-changes.ts';
import type { SymmyContactChange } from './symmy-customer-contact-changes.ts';
import { enrolledItem } from './symmy-price-list-plan.ts';
import type { Digest } from './symmy-price-list-plan.ts';

const party = 'party.registry';
const commerce = 'commerce.customer-context';
const operation = (moduleId: string, entrypointKey: string) =>
  ({ entrypointKey, moduleId, schemaVersion: '1' }) as const;
export const createPartyOperation = operation(party, 'party.registry.create-party');
export const updatePartyOperation = operation(party, 'party.registry.update-party');
export const addContactOperation = operation(party, 'party.registry.add-contact-point');
export const buyerVatOperation = operation('commerce.tax', 'commerce.tax.import-buyer-vat-status');
export const onboardOperation = operation(party, 'party.registry.counterparty-customer-onboard');
export const retailProfileOperation = operation(commerce, 'commerce.customer-context.ensure-retail-customer-profile');
export const counterpartyProfileOperation = operation(
  commerce,
  'commerce.customer-context.create-counterparty-purchasing-profile',
);
export const addAddressOperation = operation(commerce, 'commerce.customer-context.add-saved-address');
export const organizationIcoOperation = operation(
  commerce,
  'commerce.customer-context.change-organization-customer-profile-ico',
);
export const replaceIdentifierOperation = operation(party, 'party.registry.replace-party-official-identifier');
export const updateContactOperation = operation(party, 'party.registry.update-contact-point');
export const endContactOperation = operation(party, 'party.registry.end-contact-point');
export const updateAddressOperation = operation(commerce, 'commerce.customer-context.update-saved-address');
export const removeAddressOperation = operation(commerce, 'commerce.customer-context.remove-saved-address');
export const setCustomerNoteOperation = operation(commerce, 'commerce.customer-context.set-customer-profile-note');

/** The customers need more plan items than one plan holds: their contacts and addresses to remove count too. */
export class SymmyCustomerPlanLimitError extends Schema.TaggedError<SymmyCustomerPlanLimitError>()(
  'SymmyCustomerPlanLimitError',
  {},
) {}

const partyKey = SYMMY_CUSTOMER_PARTY_EFFECT_KEY;
const namesKey = SYMMY_CUSTOMER_NAMES_EFFECT_KEY;
const dicKey = SYMMY_CUSTOMER_DIC_EFFECT_KEY;
const retailProfileKey = 'retail-profile';
const onboardKey = 'counterparty-onboard';
const counterpartyProfileKey = 'counterparty-profile';
const addressKey = 'address-add';
const contactKey = 'contact-add';
const icoKey = 'ico-set';
const noteKey = 'profile-note';
const contactReason = 'The qualified Symmy source states another contact point';
const contactEndReason = 'The qualified Symmy source no longer states this contact point';
const addressChangeReason = 'Qualified Symmy source states another postal address';
const addressRemovalReason = 'Qualified Symmy source no longer states this postal address';
/** A source record id the owners accept: bounded to the Party source identifier and free of surrounding blanks. */

type TemplateSource = SymmyFixtureExecutionPlan['items'][number]['source'];

/** The route facts every customer shares: the source it enrolls, its authority, the selling legal entity and the instant. */
interface CustomerContext {
  /** True when the route enrolls the company ICO change for the customer source: only then an ICO can be written. */
  readonly icoEnrolled: boolean;
  readonly legalEntityRef: {
    readonly moduleId: 'core.identity';
    readonly resourceId: string;
    readonly resourceType: 'core.identity.legal-entity';
    readonly tenantId: string;
  };
  readonly mappingRevision: string;
  readonly observation: DateTime.Utc;
  readonly order: number;
  readonly revision: string;
  readonly routeId: string;
  readonly routeRevision: string;
  readonly source: TemplateSource;
}

/** The authority of the source route the owners enrolled: it is the route identity of every source assertion. */
export interface SymmyCustomerSourceAuthority {
  readonly mappingRevision: string;
  readonly routeId: string;
  readonly routeRevision: string;
}

/** A literal key that only exists when it has a value, so no absent value is ever written as undefined. */
const present = <Value>(key: string, value: Value | undefined): Readonly<Record<string, Value>> =>
  value === undefined ? {} : { [key]: value };

interface ItemFacts {
  readonly context: CustomerContext;
  readonly held: SymmyCustomerFact | undefined;
  readonly occurrenceId: string;
  readonly recordId: string;
}

/** The instant of the first admission in the owners' canonical form. */
const observedAt = (facts: ItemFacts): string => DateTime.formatIso(facts.context.observation);
const itemSource = (facts: ItemFacts) => ({
  entityKind: facts.context.source.entityKind,
  issuerId: facts.context.source.issuerId,
  sourceNamespace: facts.context.source.sourceNamespace,
  sourceRecordId: facts.recordId,
});

const sourceIdentity = (facts: ItemFacts) => ({
  issuer: facts.context.source.issuerId,
  namespace: facts.context.source.sourceNamespace,
  recordType: facts.context.source.entityKind,
  routeRef: facts.context.routeId,
});
const sourceReference = (facts: ItemFacts) => ({
  occurrenceId: facts.occurrenceId,
  recordId: facts.recordId,
  source: sourceIdentity(facts),
});
/** The profile source assertion: its order and revision advance with each admission, as the owner requires. */
const profileSource = (facts: ItemFacts) => ({
  effectId: SYMMY_EFFECT_ASSIGNED_AT_ADMISSION,
  issuer: facts.context.source.issuerId,
  mappingRevision: facts.context.mappingRevision,
  namespace: facts.context.source.sourceNamespace,
  occurrenceId: facts.occurrenceId,
  order: facts.context.order,
  recordId: facts.recordId,
  recordType: facts.context.source.entityKind,
  revision: facts.context.revision,
  route: { id: facts.context.routeId, revision: facts.context.routeRevision },
});
const profileSubject = (facts: ItemFacts, kind: 'COUNTERPARTY' | 'RETAIL') => ({
  kind,
  sellingLegalEntityRef: facts.context.legalEntityRef,
});

/** The distinct DIC values a row states; Party holds one. */
const statedDics = (row: SymmyCustomerRow): readonly string[] =>
  EffectArray.dedupe(
    row.officialIdentifiers.flatMap(({ identifierType, value }) => (identifierType === 'CZ_DIC' ? [value] : [])),
  );

const partyCreateIntent = (facts: ItemFacts, row: SymmyCustomerRow) => {
  const [dic, another] = statedDics(row);
  const identifiers = dic === undefined || another !== undefined ? [] : [{ identifierType: 'CZ_DIC', value: dic }];
  const evidence = {
    kind: 'CLIENT_SOURCE_ASSERTION',
    observedSubject: row.kind,
    occurrenceId: facts.occurrenceId,
    recordId: facts.recordId,
    source: sourceIdentity(facts),
    sourceObservedAt: observedAt(facts),
    statement: row.kind === 'PERSON' ? SYMMY_CUSTOMER_PERSON_STATEMENT : OrganizationBusinessSourceStatement,
    subjectKey: facts.recordId,
  };
  const names =
    row.kind === 'PERSON' ? { firstName: row.firstName, lastName: row.lastName } : { businessName: row.businessName };
  return {
    _tag: 'PartyCreate',
    payload: {
      candidate: {
        ...names,
        evidenceRefs: row.kind === 'PERSON' ? [SYMMY_CUSTOMER_EVIDENCE_REF] : [],
        officialIdentifiers: identifiers,
        partyType: row.kind,
        provenance: { method: 'CLIENT_SOURCE_ASSERTION', source: facts.context.routeId },
        subjectEvidence: [evidence],
        validFrom: observedAt(facts),
      },
    },
  };
};

/** Party never updates a matched Party on create, so the ERP's names are written by an effect of their own. */
const namesEffect = (facts: ItemFacts, row: SymmyCustomerRow, itemKey: string) => {
  const { candidate } = partyCreateIntent(
    { ...facts, occurrenceId: symmyCustomerNamesOccurrence(facts.occurrenceId) },
    row,
  ).payload;
  const names =
    row.kind === 'PERSON' ? { firstName: row.firstName, lastName: row.lastName } : { businessName: row.businessName };
  return {
    dependsOn: [partyKey],
    effectKey: namesKey,
    intent: {
      _tag: 'AlignPartyNamesFromParty',
      fromPartyEffect: { effectKey: partyKey, itemKey },
      payload: {
        ...names,
        provenanceMethod: candidate.provenance.method,
        provenanceSource: candidate.provenance.source,
        subjectEvidence: candidate.subjectEvidence,
        validFrom: candidate.validFrom,
      },
      sourceReference: sourceReference(facts),
    },
    operation: updatePartyOperation,
  };
};

/**
 * A Party that already existed does not take the DIC of a create, so a DIC that differs or is new is written by an
 * effect of its own, as is one the record wrote and no longer sends. A DIC somebody else wrote is never ended. Two
 * different DICs of one record are not written.
 */
const dicEffects = (facts: ItemFacts, row: SymmyCustomerRow, itemKey: string) => {
  const [dic, another] = statedDics(row);
  if (another !== undefined || (dic === undefined && facts.held?.ownsTaxIdentifier !== true)) {
    return [];
  }
  const { candidate } = partyCreateIntent(facts, row).payload;
  return [
    {
      dependsOn: [partyKey],
      effectKey: dicKey,
      intent: {
        _tag: 'ReplaceOfficialIdentifierFromParty',
        fromPartyEffect: { effectKey: partyKey, itemKey },
        payload: {
          ...present('value', dic),
          effectiveAt: observedAt(facts),
          identifierType: 'CZ_DIC',
          provenanceMethod: candidate.provenance.method,
          provenanceSource: candidate.provenance.source,
          sourceReference: {
            ...sourceReference(facts),
            occurrenceId: symmyCustomerDicOccurrence(facts.occurrenceId),
          },
        },
        sourceReference: sourceReference(facts),
      },
      operation: replaceIdentifierOperation,
    },
  ];
};

/** The one ICO an organization states, or none when it states none or states two different ones. */
const organizationIco = (row: SymmyCustomerRow): Option.Option<string> => {
  const values = row.officialIdentifiers.flatMap(({ identifierType, value }) =>
    identifierType === 'ICO' ? [value] : [],
  );
  const distinct = EffectArray.dedupeWith(values, (left, right) => left.padStart(8, '0') === right.padStart(8, '0'));
  const [only] = distinct;
  return row.kind === 'ORGANIZATION' && distinct.length === 1 && only !== undefined ? Option.some(only) : Option.none();
};

/** The company ICO goes to the profile the same job creates, as the first assertion of that profile. */
const icoEffect = (facts: ItemFacts, itemKey: string, ico: string) => ({
  dependsOn: [counterpartyProfileKey],
  effectKey: icoKey,
  intent: {
    _tag: 'OrganizationCustomerProfileIcoFromProfileEffect',
    fromProfileEffect: { effectKey: counterpartyProfileKey, itemKey },
    payload: {
      countryCode: 'CZ',
      effectiveAt: observedAt(facts),
      expectedRevision: 0,
      identifier: { identifierType: 'ICO', value: ico },
      operation: 'SET',
      originalInput: ico,
    },
    sourceReference: sourceReference(facts),
  },
  operation: organizationIcoOperation,
});

/** A company ICO the source no longer states is ended on the profile the same job ensures. */
const icoEndEffect = (facts: ItemFacts, itemKey: string, expectedRevision: number) => ({
  dependsOn: [counterpartyProfileKey],
  effectKey: icoKey,
  intent: {
    _tag: 'OrganizationCustomerProfileIcoFromProfileEffect',
    fromProfileEffect: { effectKey: counterpartyProfileKey, itemKey },
    payload: { countryCode: 'CZ', effectiveAt: observedAt(facts), expectedRevision, operation: 'END' },
    sourceReference: sourceReference(facts),
  },
  operation: organizationIcoOperation,
});

const icoEffects = (facts: ItemFacts, row: SymmyCustomerRow, itemKey: string) => {
  if (!facts.context.icoEnrolled) {
    return [];
  }
  return Option.match(organizationIco(row), {
    onNone: () =>
      facts.held?.ico === undefined ||
      facts.held.icoRevision === undefined ||
      row.officialIdentifiers.some(({ identifierType }) => identifierType === 'ICO')
        ? []
        : [icoEndEffect(facts, itemKey, facts.held.icoRevision)],
    onSome: (ico) => [icoEffect(facts, itemKey, ico)],
  });
};

/** The note of the profile; a note the source no longer sends is cleared, an equal one is not written again. */
const noteEffects = (facts: ItemFacts, row: SymmyCustomerRow, itemKey: string) => {
  if (row.note === facts.held?.note) {
    return [];
  }
  const profile = { effectKey: row.kind === 'PERSON' ? retailProfileKey : counterpartyProfileKey, itemKey };
  return [
    {
      dependsOn: [profile.effectKey],
      effectKey: noteKey,
      intent: {
        _tag: 'SetCustomerProfileNoteFromProfileEffect',
        fromProfileEffect: profile,
        payload: { ...present('note', row.note), source: profileSource(facts) },
      },
      operation: setCustomerNoteOperation,
    },
  ];
};

const profileEffects = (facts: ItemFacts, row: SymmyCustomerRow, itemKey: string) => {
  if (row.kind === 'PERSON') {
    return [
      {
        dependsOn: [partyKey],
        effectKey: retailProfileKey,
        intent: {
          _tag: 'EnsureRetailProfileFromParty',
          fromPartyEffect: { effectKey: partyKey, itemKey },
          payload: {
            effectiveAt: observedAt(facts),
            partySourceReference: sourceReference(facts),
            source: profileSource(facts),
            subject: profileSubject(facts, 'RETAIL'),
            trigger: 'AUTHORIZED_ONBOARDING',
          },
        },
        operation: retailProfileOperation,
      },
    ];
  }
  const provenance = { evidenceReference: facts.recordId, source: facts.context.routeId };
  return [
    {
      dependsOn: [partyKey],
      effectKey: onboardKey,
      intent: {
        _tag: 'OnboardCounterpartyCustomerFromParty',
        fromPartyEffect: { effectKey: partyKey, itemKey },
        payload: {
          counterpartyProvenance: {
            ...provenance,
            method: SYMMY_COUNTERPARTY_PROVENANCE_METHOD,
            reason: OrganizationBusinessCounterpartyContextReason,
          },
          customerEvidence: {
            ...provenance,
            method: SYMMY_CUSTOMER_EVIDENCE_METHOD,
            reason: OrganizationBusinessCustomerRoleReason,
          },
          sourceReference: sourceReference(facts),
          validFrom: observedAt(facts),
        },
      },
      operation: onboardOperation,
    },
    {
      dependsOn: [onboardKey],
      effectKey: counterpartyProfileKey,
      intent: {
        _tag: 'CreateCounterpartyProfileFromCounterparty',
        fromCounterpartyEffect: { effectKey: onboardKey, itemKey },
        payload: {
          effectiveAt: observedAt(facts),
          partySourceReference: sourceReference(facts),
          source: profileSource(facts),
          subject: profileSubject(facts, 'COUNTERPARTY'),
          trigger: 'AUTHORIZED_ONBOARDING',
        },
      },
      operation: counterpartyProfileOperation,
    },
    ...icoEffects(facts, row, itemKey),
    ...(row.vatPayer === undefined
      ? []
      : [
          {
            dependsOn: [onboardKey, counterpartyProfileKey],
            effectKey: 'buyer-vat-status',
            intent: {
              _tag: 'ImportBuyerVatStatusFromCounterparty',
              fromCounterpartyEffect: { effectKey: onboardKey, itemKey },
              payload: {
                issuerId: facts.context.source.issuerId,
                observedAt: observedAt(facts),
                routeId: facts.context.routeId,
                sourceNamespace: facts.context.source.sourceNamespace,
                sourceRecordId: facts.recordId,
                sourceRevision: facts.context.revision,
                vatPayer: row.vatPayer,
              },
            },
            operation: buyerVatOperation,
          },
        ]),
  ];
};

/** One contact or address of one customer: its own source record, occurrence and item. */
interface ChildItem {
  readonly customerItemKey: string;
  readonly facts: ItemFacts;
  readonly itemKey: string;
}

/** Every child follows its customer, so its Privacy admission belongs to that customer. */
const customerParty = ({ customerItemKey }: ChildItem) => ({ effectKey: partyKey, itemKey: customerItemKey });

const childItem = <Effected>(child: ChildItem, effect: Effected) => ({
  effects: [effect],
  itemKey: child.itemKey,
  source: itemSource(child.facts),
  sourceOccurrenceId: child.facts.occurrenceId,
});

const duplicateItem = (child: ChildItem, enrolled: ReturnType<typeof operation>) =>
  childItem(child, {
    dependsOn: [customerParty(child)],
    effectKey: 'duplicate',
    intent: { _tag: 'NoOwnerWrite', sourceReference: sourceReference(child.facts), status: 'duplicate' },
    operation: enrolled,
  });

const privacyClassificationOf = (row: SymmyCustomerRow) => (row.kind === 'PERSON' ? 'PERSONAL' : 'BUSINESS_SENSITIVE');

const addContactItem = (child: ChildItem, row: SymmyCustomerRow, contact: SymmyCustomerContact) =>
  childItem(child, {
    dependsOn: [customerParty(child)],
    effectKey: contactKey,
    intent: {
      _tag: 'AddPartyContactPointFromParty',
      fromPartyEffect: customerParty(child),
      payload: {
        contactPoint: contact,
        privacyClassification: privacyClassificationOf(row),
        provenance: SYMMY_CONTACT_PROVENANCE,
        sourceReference: sourceReference(child.facts),
        validFrom: observedAt(child.facts),
      },
    },
    operation: addContactOperation,
  });

const updateContactItem = (
  child: ChildItem,
  row: SymmyCustomerRow,
  change: Extract<SymmyContactChange, { readonly _tag: 'Update' }>,
) =>
  childItem(child, {
    dependsOn: [customerParty(child)],
    effectKey: 'contact-update',
    intent: {
      _tag: 'UpdatePartyContactPoint',
      payload: {
        change: {
          evidenceReferences: [child.facts.recordId],
          reason: contactReason,
          replacement: {
            contactPoint: change.contact,
            privacyClassification: privacyClassificationOf(row),
            provenance: SYMMY_CONTACT_PROVENANCE,
            validFrom: observedAt(child.facts),
          },
          type: 'CORRECT_CONTACT_POINT',
        },
        contactPointRef: change.held.contactPointRef,
        expectedRevision: change.held.revision,
        provenance: SYMMY_CONTACT_PROVENANCE,
        sourceReference: sourceReference(child.facts),
      },
    },
    operation: updateContactOperation,
    originalTarget: change.held.contactPointRef,
  });

const endContactItem = (child: ChildItem, change: Extract<SymmyContactChange, { readonly _tag: 'End' }>) =>
  childItem(child, {
    dependsOn: [customerParty(child)],
    effectKey: 'contact-end',
    intent: {
      _tag: 'EndPartyContactPoint',
      payload: {
        contactPointRef: change.held.contactPointRef,
        effectiveEnd: observedAt(child.facts),
        provenance: SYMMY_CONTACT_PROVENANCE,
        reason: contactEndReason,
        sourceReference: sourceReference(child.facts),
        target: { type: 'WHOLE_CONTACT_POINT' },
      },
    },
    operation: endContactOperation,
    originalTarget: change.held.contactPointRef,
  });

const addressSource = (
  facts: ItemFacts,
  purposes: SymmyCustomerAddress['purposes'],
  order: number,
  nativeAddressId?: string,
) => ({
  ...present('nativeAddressId', nativeAddressId),
  effectId: SYMMY_EFFECT_ASSIGNED_AT_ADMISSION,
  identity: { ...sourceIdentity(facts), occurrenceId: facts.occurrenceId, recordId: facts.recordId },
  mappingRevision: facts.context.mappingRevision,
  order,
  purposes,
  revision: facts.context.revision,
  routeRevision: facts.context.routeRevision,
});
/** Each admission is a later assertion than the one the record holds. */
const nextOrder = (facts: ItemFacts, held: number | undefined): number =>
  held === undefined ? facts.context.order : Math.max(facts.context.order, held + 1);

const recipient = (address: SymmyCustomerAddress) => ({
  ...present('companyName', address.companyName),
  ...present('phone', address.phone),
  ...present('recipientName', address.recipientName),
});

const addAddressItem = (
  child: ChildItem,
  row: SymmyCustomerRow,
  change: Extract<SymmyAddressChange, { readonly _tag: 'Add' }>,
) => {
  const { customerItemKey, facts } = child;
  const { address } = change;
  const payload = {
    ...present('label', address.label),
    ...recipient(address),
    postalAddress: address.postalAddress,
    purposes: address.purposes,
    reason: SYMMY_ADDRESS_REASON,
    source: addressSource(facts, address.purposes, nextOrder(facts, change.after)),
  };
  const profile = {
    effectKey: row.kind === 'PERSON' ? retailProfileKey : counterpartyProfileKey,
    itemKey: customerItemKey,
  };
  const counterparty = { effectKey: onboardKey, itemKey: customerItemKey };
  return childItem(child, {
    dependsOn: row.kind === 'PERSON' ? [profile] : [counterparty, profile],
    effectKey: addressKey,
    intent:
      row.kind === 'PERSON'
        ? { _tag: 'AddSavedRetailAddressFromProfileEffect', fromProfileEffect: profile, payload }
        : {
            _tag: 'AddSavedCounterpartyAddressFromProfileEffect',
            fromCounterpartyEffect: counterparty,
            fromProfileEffect: profile,
            payload,
          },
    operation: addAddressOperation,
  });
};

/** An update states every fact of the address: a recipient fact the row lacks is cleared. */
const updateAddressItem = (
  child: ChildItem,
  held: SymmyCustomerFact,
  change: Extract<SymmyAddressChange, { readonly _tag: 'Update' }>,
) => {
  const { address } = change;
  const { savedAddressRef } = change.held;
  return childItem(child, {
    dependsOn: [customerParty(child)],
    effectKey: 'address-update',
    intent: {
      _tag: 'UpdateSavedAddress',
      payload: {
        ...present('label', address.label),
        ...present(
          'sourceTransition',
          change.held.originKind === 'PARTY_BACKED' ? { fromKind: 'PARTY_BACKED', toKind: 'COMMERCE_ONLY' } : undefined,
        ),
        expectedRevision: change.held.revision,
        origin: { kind: 'COMMERCE_ONLY', postalAddress: address.postalAddress },
        profile: held.profile,
        purposes: address.purposes,
        reason: addressChangeReason,
        recipient: recipient(address),
        savedAddressRef,
        source: addressSource(
          child.facts,
          address.purposes,
          nextOrder(child.facts, change.held.sourceOrder),
          savedAddressRef.resourceId,
        ),
      },
    },
    operation: updateAddressOperation,
    originalTarget: savedAddressRef,
  });
};

const removeAddressItem = (
  child: ChildItem,
  held: SymmyCustomerFact,
  change: Extract<SymmyAddressChange, { readonly _tag: 'Remove' }>,
) => {
  const { savedAddressRef } = change.held;
  return childItem(child, {
    dependsOn: [customerParty(child)],
    effectKey: 'address-remove',
    intent: {
      _tag: 'RemoveSavedAddress',
      payload: {
        expectedRevision: change.held.revision,
        profile: held.profile,
        reason: addressRemovalReason,
        savedAddressRef,
        source: addressSource(
          child.facts,
          change.held.purposes,
          nextOrder(child.facts, change.held.sourceOrder),
          savedAddressRef.resourceId,
        ),
      },
    },
    operation: removeAddressOperation,
    originalTarget: savedAddressRef,
  });
};

/** An ICO the item does not write, or two different DICs, are reported instead of dropped. */
const identifierUnwritten = (facts: ItemFacts, row: SymmyCustomerRow) =>
  statedDics(row).length > 1 ||
  (row.officialIdentifiers.some(({ identifierType }) => identifierType === 'ICO') &&
    !(facts.context.icoEnrolled && Option.isSome(organizationIco(row))));

const customerItem = (facts: ItemFacts, row: SymmyCustomerRow, itemKey: string) => ({
  effects: [
    {
      effectKey: partyKey,
      intent: partyCreateIntent(facts, row),
      operation: createPartyOperation,
    },
    namesEffect(facts, row, itemKey),
    ...dicEffects(facts, row, itemKey),
    ...profileEffects(facts, row, itemKey),
    ...noteEffects(facts, row, itemKey),
  ],
  itemKey,
  source: itemSource(facts),
  sourceOccurrenceId: facts.occurrenceId,
  ...present(
    'unsupportedBranches',
    identifierUnwritten(facts, row) ? [{ branchKey: 'identifier', kind: 'IdentifierHint' }] : undefined,
  ),
});

interface CustomerFacts<Failure> {
  readonly context: CustomerContext;
  readonly digest: Digest<Failure>;
  /** What the owners hold for a customer that already has a profile. */
  readonly held: SymmyCustomerFact | undefined;
  readonly idempotencyKey: string;
  readonly index: number;
  readonly row: SymmyCustomerRow;
}

/** The same request key and item always name the same occurrence. */
const occurrenceOf = <Failure>(digest: Digest<Failure>, idempotencyKey: string, itemKey: string) =>
  digest(symmyCustomerOccurrenceSeed(idempotencyKey, itemKey)).pipe(Effect.map(uuidFromDigest));

/** One customer item and the items of the contacts and addresses that differ from what the owners hold. */
const buildCustomer = Effect.fn('SymmyCustomerPlan.customer')(function* buildCustomer<Failure>(
  facts: CustomerFacts<Failure>,
) {
  const { context, digest, held, idempotencyKey, index, row } = facts;
  const itemKey = `customer-${index}`;
  const recordId = yield* symmyCustomerSourceRecordId(row.customerId, digest);
  const customerDigest = yield* digest(symmyCustomerChildSeed(recordId));
  const customer = customerItem(
    { context, held, occurrenceId: yield* occurrenceOf(digest, idempotencyKey, itemKey), recordId },
    row,
    itemKey,
  );
  const child = Effect.fn('SymmyCustomerPlan.child')(function* buildChild(childKey: string, childRecordId: string) {
    return {
      customerItemKey: itemKey,
      facts: {
        context,
        held,
        occurrenceId: yield* occurrenceOf(digest, idempotencyKey, childKey),
        recordId: childRecordId,
      },
      itemKey: childKey,
    };
  });
  const contacts = yield* Effect.forEach(
    symmyContactChanges({ contacts: row.contacts, customerDigest, held: held?.contacts ?? [] }),
    Effect.fn('SymmyCustomerPlan.contact')(function* buildContact(change, position) {
      const childKey = `contact-${index}-${position}`;
      return yield* Match.value(change).pipe(
        Match.tagsExhaustive({
          Add: (added) =>
            child(childKey, added.recordId).pipe(Effect.map((next) => addContactItem(next, row, added.contact))),
          Duplicate: (again) =>
            child(childKey, again.recordId).pipe(Effect.map((next) => duplicateItem(next, addContactOperation))),
          End: (ended) => child(childKey, ended.held.recordId).pipe(Effect.map((next) => endContactItem(next, ended))),
          Update: (updated) =>
            child(childKey, updated.held.recordId).pipe(Effect.map((next) => updateContactItem(next, row, updated))),
        }),
      );
    }),
    { concurrency: 1 },
  );
  const addresses = yield* Effect.forEach(
    symmyAddressChanges({ addresses: row.addresses, customerDigest, held: held?.addresses ?? [] }),
    Effect.fn('SymmyCustomerPlan.address')(function* buildAddress(change, position) {
      const childKey = `address-${index}-${position}`;
      // Only what the owner holds is updated or removed.
      const owner = Option.fromUndefinedOr(held).pipe(
        Option.match({
          onNone: () => Effect.die('A held address needs its customer facts'),
          onSome: Effect.succeed,
        }),
      );
      return yield* Match.value(change).pipe(
        Match.tagsExhaustive({
          Add: (added) => child(childKey, added.recordId).pipe(Effect.map((next) => addAddressItem(next, row, added))),
          Duplicate: (again) =>
            child(childKey, again.recordId).pipe(Effect.map((next) => duplicateItem(next, addAddressOperation))),
          Remove: (removed) =>
            Effect.all([child(childKey, removed.held.recordId), owner], { concurrency: 1 }).pipe(
              Effect.map(([next, fact]) => removeAddressItem(next, fact, removed)),
            ),
          Update: (updated) =>
            Effect.all([child(childKey, updated.held.recordId), owner], { concurrency: 1 }).pipe(
              Effect.map(([next, fact]) => updateAddressItem(next, fact, updated)),
            ),
        }),
      );
    }),
    { concurrency: 1 },
  );
  return [customer, ...contacts, ...addresses];
});

export interface SymmyCustomerPlanInput<Failure> {
  /** The authority of the source route: the route identity, its revision and the mapping every assertion cites. */
  readonly authority: SymmyCustomerSourceAuthority;
  /** A stable hex digest. Replays of one Idempotency-Key must reproduce every derived identity. */
  readonly digest: Digest<Failure>;
  /** What the owners hold for the customers that already exist. Without it nothing is planned. */
  readonly facts: SymmyCustomerFacts | undefined;
  readonly idempotencyKey: string;
  /** The selling legal entity of every profile. It comes from the route scope, never from the body. */
  readonly legalEntityId: string | undefined;
  /** The instant of the first admission. A replay never reaches this builder, it reads the saved plan. */
  readonly receivedAt: DateTime.Utc;
  readonly rows: SymmyCustomerRows;
  readonly template: SymmyFixtureExecutionPlan;
  readonly tenantId: string;
}

const sameSource = (left: TemplateSource, right: TemplateSource) =>
  left.entityKind === right.entityKind &&
  left.issuerId === right.issuerId &&
  left.sourceNamespace === right.sourceNamespace;

/** The one source every customer record shares, or none when the route does not enroll the operations the rows need. */
export const enrolledCustomerSource = (
  rows: SymmyCustomerRows,
  template: SymmyFixtureExecutionPlan,
): Option.Option<TemplateSource> => {
  const creation = template.items.find(({ effects }) =>
    effects.some(
      ({ operation: enrolled }) =>
        enrolled.moduleId === createPartyOperation.moduleId &&
        enrolled.entrypointKey === createPartyOperation.entrypointKey &&
        enrolled.schemaVersion === createPartyOperation.schemaVersion,
    ),
  );
  if (creation === undefined) {
    return Option.none();
  }
  const { source } = creation;
  const required = [
    updatePartyOperation,
    ...(rows.some(({ kind }) => kind === 'PERSON') ? [retailProfileOperation] : []),
    ...(rows.some(({ kind }) => kind === 'ORGANIZATION') ? [onboardOperation, counterpartyProfileOperation] : []),
    ...(rows.some(({ vatPayer }) => vatPayer !== undefined) ? [buyerVatOperation] : []),
    replaceIdentifierOperation,
    ...(rows.some(({ contacts }) => contacts.length > 0) ? [addContactOperation] : []),
    ...(rows.some(({ note }) => note !== undefined) ? [setCustomerNoteOperation] : []),
    ...(rows.some(({ addresses }) => addresses.length > 0) ? [addAddressOperation] : []),
  ];
  return required.every((needed) => {
    const item = enrolledItem(template, source.entityKind, needed);
    return Option.isSome(item) && sameSource(item.value.source, source);
  })
    ? Option.some(source)
    : Option.none();
};

/** Whether the route enrolls the company ICO change for the one source every customer record shares. */
const icoEnrolled = (template: SymmyFixtureExecutionPlan, source: TemplateSource): boolean => {
  const item = enrolledItem(template, source.entityKind, organizationIcoOperation);
  return Option.isSome(item) && sameSource(item.value.source, source);
};

/**
 * Maps the public customers to one internal plan: per customer an item with the Party create, its profile (an
 * organization also its counterparty role and its company ICO), one add per contact, and an item per address that saves the address
 * on the profile once the profile effect returned it. A route that does not enroll the owner operations, the
 * selling legal entity or the source yields no plan at all, so nothing is admitted and no owner call is made.
 */
export const buildSymmyCustomerPlan = Effect.fn('SymmyCustomerPlan.build')(function* buildSymmyCustomerPlan<Failure>(
  input: SymmyCustomerPlanInput<Failure>,
) {
  const { authority, digest, facts, idempotencyKey, legalEntityId, receivedAt, rows, template, tenantId } = input;
  const source = enrolledCustomerSource(rows, template);
  if (Option.isNone(source) || legalEntityId === undefined || facts === undefined) {
    return Option.none<SymmyFixtureExecutionPlan>();
  }
  const revisionDigest = yield* digest(`customer-revision\u0000${idempotencyKey}`);
  const context: CustomerContext = {
    icoEnrolled: icoEnrolled(template, source.value),
    legalEntityRef: {
      moduleId: 'core.identity',
      resourceId: legalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
    mappingRevision: authority.mappingRevision,
    observation: receivedAt,
    order: Math.floor(DateTime.toEpochMillis(receivedAt) / 1000),
    revision: `${SYMMY_CUSTOMER_SOURCE_REVISION_STEM}-${revisionDigest}`,
    routeId: authority.routeId,
    routeRevision: authority.routeRevision,
    source: source.value,
  };
  const held = new Map(facts.customers.map((fact) => [fact.recordId, fact]));
  const customers = yield* Effect.forEach(
    rows,
    Effect.fn('SymmyCustomerPlan.row')(function* planRow(row, index) {
      const recordId = yield* symmyCustomerSourceRecordId(row.customerId, digest);
      return yield* buildCustomer({
        context,
        digest,
        held: held.get(recordId),
        idempotencyKey,
        index,
        row,
      });
    }),
    { concurrency: 1 },
  );
  const items = EffectArray.flatten(customers);
  if (items.length > SYMMY_BATCH_MAX_PLAN_ITEMS) {
    return yield* new SymmyCustomerPlanLimitError();
  }
  // What the rows and the held state need must all be enrolled for the one source.
  const enrolled = items.every(({ effects }) =>
    effects.every((effect) => {
      const found = enrolledItem(template, source.value.entityKind, effect.operation);
      return Option.isSome(found) && sameSource(found.value.source, source.value);
    }),
  );
  return enrolled
    ? Schema.decodeUnknownOption(SymmyFixtureExecutionPlanSchema)({ items })
    : Option.none<SymmyFixtureExecutionPlan>();
});
