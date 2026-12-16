import type { OwnerAccessFacts } from '@app/core-runtime';
import { Match, Option, Result, Schema } from 'effect';
import { CreateClosedAssortmentBoundaryPayloadSchema } from '../../shared/actions/boundary-administration.ts';
import type { CreateClosedAssortmentBoundaryPayload } from '../../shared/actions/boundary-administration.ts';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
  CreateRuleRevisionPayloadSchema,
  ReplaceApplicabilityBindingPayloadSchema,
} from '../../shared/actions/policy-administration.ts';
import type {
  CreateApplicabilityBindingPayload,
  CreateRulePayload,
  CreateRuleRevisionPayload,
  ReplaceApplicabilityBindingPayload,
} from '../../shared/actions/policy-administration.ts';
import type { AssortmentConfigurationRequest } from '../../shared/domain/governed-read-contracts.ts';
import { assortmentMeaningFingerprint } from '../../shared/domain/policy-fingerprint.ts';

/** One Assortment-owned record a Current check reads. It is never a capability: the gate owns that. */
export interface AssortmentRecordRef {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
}

/**
 * The owner-local Current question one command or read asks about its own state.
 *
 * It replaces the removed Assortment permission targets: v2 gates the capability (scope-wide, O67-Q2)
 * and this seam only answers "is the record this command names still live and provable?". The target
 * travels from the payload as `accessOwnerFacts` (O70) so the overlay keeps reading owner state inside
 * Core's operation transaction without becoming a second permission system.
 */
export type AssortmentCurrentnessTarget =
  | Readonly<{ readonly kind: 'assortment_configuration'; readonly resource: AssortmentRecordRef }>
  | Readonly<{ readonly kind: 'assortment_decision' }>
  | Readonly<{
      readonly commandFingerprint?: string;
      readonly kind: 'assortment_fixture';
      readonly selectorKind: 'PRODUCT';
    }>
  | Readonly<{
      readonly kind: 'assortment_rule';
      readonly mode: 'create';
      readonly proposal?: CreateRulePayload;
      readonly selectorKind: string;
    }>
  | Readonly<{
      readonly kind: 'assortment_rule';
      readonly mode: 'revision_create';
      readonly proposal?: CreateRuleRevisionPayload;
      readonly selectorKind: string;
      readonly stableRule: AssortmentRecordRef;
    }>
  | Readonly<{ readonly kind: 'assortment_rule'; readonly mode: 'retire'; readonly stableRule: AssortmentRecordRef }>
  | Readonly<{
      readonly kind: 'assortment_binding';
      readonly mode: 'create';
      readonly proposal?: CreateApplicabilityBindingPayload;
      readonly ruleRevision: AssortmentRecordRef;
    }>
  | Readonly<{ readonly binding: AssortmentRecordRef; readonly kind: 'assortment_binding'; readonly mode: 'end' }>
  | Readonly<{
      readonly binding: AssortmentRecordRef;
      readonly kind: 'assortment_binding';
      readonly mode: 'replace';
      readonly proposal?: ReplaceApplicabilityBindingPayload;
      readonly ruleRevision: AssortmentRecordRef;
    }>
  | Readonly<{
      readonly kind: 'assortment_boundary';
      readonly mode: 'create';
      readonly proposal?: CreateClosedAssortmentBoundaryPayload;
    }>
  | Readonly<{ readonly boundary: AssortmentRecordRef; readonly kind: 'assortment_boundary'; readonly mode: 'end' }>
  | Readonly<{
      readonly boundary: AssortmentRecordRef;
      readonly kind: 'assortment_boundary';
      readonly mode: 'replace';
    }>;

const CURRENTNESS = 'assortment.currentness';
const kindKey = `${CURRENTNESS}.kind` as const;
const modeKey = `${CURRENTNESS}.mode` as const;
const fixtureCommandFingerprintKey = `${CURRENTNESS}.fixtureCommandFingerprint` as const;
const selectorKindKey = `${CURRENTNESS}.selectorKind` as const;
const recordModuleKey = `${CURRENTNESS}.recordModuleKey` as const;
const recordTypeKey = `${CURRENTNESS}.recordType` as const;
const recordIdKey = `${CURRENTNESS}.recordId` as const;
const secondaryModuleKey = `${CURRENTNESS}.secondaryModuleKey` as const;
const secondaryTypeKey = `${CURRENTNESS}.secondaryType` as const;
const secondaryIdKey = `${CURRENTNESS}.secondaryId` as const;

const recordFacts = (record: AssortmentRecordRef): OwnerAccessFacts => ({
  [recordIdKey]: record.resourceId,
  [recordModuleKey]: record.moduleId,
  [recordTypeKey]: record.resourceType,
});
const secondaryRecordFacts = (record: AssortmentRecordRef): OwnerAccessFacts => ({
  [secondaryIdKey]: record.resourceId,
  [secondaryModuleKey]: record.moduleId,
  [secondaryTypeKey]: record.resourceType,
});

const proposedPayloadKey = `${CURRENTNESS}.proposedPayload`;
const proposedFingerprintKey = `${CURRENTNESS}.proposedFingerprint`;
const RuleProposal = Schema.fromJsonString(CreateRulePayloadSchema);
const BindingProposal = Schema.fromJsonString(CreateApplicabilityBindingPayloadSchema);
const RevisionProposal = Schema.fromJsonString(CreateRuleRevisionPayloadSchema);
const ReplacementProposal = Schema.fromJsonString(ReplaceApplicabilityBindingPayloadSchema);
const BoundaryProposal = Schema.fromJsonString(CreateClosedAssortmentBoundaryPayloadSchema);

const appendProposalFacts = (
  facts: OwnerAccessFacts,
  result: Result.Result<string, Schema.SchemaError>,
): OwnerAccessFacts => {
  const encoded = Result.getOrThrow(result);
  return {
    ...facts,
    [proposedFingerprintKey]: assortmentMeaningFingerprint({ encoded }),
    [proposedPayloadKey]: encoded,
  };
};

const verifiedProposalBytes = (facts: OwnerAccessFacts): string | undefined => {
  const encoded = facts[proposedPayloadKey];
  return encoded !== undefined && facts[proposedFingerprintKey] === assortmentMeaningFingerprint({ encoded })
    ? encoded
    : undefined;
};

const bindingFacts = (
  value: Extract<AssortmentCurrentnessTarget, { readonly kind: 'assortment_binding' }>,
): OwnerAccessFacts => {
  if (value.mode === 'create') {
    const facts = { [kindKey]: value.kind, [modeKey]: value.mode, ...recordFacts(value.ruleRevision) };
    return value.proposal === undefined
      ? facts
      : appendProposalFacts(facts, Schema.encodeResult(BindingProposal)(value.proposal));
  }
  if (value.mode === 'end') {
    return { [kindKey]: value.kind, [modeKey]: value.mode, ...recordFacts(value.binding) };
  }
  const facts = {
    [kindKey]: value.kind,
    [modeKey]: value.mode,
    ...recordFacts(value.binding),
    ...secondaryRecordFacts(value.ruleRevision),
  };
  return value.proposal === undefined
    ? facts
    : appendProposalFacts(facts, Schema.encodeResult(ReplacementProposal)(value.proposal));
};

const boundaryFacts = (
  value: Extract<AssortmentCurrentnessTarget, { readonly kind: 'assortment_boundary' }>,
): OwnerAccessFacts => {
  if (value.mode !== 'create') {
    return { [kindKey]: value.kind, [modeKey]: value.mode, ...recordFacts(value.boundary) };
  }
  const facts = { [kindKey]: value.kind, [modeKey]: value.mode };
  return value.proposal === undefined
    ? facts
    : appendProposalFacts(facts, Schema.encodeResult(BoundaryProposal)(value.proposal));
};

const ruleFacts = (
  value: Extract<AssortmentCurrentnessTarget, { readonly kind: 'assortment_rule' }>,
): OwnerAccessFacts => {
  if (value.mode === 'create') {
    const facts = { [kindKey]: value.kind, [modeKey]: value.mode, [selectorKindKey]: value.selectorKind };
    return value.proposal === undefined
      ? facts
      : appendProposalFacts(facts, Schema.encodeResult(RuleProposal)(value.proposal));
  }
  if (value.mode === 'retire') {
    return { [kindKey]: value.kind, [modeKey]: value.mode, ...recordFacts(value.stableRule) };
  }
  const facts = {
    [kindKey]: value.kind,
    [modeKey]: value.mode,
    [selectorKindKey]: value.selectorKind,
    ...recordFacts(value.stableRule),
  };
  return value.proposal === undefined
    ? facts
    : appendProposalFacts(facts, Schema.encodeResult(RevisionProposal)(value.proposal));
};

/** The owner facts a descriptor declares so the overlay can ask its own Current question (O70). */
export const assortmentCurrentnessFacts = (target: AssortmentCurrentnessTarget): OwnerAccessFacts =>
  Match.value(target).pipe(
    Match.discriminatorsExhaustive('kind')({
      assortment_binding: bindingFacts,
      assortment_boundary: boundaryFacts,
      assortment_configuration: (value) => ({ [kindKey]: value.kind, ...recordFacts(value.resource) }),
      assortment_decision: (value) => ({ [kindKey]: value.kind }),
      assortment_fixture: (value) => {
        const facts = { [kindKey]: value.kind, [selectorKindKey]: value.selectorKind };
        return value.commandFingerprint === undefined
          ? facts
          : { ...facts, [fixtureCommandFingerprintKey]: value.commandFingerprint };
      },
      assortment_rule: ruleFacts,
    }),
  );

const recordFrom = (
  moduleId: string | undefined,
  resourceType: string | undefined,
  resourceId: string | undefined,
): AssortmentRecordRef | undefined =>
  moduleId === undefined || resourceType === undefined || resourceId === undefined
    ? undefined
    : { moduleId, resourceId, resourceType };

const recordFromFacts = (facts: OwnerAccessFacts): AssortmentRecordRef | undefined =>
  recordFrom(facts[recordModuleKey], facts[recordTypeKey], facts[recordIdKey]);

const secondaryRecordFromFacts = (facts: OwnerAccessFacts): AssortmentRecordRef | undefined =>
  recordFrom(facts[secondaryModuleKey], facts[secondaryTypeKey], facts[secondaryIdKey]);

const ruleTargetFromFacts = (
  facts: OwnerAccessFacts,
  mode: string | undefined,
  selectorKind: string,
): AssortmentCurrentnessTarget | undefined => {
  if (mode === 'create') {
    return { kind: 'assortment_rule', mode, selectorKind };
  }
  const stableRule = recordFromFacts(facts);
  if (stableRule === undefined) {
    return undefined;
  }
  if (mode === 'retire') {
    return { kind: 'assortment_rule', mode, stableRule };
  }
  return mode === 'revision_create' ? { kind: 'assortment_rule', mode, selectorKind, stableRule } : undefined;
};

const bindingTargetFromFacts = (
  facts: OwnerAccessFacts,
  mode: string | undefined,
): AssortmentCurrentnessTarget | undefined => {
  const primary = recordFromFacts(facts);
  if (mode === 'create') {
    return primary === undefined ? undefined : { kind: 'assortment_binding', mode, ruleRevision: primary };
  }
  if (mode === 'end') {
    return primary === undefined ? undefined : { binding: primary, kind: 'assortment_binding', mode };
  }
  const ruleRevision = secondaryRecordFromFacts(facts);
  return mode === 'replace' && primary !== undefined && ruleRevision !== undefined
    ? { binding: primary, kind: 'assortment_binding', mode, ruleRevision }
    : undefined;
};

const boundaryTargetFromFacts = (
  facts: OwnerAccessFacts,
  mode: string | undefined,
): AssortmentCurrentnessTarget | undefined => {
  if (mode === 'create') {
    const encoded = verifiedProposalBytes(facts);
    const proposal =
      encoded === undefined
        ? Option.none()
        : Schema.decodeUnknownOption(BoundaryProposal, { onExcessProperty: 'error' })(encoded);
    return Option.isSome(proposal)
      ? { kind: 'assortment_boundary', mode, proposal: proposal.value }
      : { kind: 'assortment_boundary', mode };
  }
  const boundary = recordFromFacts(facts);
  if (boundary === undefined) {
    return undefined;
  }
  return mode === 'end' || mode === 'replace' ? { boundary, kind: 'assortment_boundary', mode } : undefined;
};

const sameRecord = (left: AssortmentRecordRef, right: AssortmentRecordRef): boolean =>
  left.moduleId === right.moduleId && left.resourceType === right.resourceType && left.resourceId === right.resourceId;

const decodeRuleTarget = (facts: OwnerAccessFacts, mode: string | undefined, selectorKind: string) => {
  const target = ruleTargetFromFacts(facts, mode, selectorKind);
  const encoded = verifiedProposalBytes(facts);
  if (target?.kind !== 'assortment_rule' || encoded === undefined || target.mode === 'retire') {
    return target;
  }
  if (target.mode === 'revision_create') {
    const proposal = Schema.decodeUnknownOption(RevisionProposal, { onExcessProperty: 'error' })(encoded);
    return Option.isSome(proposal) &&
      proposal.value.selector.kind === facts[selectorKindKey] &&
      sameRecord(proposal.value.stableRuleRef, target.stableRule)
      ? { ...target, proposal: proposal.value }
      : target;
  }
  const proposal = Schema.decodeUnknownOption(RuleProposal, { onExcessProperty: 'error' })(encoded);
  return Option.isSome(proposal) && proposal.value.selector.kind === selectorKind
    ? { ...target, proposal: proposal.value }
    : target;
};

const decodeBindingTarget = (facts: OwnerAccessFacts, mode: string | undefined) => {
  const target = bindingTargetFromFacts(facts, mode);
  const encoded = verifiedProposalBytes(facts);
  if (target?.kind !== 'assortment_binding' || encoded === undefined || target.mode === 'end') {
    return target;
  }
  if (target.mode === 'replace') {
    const proposal = Schema.decodeUnknownOption(ReplacementProposal, { onExcessProperty: 'error' })(encoded);
    return Option.isSome(proposal) &&
      sameRecord(proposal.value.existingBindingRef, target.binding) &&
      sameRecord(proposal.value.proposedRuleRevisionRef.sourceRef, target.ruleRevision)
      ? { ...target, proposal: proposal.value }
      : target;
  }
  const proposal = Schema.decodeUnknownOption(BindingProposal, { onExcessProperty: 'error' })(encoded);
  if (Option.isNone(proposal)) {
    return target;
  }
  const { sourceRef } = proposal.value.ruleRevisionRef;
  return sameRecord(sourceRef, target.ruleRevision) ? { ...target, proposal: proposal.value } : target;
};

/**
 * The Current question a request asks, decoded fail-safe: a fact bag that does not name one exact
 * target answers no question, so the caller keeps whatever the gate alone decided.
 */
export const assortmentCurrentnessTargetFromFacts = (
  facts?: OwnerAccessFacts,
): AssortmentCurrentnessTarget | undefined => {
  const kind = facts?.[kindKey];
  if (facts === undefined || kind === undefined) {
    return undefined;
  }
  const mode = facts[modeKey];
  const selectorKind = facts[selectorKindKey] ?? (mode === 'revision_create' ? '' : 'ALL');
  if (kind === 'assortment_decision') {
    return { kind };
  }
  if (kind === 'assortment_fixture' && selectorKind === 'PRODUCT') {
    const commandFingerprint = facts[fixtureCommandFingerprintKey];
    return commandFingerprint === undefined ? { kind, selectorKind } : { commandFingerprint, kind, selectorKind };
  }
  if (kind === 'assortment_configuration') {
    const resource = recordFromFacts(facts);
    return resource === undefined ? undefined : { kind, resource };
  }
  if (kind === 'assortment_rule') {
    return decodeRuleTarget(facts, mode, selectorKind);
  }
  if (kind === 'assortment_binding') {
    return decodeBindingTarget(facts, mode);
  }
  return kind === 'assortment_boundary' ? boundaryTargetFromFacts(facts, mode) : undefined;
};

/** The configuration read asks the same Current question about the exact requested resource. */
export const configurationCurrentnessFacts = (request: AssortmentConfigurationRequest) => ({
  [kindKey]: 'assortment_configuration',
  [recordIdKey]: request.resource.resourceId,
  [recordModuleKey]: request.resource.moduleId,
  [recordTypeKey]: request.resource.resourceType,
});

/** The explanation read proves Current meaning of one exact decision, which no owner contract does yet. */
export const decisionExplanationCurrentnessFacts = () => ({ [kindKey]: 'assortment_decision' });
