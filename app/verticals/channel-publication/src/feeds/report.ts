import { Match } from 'effect';

import type { OfferExclusion } from '../offers/exclusion.ts';
import type { OfferIdentity, OfferKeyCollision } from '../offers/external-id.ts';
import { boundedEntries, omittedOf, reportKey, reportNote } from '../ports/output-builder.ts';
import type { BuildReport, ItemRecords } from '../ports/output-builder.ts';
import type { OwnerEvidence } from '../ports/outcomes.ts';
import type { OfferChanges, RECEIVER_CLAIM, ReceiverSemantics } from './update-removal.ts';

/*
 * What an operator is told about one feed build (#1729 to #1733), and how it is given to the lifecycle: the interface's
 * `BuildReport`. None of it is ever part of a public document.
 */

export interface WithheldOffer {
  readonly evidence: readonly OwnerEvidence[];
  readonly exclusion: OfferExclusion;
  readonly identity: OfferIdentity;
}

/** A Tenant rule (an exclusion, a selected configuration, an offer override) that names no offer of this build. */
export interface UnmatchedRule {
  readonly detail: string;
  readonly key: string;
  readonly kind: string;
}

export interface FeedBuildReport {
  readonly changes: OfferChanges;
  /** Offers whose recipient id is already taken, with who holds it. Only a stop for `RECIPIENT_KEY_COLLISION` has any. */
  readonly collisions: readonly OfferKeyCollision[];
  /** Held offers of a Variant the Catalog cannot judge that the Tenant excludes, which ends them all the same. */
  readonly excludedUnjudged: readonly {
    readonly exclusion: Extract<
      OfferExclusion,
      { readonly _tag: 'ExplicitConfigurationNotSelected' | 'TenantExcluded' }
    >;
    readonly identity: Pick<OfferIdentity, 'identityKey'>;
  }[];
  /** Fields left out of an item although a value was offered, per offer. Operator diagnostics only. */
  readonly notes: readonly { readonly field: string; readonly identityKey: string; readonly reason: string }[];
  /** The keys of the Variants the Catalog's records do not establish as sellable; none of their offers is listed. */
  readonly notEstablished: readonly string[];
  readonly receiver: ReceiverSemantics;
  readonly receiverClaim: typeof RECEIVER_CLAIM;
  /** How many offers this target holds in a recipient namespace other than the one its registration names now. */
  readonly registrationChanged: number;
  /** The source this document replaces at the recipient as a whole, so a registration change before issuance is found. */
  readonly registrationScopeKey: string;
  readonly unmatchedRules: readonly UnmatchedRule[];
  readonly withheld: readonly WithheldOffer[];
}

/** Why one offer is kept out of the file, as a fixed reason and the finer fact, never as free owner text. */
const withheldNote = ({
  exclusion,
  identity,
}: {
  readonly exclusion: OfferExclusion;
  readonly identity: Pick<OfferIdentity, 'identityKey'>;
}): BuildReport['ineligible'][number] =>
  Match.valueTags(exclusion, {
    CatalogEntriesDisagree: () => reportNote(identity.identityKey, 'CATALOG_ENTRIES_DISAGREE'),
    DescriptionLanguageMismatch: () => reportNote(identity.identityKey, 'DESCRIPTION_LANGUAGE_MISMATCH'),
    ExplicitConfigurationNotSelected: () => reportNote(identity.identityKey, 'CONFIGURATION_NOT_SELECTED'),
    FormatRefused: ({ detail, reason }) => reportNote(identity.identityKey, reason, detail),
    LinkRefused: ({ fact, refusal }) => reportNote(identity.identityKey, 'LINK_REFUSED', `${fact}: ${refusal}`),
    OwnerAbsent: ({ fact, ownerReason }) => reportNote(identity.identityKey, 'OWNER_ABSENT', `${fact}: ${ownerReason}`),
    TenantExcluded: () => reportNote(identity.identityKey, 'TENANT_EXCLUDED'),
  });

/**
 * Who holds the id an offer wants, as an operator of this target reads it. Another target's id and offer key are left
 * out: the reader may be granted this target only (#1742).
 */
const collisionDetail = ({ holderTargetId, kind, otherIdentityKey }: OfferKeyCollision) => {
  if (kind === 'OTHER_TARGET') {
    return 'held by another publication target of this Tenant';
  }
  return holderTargetId === undefined
    ? `the same id is derived for ${otherIdentityKey}`
    : `held by this target for ${otherIdentityKey}`;
};
const collisionNote = (collision: OfferKeyCollision) =>
  reportNote(collision.identityKey, collision.kind, collisionDetail(collision));

/** Every offer the Tenant or a confirmed reason keeps out, also a held one of a Variant the Catalog cannot judge. */
const keptOut = ({ excludedUnjudged, withheld }: FeedBuildReport) => [...excludedUnjudged, ...withheld];
const notEstablishedNote = (variantKey: string) => reportNote(variantKey, 'CATALOG_NOT_ESTABLISHED');

const fieldNote = ({ field, identityKey, reason }: FeedBuildReport['notes'][number]) =>
  reportNote(identityKey, field, reason);
const unmatchedRuleNote = ({ detail, key, kind }: UnmatchedRule) => reportNote(key, kind, detail);

/** Every per-item entry of a feed report, none of them bounded away: what the operator can list item by item. */
export const itemFindingsOfFeed = (report: FeedBuildReport): ItemRecords['findings'] => [
  ...keptOut(report).map((offer) => ({ ...withheldNote(offer), list: 'withheld' as const })),
  ...report.notEstablished.map((key) => ({ ...notEstablishedNote(key), list: 'missing' as const })),
  ...report.collisions.map((collision) => ({ ...collisionNote(collision), list: 'collisions' as const })),
  ...report.notes.map((note) => ({ ...fieldNote(note), list: 'fieldNotes' as const })),
  ...report.unmatchedRules.map((rule) => ({ ...unmatchedRuleNote(rule), list: 'unmatchedRules' as const })),
];

/** The report while it is being filled: a list or a note that has nothing to say is left out, never empty. */
type DraftReport = { -readonly [Key in keyof BuildReport]: BuildReport[Key] };

/**
 * The interface's report of a feed build. A feed has no `lastmod`, so the sitemap lists stay empty. Every list is bounded
 * before an entry is made (`boundedEntries`), so a systematic refusal over the whole inventory costs a fixed report, and
 * what a list left out is counted in `omitted`.
 */
export const buildReportOfFeed = (report: FeedBuildReport): BuildReport => {
  const ended = boundedEntries(report.changes.ended, ({ cause, identityKey, successor }) => {
    const entry = { cause, key: reportKey(identityKey) };
    return successor === undefined ? entry : { ...entry, successor: reportKey(successor) };
  });
  const fieldNotes = boundedEntries(report.notes, fieldNote);
  const withheld = boundedEntries(keptOut(report), withheldNote);
  const missing = boundedEntries(report.notEstablished, notEstablishedNote);
  const collisions = boundedEntries(report.collisions, collisionNote);
  const unmatchedRules = boundedEntries(report.unmatchedRules, unmatchedRuleNote);
  const draft: DraftReport = {
    ended: ended.entries,
    fieldNotes: fieldNotes.entries,
    ineligible: [],
    missing: missing.entries,
    receiver: {
      absenceRemovesOffer: report.receiver.absenceRemovesOffer,
      claim: report.receiverClaim,
      emptyDocument: report.receiver.emptyDocument,
      evidence: report.receiver.evidence,
    },
    registrationScopeKey: reportKey(report.registrationScopeKey),
    withheld: withheld.entries,
    withoutLastmod: [],
  };
  if (collisions.entries.length > 0) {
    draft.collisions = collisions.entries;
  }
  if (unmatchedRules.entries.length > 0) {
    draft.unmatchedRules = unmatchedRules.entries;
  }
  if (report.registrationChanged > 0) {
    draft.registrationChanged = { heldInOtherNamespace: report.registrationChanged };
  }
  const omitted = omittedOf({
    collisions: collisions.omitted,
    ended: ended.omitted,
    fieldNotes: fieldNotes.omitted,
    missing: missing.omitted,
    unmatchedRules: unmatchedRules.omitted,
    withheld: withheld.omitted,
  });
  if (omitted !== undefined) {
    draft.omitted = omitted;
  }
  return draft;
};
