import type { CatalogSearchRefIdentity } from '@app/catalog-selection-contracts/catalog-search-member';
import { CoreSearchResourceRefSchema } from '@app/core-runtime';
import type { CoreSearchResourceRef } from '@app/core-runtime';
import {
  CODE_PREFIX,
  CURRENT_EXACT_CODE,
  EXACT_PUBLIC_TITLE,
  HISTORICAL_CODE,
  OWNER_SOURCE,
  RetrievalSourceBasisSchema,
} from '@app/core-runtime/search/retrieval/contracts';
import type { RetrievalEvidence, RetrievalSourceBasis } from '@app/core-runtime/search/retrieval/contracts';
import type { MergedRetrievalHit } from '@app/core-runtime/search/retrieval/merge';
import {
  coreSearchStableDigest,
  coreSearchStableJson,
  coreSearchStructuredExactTitle,
} from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredHit,
  CoreSearchStructuredOccurrenceDecision,
} from '@app/core-runtime/search/structured/contracts';
import { Match, Option, Schema } from 'effect';

import { MatchReasonFieldKindSchema } from '@app/commerce-search-contracts/domain/match-reasons';
import { decodeDiscoveryCodeMatch, decodeDiscoveryOccurrence } from '../../projection/document/evidence.ts';
import type {
  DiscoveryCodeBinding,
  DiscoveryCodeOccurrence,
  DiscoveryTextOccurrence,
} from '../../projection/document/evidence.ts';
import {
  CommerceSearchCatalogTargetSchema,
  DiscoveryCatalogVariantRefSchema,
} from '@app/commerce-search-contracts/domain/target-hint';
import type { CommerceSearchCatalogTarget } from '@app/commerce-search-contracts/domain/target-hint';
import { QUERY_PARSE_OPTIONS } from '../request.ts';

const lexical = 'lexical';
const entity = { kind: 'entity' } as const;
type RefIdentity = { readonly [Key in keyof CoreSearchResourceRef]: string };

export const discoveryRefKey = (ref: RefIdentity): string =>
  coreSearchStableJson([ref.tenantId, ref.moduleId, ref.resourceType, ref.resourceId]);

/** A governed Current reader supplies this binding; a Core role alone is not source identity. */
export interface StructuredSourceWitness {
  readonly basis: RetrievalSourceBasis & { readonly origin: typeof OWNER_SOURCE };
  readonly coherentSubject: CoreSearchResourceRef;
  readonly documentRevision: string;
  readonly match:
    | { readonly kind: typeof lexical; readonly role: string; readonly slot: number }
    | {
        readonly attributedRef: CoreSearchResourceRef;
        readonly code: CoreSearchStructuredHit['codeMatches'][number];
        readonly kind: 'code';
      };
  readonly productRef: CoreSearchResourceRef;
}

const decodeMember = Schema.decodeUnknownOption(DiscoveryCatalogVariantRefSchema, QUERY_PARSE_OPTIONS);
const decodePublicTarget = Schema.decodeUnknownOption(CommerceSearchCatalogTargetSchema, QUERY_PARSE_OPTIONS);

/** A matched code bound to its recorded Variant and its original target in the public vocabulary. */
interface CodeBinding {
  readonly attributedRef: { readonly [Key in keyof CoreSearchResourceRef]: string };
  /** Whether the original target may be shown; independent of the code's own grants. */
  readonly display: boolean;
  readonly target: CommerceSearchCatalogTarget;
  readonly variantRef: typeof DiscoveryCatalogVariantRefSchema.Type;
}

const publicTargetOf = ({ member, target }: DiscoveryCodeBinding) =>
  Match.value(target).pipe(
    Match.discriminatorsExhaustive('kind')({
      PACKAGE_LEVEL: ({ definitionRef }) => ({ kind: 'package_level', packageDefinitionRef: definitionRef }),
      PACKAGE_OPTION: ({ definitionRef }) => ({
        kind: 'package_option',
        packageDefinitionRef: definitionRef,
        variantRef: member.ref,
      }),
      VARIANT: ({ variantRef }) => ({ kind: 'variant', variantRef }),
    }),
  );

/**
 * The binding of a code match of the discovery document of `productRef`, read with the
 * projection's one code decoder (`decodeDiscoveryCodeMatch`): its recorded Variant, its original
 * typed target and whether that target may be shown.
 */
export const structuredCodeTarget = (
  code: CoreSearchStructuredHit['codeMatches'][number],
  productRef: CatalogSearchRefIdentity,
): CodeBinding | undefined =>
  Option.getOrUndefined(
    decodeDiscoveryCodeMatch(code, productRef).pipe(
      Option.flatMap((binding) =>
        Option.all({
          target: decodePublicTarget(publicTargetOf(binding)),
          variantRef: decodeMember(binding.member.ref),
        }).pipe(
          Option.map(({ target, variantRef }) => ({
            attributedRef: binding.attributedRef,
            display: binding.targetDisplay,
            target,
            variantRef,
          })),
        ),
      ),
    ),
  );

export interface VerifiedCodeTarget {
  readonly display: boolean;
  readonly evidence: RetrievalEvidence;
  readonly target: CommerceSearchCatalogTarget;
}

export type DiscoveryEvidenceHit = MergedRetrievalHit & { readonly codeTargets: readonly VerifiedCodeTarget[] };

const codeEvidence = (
  hit: CoreSearchStructuredHit,
  { basis, coherentSubject }: StructuredSourceWitness,
  match: Extract<StructuredSourceWitness['match'], { kind: 'code' }>,
): RetrievalEvidence | undefined => {
  const { ref } = hit.document;
  const { attributedRef, code } = match;
  const binding = structuredCodeTarget(code, ref);
  if (
    binding === undefined ||
    binding.variantRef.tenantId !== ref.tenantId ||
    discoveryRefKey(binding.attributedRef) !== discoveryRefKey(attributedRef) ||
    (discoveryRefKey(coherentSubject) !== discoveryRefKey(ref) &&
      discoveryRefKey(coherentSubject) !== discoveryRefKey(binding.variantRef)) ||
    !hit.codeMatches.some((actual) => coreSearchStableJson(actual) === coreSearchStableJson(code))
  ) {
    return undefined;
  }
  // A code the query starts is never an exact one, whatever its state.
  if (hit.codePrefix === true) {
    return code.kind === 'sku' || code.kind === 'gtin'
      ? { attributedRef, basis, codeKind: code.kind, kind: CODE_PREFIX, locator: entity }
      : undefined;
  }
  if (code.kind === 'sku' && code.state === 'historical') {
    return { attributedRef, basis, kind: HISTORICAL_CODE, locator: entity };
  }
  if (code.state === 'current' && (code.kind === 'sku' || code.kind === 'gtin')) {
    return { attributedRef, basis, codeKind: code.kind, kind: CURRENT_EXACT_CODE, locator: entity };
  }
  return undefined;
};

export const structuredMatchEvidence = (
  hit: CoreSearchStructuredHit,
  witness: StructuredSourceWitness,
  slots: readonly string[],
): RetrievalEvidence | undefined => {
  const { basis, coherentSubject, documentRevision, match, productRef } = witness;
  const { ref, sourceRevision } = hit.document;
  if (
    sourceRevision !== documentRevision ||
    discoveryRefKey(ref) !== discoveryRefKey(productRef) ||
    coherentSubject.tenantId !== ref.tenantId ||
    basis.ref.tenantId !== ref.tenantId
  ) {
    return undefined;
  }
  if (match.kind === lexical) {
    const slot = hit.slots?.[match.slot];
    const id = slots[match.slot];
    if (slot === undefined || id === undefined || !slot.roles.includes(match.role)) {
      return undefined;
    }
    const exactTitle = coreSearchStructuredExactTitle(hit) && basis.field === 'PRODUCT_TITLE';
    const mechanism = exactTitle ? EXACT_PUBLIC_TITLE : slot.mechanism;
    return { basis, kind: lexical, locator: entity, mechanism, slots: [id] };
  }
  return codeEvidence(hit, witness, match);
};

const matchUse = 'MATCH';
const nonlinguistic = 'und';
const unique = 'unique';
const decodeRef = Schema.decodeUnknownOption(CoreSearchResourceRefSchema, QUERY_PARSE_OPTIONS);
const decodeRepresentationId = Schema.decodeUnknownOption(
  RetrievalSourceBasisSchema.fields.representationId,
  QUERY_PARSE_OPTIONS,
);
const decodeRevision = Schema.decodeUnknownOption(RetrievalSourceBasisSchema.fields.revision, QUERY_PARSE_OPTIONS);

/** The owner basis of one matched Catalog fact; the representation is the owner field itself. */
const sourceBasis = (
  ref: CoreSearchResourceRef,
  revision: number,
  field: string,
  locale: string,
  definitionRef?: CatalogSearchRefIdentity,
): Option.Option<StructuredSourceWitness['basis']> =>
  Option.all({
    id: decodeRepresentationId(
      definitionRef === undefined
        ? `${discoveryRefKey(ref)}:${field}`
        : coreSearchStableDigest([ref, field, definitionRef]),
    ),
    parsed: decodeRevision(String(revision)),
  }).pipe(
    Option.map(({ id, parsed }) => ({
      field,
      locale,
      origin: OWNER_SOURCE,
      ref,
      representationId: id,
      representationRevision: parsed,
      revision: parsed,
      use: matchUse,
    })),
  );

type MemberOccurrence = NonNullable<DiscoveryTextOccurrence['member']>;

/** One page row's attested match: its witness, whether it may be shown, its member locus and code binding. */
export interface StructuredMatchObservation {
  readonly binding?: CodeBinding;
  readonly display: boolean;
  readonly locus: { readonly level?: 'member'; readonly variantRef?: MemberOccurrence['ref'] };
  readonly witness: StructuredSourceWitness;
}

const memberLocus = (member: MemberOccurrence | undefined): StructuredMatchObservation['locus'] => {
  if (member === undefined) {
    return {};
  }
  return member.display ? { variantRef: member.ref } : { level: 'member' };
};

const uniqueOccurrence = <Kind extends 'code' | 'text'>(
  hit: CoreSearchStructuredHit,
  decision: CoreSearchStructuredOccurrenceDecision | undefined,
  kind: Kind,
): Option.Option<Extract<DiscoveryCodeOccurrence | DiscoveryTextOccurrence, { readonly kind: Kind }>> =>
  decision?.kind === unique
    ? decodeDiscoveryOccurrence(decision.occurrence, hit.document.ref).pipe(
        Option.filter(
          (occurrence): occurrence is Extract<DiscoveryCodeOccurrence | DiscoveryTextOccurrence, { kind: Kind }> =>
            occurrence.kind === kind,
        ),
      )
    : Option.none();

const textObservation = (
  hit: CoreSearchStructuredHit,
  documentRevision: string,
  slot: number,
  role: string,
  source: Option.Option<DiscoveryTextOccurrence>,
): Option.Option<StructuredMatchObservation> =>
  source.pipe(
    Option.filter((text) => text.role === role),
    Option.flatMap((text) =>
      Option.all({
        basis: decodeRef(text.ownerRef).pipe(
          Option.flatMap((owner) =>
            sourceBasis(owner, text.revision, text.field.kind, text.locale ?? nonlinguistic, text.definitionRef),
          ),
        ),
        subject: decodeRef(text.member?.ref ?? hit.document.ref),
      }).pipe(
        Option.map(({ basis, subject }) => ({
          display: text.display,
          locus: memberLocus(text.member),
          witness: {
            basis,
            coherentSubject: subject,
            documentRevision,
            match: { kind: lexical, role, slot },
            productRef: hit.document.ref,
          },
        })),
      ),
    ),
  );

/**
 * The observations of one role of a slot, from the decision Core made for that role. An ambiguous
 * role is decided again over the reasons the shopper may see: a reason on a Variant whose identity
 * may not be shown is set aside first, so it changes nothing in the answer (no Variant, count, gap
 * or order), and the rest are read as Core reads all of them. One reason left is that reason;
 * several name one Variant each, only when each is on its own Variant. A Product-level reason among
 * several, two reasons on one Variant, or an occurrence the projection does not write leaves the
 * role undisclosed. None of this is a preselection.
 */
const roleObservations = (
  hit: CoreSearchStructuredHit,
  revision: string,
  slot: number,
  role: string,
  decision: CoreSearchStructuredOccurrenceDecision | undefined,
): readonly Option.Option<StructuredMatchObservation>[] => {
  if (decision?.kind !== 'ambiguous') {
    return [textObservation(hit, revision, slot, role, uniqueOccurrence(hit, decision, 'text'))];
  }
  const seen: DiscoveryTextOccurrence[] = [];
  for (const occurrence of decision.occurrences) {
    const decoded = decodeDiscoveryOccurrence(occurrence, hit.document.ref);
    if (Option.isNone(decoded) || decoded.value.kind !== 'text' || decoded.value.role !== role) {
      return [Option.none()];
    }
    if (decoded.value.member?.display !== false) {
      seen.push(decoded.value);
    }
  }
  const variants = seen.flatMap(({ member }) => (member === undefined ? [] : [discoveryRefKey(member.ref)]));
  const distinct = seen.length === 1 || (variants.length === seen.length && new Set(variants).size === seen.length);
  return seen.length > 0 && distinct
    ? seen.map((text) => textObservation(hit, revision, slot, role, Option.some(text)))
    : [Option.none()];
};

const slotObservations = (
  hit: CoreSearchStructuredHit,
  documentRevision: string,
  slot: number,
  { occurrences, roles }: NonNullable<CoreSearchStructuredHit['slots']>[number],
): readonly Option.Option<StructuredMatchObservation>[] =>
  occurrences?.length === roles.length
    ? roles.flatMap((role, index) => roleObservations(hit, documentRevision, slot, role, occurrences[index]))
    : [Option.none()];

/**
 * The code Core decided over the occurrences behind every code match; it must be exactly one match
 * and Catalog must grant the code MATCH. A code found by its LOOKUP grant alone keeps the hit but is
 * never a witness, a reason or a target hint.
 */
const codeObservation = (
  hit: CoreSearchStructuredHit,
  documentRevision: string,
): Option.Option<StructuredMatchObservation> => {
  const { codeOccurrence } = hit;
  const target = codeOccurrence?.kind === unique ? codeOccurrence.occurrence.target : undefined;
  return uniqueOccurrence(hit, codeOccurrence, 'code').pipe(
    Option.filter(({ reasonEligible }) => reasonEligible),
    Option.flatMap((decoded) => {
      const [code, other] = hit.codeMatches.filter(
        (match) =>
          target?.kind === 'code' &&
          match.kind === target.code.kind &&
          match.state === target.code.state &&
          match.target === target.code.target &&
          match.member === decoded.member.key,
      );
      const binding = code === undefined ? undefined : structuredCodeTarget(code, hit.document.ref);
      return code === undefined ||
        other !== undefined ||
        binding === undefined ||
        discoveryRefKey(binding.attributedRef) !== discoveryRefKey(decoded.attributedRef)
        ? Option.none()
        : Option.all({
            owner: decodeRef(binding.attributedRef),
            subject: decodeRef(decoded.member.ref),
          }).pipe(
            Option.flatMap(({ owner, subject }) =>
              sourceBasis(owner, decoded.revision, code.kind, nonlinguistic).pipe(
                Option.map((basis): StructuredMatchObservation => ({
                  binding,
                  display: decoded.display,
                  locus: {},
                  witness: {
                    basis,
                    coherentSubject: subject,
                    documentRevision,
                    match: { attributedRef: owner, code, kind: 'code' },
                    productRef: hit.document.ref,
                  },
                })),
              ),
            ),
          );
    }),
  );
};

/**
 * The attested matches of one page row, read from the occurrence evidence Core returns for page
 * rows only: one entry per resolved text reason and one for the code matches. `none` is a
 * match whose source is ambiguous, undeclared, not a reason or not one the Commerce projection
 * writes; it is never disclosed.
 */
export const structuredHitObservations = (
  hit: CoreSearchStructuredHit,
): readonly Option.Option<StructuredMatchObservation>[] => {
  const revision = hit.document.sourceRevision;
  if (revision === undefined) {
    return [...(hit.slots ?? []).map(() => Option.none()), ...(hit.codeMatches.length === 0 ? [] : [Option.none()])];
  }
  return [
    ...(hit.slots ?? []).flatMap((slot, index) => slotObservations(hit, revision, index, slot)),
    ...(hit.codeMatches.length === 0 ? [] : [codeObservation(hit, revision)]),
  ];
};

/** Matching a source does not itself permit revealing it. */
export interface PublicMatchGrant {
  readonly evidence: RetrievalEvidence;
  readonly productRef: CoreSearchResourceRef;
  readonly productRevision: string;
  readonly target?: CommerceSearchCatalogTarget;
}

const isPublicField = Schema.is(MatchReasonFieldKindSchema);

const publicTarget = (
  hit: DiscoveryEvidenceHit,
  evidence: RetrievalEvidence,
  target: PublicMatchGrant['target'],
): Option.Option<CommerceSearchCatalogTarget> => {
  const decoded = decodePublicTarget(target);
  if (Option.isNone(decoded)) {
    return Option.none();
  }
  const { value } = decoded;
  if (evidence.kind === CURRENT_EXACT_CODE || evidence.kind === HISTORICAL_CODE || evidence.kind === CODE_PREFIX) {
    const matching = hit.codeTargets.filter(
      (entry) => coreSearchStableJson(entry.evidence) === coreSearchStableJson(evidence),
    );
    return matching.length > 0 &&
      matching.every((entry) => entry.display && coreSearchStableJson(entry.target) === coreSearchStableJson(value))
      ? Option.some(value)
      : Option.none();
  }
  return value.kind === 'product' && discoveryRefKey(value.productRef) === discoveryRefKey(hit.ref)
    ? Option.some(value)
    : Option.none();
};

/** Only expressly granted public fields and supported locators are copied. */
export const toPublicMatchEvidence = (hit: DiscoveryEvidenceHit, grants: readonly PublicMatchGrant[]) => {
  const allowed = new Map(
    grants.flatMap((grant) =>
      grant.productRevision === hit.revision && discoveryRefKey(grant.productRef) === discoveryRefKey(hit.ref)
        ? [[coreSearchStableJson(grant.evidence), grant] as const]
        : [],
    ),
  );
  const entries = hit.evidence.flatMap((evidence) => {
    const { basis, kind, locator } = evidence;
    const grant = allowed.get(coreSearchStableJson(evidence));
    if (
      grant === undefined ||
      basis.origin === 'ocr' ||
      basis.ref.tenantId !== hit.ref.tenantId ||
      (locator.kind !== entity.kind && locator.kind !== 'text-span')
    ) {
      return [];
    }
    const target = publicTarget(hit, evidence, grant.target);
    const entry = {
      locale: basis.locale,
      locator:
        locator.kind === entity.kind
          ? entity
          : {
              kind: locator.kind,
              length: locator.length,
              offsetUnit: locator.offsetUnit,
              start: locator.start,
            },
      origin: basis.origin,
      reason: kind === lexical ? evidence.mechanism : kind,
      revision: basis.revision,
      sourceRef: {
        moduleId: basis.ref.moduleId,
        resourceId: basis.ref.resourceId,
        resourceType: basis.ref.resourceType,
        tenantId: basis.ref.tenantId,
      },
      use: basis.use,
    };
    const reason = Match.value(evidence).pipe(
      Match.discriminatorsExhaustive('kind')({
        [CODE_PREFIX]: ({ codeKind }) => ({ ...entry, codeKind }),
        [CURRENT_EXACT_CODE]: ({ codeKind }) => ({ ...entry, codeKind }),
        [HISTORICAL_CODE]: () => ({ ...entry, codeKind: 'sku' }),
        lexical: () => (isPublicField(basis.field) ? { ...entry, field: basis.field } : entry),
        semantic: () => entry,
        visual: () => entry,
      }),
    );
    return [Option.isNone(target) ? reason : { ...reason, target: target.value }];
  });
  const [first, ...rest] = new Map(entries.map((entry) => [coreSearchStableJson(entry), entry])).values();
  return first === undefined
    ? ({ kind: 'no-explanation' } as const)
    : ({ entries: [first, ...rest], kind: 'explained' } as const);
};
