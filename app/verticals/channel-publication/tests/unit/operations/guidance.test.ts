import { describe, expect, it } from 'effect-rstest';

import { findingGuidance, findingsOf, standingFindings } from '../../../src/operations/problem-findings.ts';
import { guidanceOf, stopGuidanceOf } from '../../../src/operations/guidance.ts';
import { itemFindingsOfFeed } from '../../../src/feeds/report.ts';
import { RECEIVER_CLAIM, RECEIVER_SEMANTICS } from '../../../src/feeds/update-removal.ts';
import { FormatRefusalReasonSchema, OfferFactNameSchema } from '../../../src/offers/exclusion.ts';
import type { OfferExclusion } from '../../../src/offers/exclusion.ts';
import { OfferExternalIdSchema, OfferIdentityKeySchema } from '../../../src/offers/external-id.ts';
import { NotBuiltReasonSchema } from '../../../src/ports/output-builder.ts';
import { ArtifactSetProblemSchema } from '../../../src/lifecycle/artifacts.ts';
import { NO_CATALOG_CATEGORY } from '../../../src/feeds/category-notes.ts';
import { StopDiagnosticsSchema } from '../../../src/sitemap/judgement.ts';
import { selectionOf } from '../../support/feed-world.fixture.ts';

/*
 * #1742: what the operator is told a recorded reason means. The reason vocabularies of the builders are read from their
 * schemas, so a new code without a meaning fails here instead of reaching the operator unexplained.
 */

const UNKNOWN = guidanceOf('A_CODE_NO_BUILDER_STATES');

const STATED_REASONS = [
  ...NotBuiltReasonSchema.literals,
  ...FormatRefusalReasonSchema.literals,
  ...StopDiagnosticsSchema.fields.ineligible.value.fields.reason.literals,
  ...StopDiagnosticsSchema.fields.missing.value.fields.reason.literals,
  ...ArtifactSetProblemSchema.literals,
  'LEASE_EXPIRED',
  'UNBOUNDED_EVIDENCE',
];

/** One sample of every exclusion; a new one does not compile until it is listed, and so is then asked for a meaning. */
const EXCLUSIONS = {
  CatalogEntriesDisagree: { _tag: 'CatalogEntriesDisagree' },
  DescriptionLanguageMismatch: { _tag: 'DescriptionLanguageMismatch' },
  ExplicitConfigurationNotSelected: { _tag: 'ExplicitConfigurationNotSelected' },
  FormatRefused: { _tag: 'FormatRefused', detail: 'detail', reason: 'FIELD_INVALID' },
  LinkRefused: { _tag: 'LinkRefused', fact: 'IMAGE', refusal: 'NOT_PUBLIC_HTTPS' },
  OwnerAbsent: { _tag: 'OwnerAbsent', fact: 'PRICE', ownerReason: 'NOT_FOUND' },
  TenantExcluded: { _tag: 'TenantExcluded' },
} satisfies Readonly<Record<OfferExclusion['_tag'], OfferExclusion>>;

describe('Channel Publication operator guidance', () => {
  it('gives every exclusion of an offer a meaning that does not read as doubt', () => {
    const findings = itemFindingsOfFeed({
      changes: { added: [], ended: [], retained: [] },
      collisions: [],
      excludedUnjudged: [],
      notes: [],
      notEstablished: [],
      receiver: RECEIVER_SEMANTICS.HEUREKA,
      receiverClaim: RECEIVER_CLAIM,
      registrationChanged: 0,
      registrationScopeKey: 'scope',
      unmatchedRules: [],
      withheld: Object.entries(EXCLUSIONS).map(([key, exclusion]) => ({
        evidence: [],
        exclusion,
        identity: {
          externalId: OfferExternalIdSchema.make('a'.repeat(32)),
          identityKey: OfferIdentityKeySchema.make(key),
          selection: selectionOf(),
        },
      })),
    });
    const doubtful = findingsOf({ ineligible: [], missing: [], withheld: findings, withoutLastmod: [] }).filter(
      (finding) => findingGuidance(finding).certainty === 'UNVERIFIED',
    );
    expect(findings).toHaveLength(Object.keys(EXCLUSIONS).length);
    expect(doubtful).toEqual([]);
  });

  it('explains every reason a builder states', () => {
    expect(STATED_REASONS.filter((reason) => guidanceOf(reason) === UNKNOWN)).toEqual([]);
  });

  it('never presents an unknown code as confirmed or names an owner for it', () => {
    expect(UNKNOWN).toEqual({ certainty: 'UNVERIFIED', nextStep: 'INSPECT_TARGET', ownerDomain: 'NOT_ESTABLISHED' });
  });

  it('presents a field note as a confirmed fact of the field, never as an unexplained code', () => {
    const findings = findingsOf({
      fieldNotes: [
        { detail: 'Heureka takes EAN-13 only', key: 'item-a', reason: 'EAN' },
        { detail: NO_CATALOG_CATEGORY, key: 'item-b', reason: 'category' },
        { detail: 'the applicable category mappings disagree', key: 'item-c', reason: 'category' },
      ],
      ineligible: [],
      missing: [],
      withoutLastmod: [],
    });
    expect(findings.map((finding) => findingGuidance(finding))).toMatchObject([
      { certainty: 'CONFIRMED', ownerDomain: 'RECIPIENT_FORMAT' },
      { certainty: 'CONFIRMED', ownerDomain: 'CATALOG' },
      { certainty: 'TENANT_CHOICE', ownerDomain: 'CHANNEL_PUBLICATION' },
    ]);
  });

  it('drops a finding whose Tenant rule no longer stands and keeps every other', () => {
    const findings = findingsOf({
      ineligible: [],
      missing: [],
      unmatchedRules: [{ key: 'item-a', reason: 'EXCLUSION' }],
      withheld: [
        { key: 'item-b|1|piece', reason: 'TENANT_EXCLUDED' },
        { key: 'item-c', reason: 'CONFIGURATION_NOT_SELECTED' },
        { key: 'item-d', reason: 'FIELD_INVALID' },
      ],
      withoutLastmod: [],
    });
    const keys = (rules: Parameters<typeof standingFindings>[1]) =>
      standingFindings(findings, rules).map(({ itemKey }) => itemKey);
    expect(keys([])).toEqual(['item-c', 'item-d']);
    expect(
      keys([
        { kind: 'EXCLUSION', subjectKey: 'item-a' },
        { kind: 'EXCLUSION', subjectKey: 'item-b' },
        { kind: 'PRODUCT_CONFIGURATION_SELECTION', subjectKey: 'item-c' },
      ]),
    ).toEqual(['item-b|1|piece', 'item-d', 'item-a']);
  });

  it('hands a stop of a whole build to the owner of the fact it names, without confirming it', () => {
    expect(stopGuidanceOf('MANDATORY_FACT_UNVERIFIABLE', 'PRICE is unverifiable (OWNER_UNAVAILABLE)')).toEqual({
      ...guidanceOf('MANDATORY_FACT_UNVERIFIABLE'),
      ownerDomain: 'PRICING',
    });
    expect(stopGuidanceOf('MANDATORY_FACT_UNVERIFIABLE', 'SELECTION: not well-formed')).toEqual(
      guidanceOf('MANDATORY_FACT_UNVERIFIABLE'),
    );
  });

  it('never presents an unavailable owner as confirmed', () => {
    for (const reason of ['OWNER_UNAVAILABLE', 'INDETERMINATE', 'MANDATORY_FACT_UNVERIFIABLE', 'NOT_ADMITTED']) {
      expect(guidanceOf(reason).certainty).toBe('UNVERIFIED');
    }
    expect(guidanceOf('OWNER_CONFLICT').certainty).toBe('CONFLICT');
  });

  it('names the owner of the absent fact for every fact of an offer', () => {
    const findings = findingsOf({
      ineligible: [],
      missing: [],
      withheld: OfferFactNameSchema.literals.map((fact) => ({
        detail: `${fact}: NOT_FOUND`,
        key: fact,
        reason: 'OWNER_ABSENT',
      })),
      withoutLastmod: [],
    });
    expect(findings.map((finding) => findingGuidance(finding).certainty)).toEqual(
      OfferFactNameSchema.literals.map(() => 'CONFIRMED'),
    );
    expect(findings.find(({ itemKey }) => itemKey === 'PRICE')).toMatchObject({ fact: 'PRICE' });
  });

  it('gives a refused link to the owner of the fact whose address was refused', () => {
    const findings = findingsOf({
      ineligible: [],
      missing: [],
      withheld: [
        { detail: 'IMAGE: SHARED', key: 'item-a', reason: 'LINK_REFUSED' },
        { detail: 'ADDRESS: SHARED', key: 'item-b', reason: 'LINK_REFUSED' },
      ],
      withoutLastmod: [],
    });
    expect(findings.map((finding) => findingGuidance(finding).ownerDomain)).toEqual([
      'CORE_MEDIA',
      'STOREFRONT_ADDRESSES',
    ]);
  });

  it('keeps a note and an unmatched Tenant rule apart from what is held back', () => {
    const findings = findingsOf({
      fieldNotes: [{ detail: 'the media owner grants no public image', key: 'item-a', reason: 'image' }],
      ineligible: [],
      missing: [],
      unmatchedRules: [{ key: 'item-b', reason: 'EXCLUSION' }],
      withheld: [{ key: 'item-c', reason: 'TENANT_EXCLUDED' }],
      withoutLastmod: [],
    });
    expect(findings.map(({ effect, itemKey }) => [itemKey, effect])).toEqual([
      ['item-c', 'HELD_BACK'],
      ['item-a', 'NOTE'],
      ['item-b', 'SETTING'],
    ]);
    expect(findings.map((finding) => findingGuidance(finding).certainty)).toEqual([
      'TENANT_CHOICE',
      'CONFIRMED',
      'TENANT_CHOICE',
    ]);
  });
});
