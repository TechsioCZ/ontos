import { MAX_GUEST_COVERAGE_PAGE_PRODUCTS } from '@app/assortment-contracts/guest-discovery-coverage';
import type { OperationalScope } from '@app/core-runtime/operations/context';
import type { CoreSearchCompleteSetReadService } from '@app/core-runtime/search/retrieval/complete-set-read';
import {
  CODE_PREFIX,
  CURRENT_EXACT_CODE,
  HISTORICAL_CODE,
  RetrievalCompleteSetEvidenceSchema,
  RetrievalCurrentReadSchema,
  RetrievalEvidenceSchema,
  RetrievalHardPredicateSchema,
  RetrievalMergedHitSchema,
} from '@app/core-runtime/search/retrieval/contracts';
import type {
  RetrievalAuthoritySnapshot,
  RetrievalCurrentRead,
  RetrievalEvidence,
  RetrievalProofPath,
} from '@app/core-runtime/search/retrieval/contracts';
import type { RetrievalCompleteRead, RetrievalPortFailure } from '@app/core-runtime/search/retrieval/ports';
import { coreSearchStableDigest, coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredHit,
  CoreSearchStructuredPage,
  CoreSearchStructuredPageBasis,
} from '@app/core-runtime/search/structured/contracts';
import { Effect, Option, Ref, Result, Schema } from 'effect';

import { DiscoveryCatalogProductRefSchema } from '@app/commerce-search-contracts/domain/target-hint';
import { readNow } from '../read-clock.ts';
import { sameIdentity } from '../release.ts';
import type { QueryUnavailable } from '../outcome.ts';
import type { DiscoveryReleaseEvidence, DiscoveryReleaseIdentity, VerifiedDiscoveryRelease } from '../release.ts';

import { structuredMatchEvidence } from './evidence.ts';
import type { StructuredSourceWitness } from './evidence.ts';
import { commerceDiscoveryOperation } from './plan.ts';

const unsupported = { kind: 'unsupported' } as const;
const unavailable = { kind: 'unavailable' } as const;
const isProduct = Schema.is(DiscoveryCatalogProductRefSchema);

type CompleteInput = Parameters<CoreSearchCompleteSetReadService['read']>[1];

/** The original, request-local observation returned by the verified listing reader. */
interface CompleteListingObservation {
  readonly completeInput?: CompleteInput;
  readonly continuation: boolean;
  readonly evidence: DiscoveryReleaseEvidence;
  readonly identity: DiscoveryReleaseIdentity;
  readonly isAdmittedScope: (scope: OperationalScope) => boolean;
  readonly page: CoreSearchStructuredPage;
  readonly proof: VerifiedDiscoveryRelease;
  readonly rereadIdentity: () => Effect.Effect<DiscoveryReleaseIdentity, InstanceType<typeof QueryUnavailable>>;
}

export interface SealedCompleteListing {
  readonly authority: RetrievalAuthoritySnapshot;
  /** Independently known from trusted Core scope evidence, not from the lane row. */
  readonly coreScopeId: CoreSearchStructuredPageBasis['scopeId'];
  readonly members: readonly (typeof RetrievalMergedHitSchema.Type)[];
  readonly observation: CompleteListingObservation;
  readonly scope: OperationalScope;
  readonly witnesses: readonly (readonly StructuredSourceWitness[])[];
}

export interface CommerceCompleteListingReader {
  /** Compile the exact predicates and order or return unsupported. Always start at the root and request Core total. */
  readonly read: (
    scope: OperationalScope,
    input: CompleteInput,
  ) => Effect.Effect<SealedCompleteListing, RetrievalPortFailure>;
}

const coversWholeRelation = (listing: SealedCompleteListing, tenantId: string): boolean => {
  const {
    members,
    observation: { continuation, evidence: release, page },
  } = listing;
  const { hits, next, total } = page;
  if (
    continuation ||
    total === undefined ||
    total !== hits.length ||
    total !== members.length ||
    total !== release.productRefs.length ||
    total > MAX_GUEST_COVERAGE_PAGE_PRODUCTS ||
    next !== undefined
  ) {
    return false;
  }
  if (!release.productRefs.every((ref) => isProduct(ref) && ref.tenantId === tenantId)) {
    return false;
  }
  const released = new Set(release.productRefs.map((ref) => ref.resourceId));
  const seen = new Set<string>();
  return (
    released.size === total &&
    hits.every(({ document }, index) => {
      const member = members[index];
      const { ref, sourceRevision } = document;
      if (
        member === undefined ||
        document.archived ||
        !isProduct(ref) ||
        !isProduct(member.ref) ||
        ref.tenantId !== tenantId ||
        member.ref.tenantId !== tenantId ||
        ref.resourceId !== member.ref.resourceId ||
        sourceRevision !== member.revision ||
        !released.has(ref.resourceId) ||
        seen.has(ref.resourceId)
      ) {
        return false;
      }
      seen.add(ref.resourceId);
      return true;
    })
  );
};

const sameRef = Schema.toEquivalence(RetrievalMergedHitSchema.fields.ref);
const sameEvidence = Schema.toEquivalence(RetrievalEvidenceSchema);
const samePredicate = Schema.toEquivalence(RetrievalHardPredicateSchema);
type Member = typeof RetrievalMergedHitSchema.Type;
interface MemberProof {
  readonly hit: CoreSearchStructuredHit;
  readonly input: CompleteInput;
  readonly member: Member;
  readonly sources: readonly StructuredSourceWitness[];
}

const matchesSource = (proof: MemberProof, path: RetrievalProofPath, evidence: RetrievalEvidence) =>
  proof.sources.some((source) => {
    if (!sameRef(source.coherentSubject, path.coherentSubject)) {
      return false;
    }
    const matched = structuredMatchEvidence(proof.hit, source, proof.input.request.requiredTextSlots);
    return matched !== undefined && sameEvidence(matched, evidence);
  });

const grantsPath = (proof: MemberProof, path: RetrievalProofPath, read: RetrievalCurrentRead) => {
  const {
    input: { group, request },
    member,
  } = proof;
  return (
    read.group === group &&
    sameRef(read.ref, member.ref) &&
    read.revision === member.revision &&
    sameRef(read.coherentSubject, path.coherentSubject) &&
    path.satisfiedPredicates.every((predicate) => {
      const results = read.predicateResults.filter(
        (result) => result.predicate.id === predicate.id && result.predicate.ownerModuleId === predicate.ownerModuleId,
      );
      const [result] = results;
      return (
        results.length === 1 &&
        result?.status === 'satisfied' &&
        sameRef(result.coherentSubject, path.coherentSubject) &&
        samePredicate(result.predicate, predicate)
      );
    }) &&
    path.evidence.every(
      (evidence) =>
        evidence.basis.ref.tenantId === request.tenantId &&
        ((evidence.kind !== CURRENT_EXACT_CODE && evidence.kind !== HISTORICAL_CODE && evidence.kind !== CODE_PREFIX) ||
          evidence.attributedRef.tenantId === request.tenantId) &&
        read.evidenceGrants.some(({ evidence: granted }) => sameEvidence(evidence, granted)) &&
        matchesSource(proof, path, evidence),
    )
  );
};

const lexical = 'lexical';
const matchesAggregate = (member: Member): boolean => {
  const membership = [CURRENT_EXACT_CODE, lexical, HISTORICAL_CODE, CODE_PREFIX].find((kind) =>
    member.paths.some((path) => path.membership === kind),
  );
  const evidence = member.paths.flatMap((path) => path.evidence);
  const distinct = evidence.filter(
    (entry, index) => !evidence.slice(0, index).some((previous) => sameEvidence(previous, entry)),
  );
  return (
    member.membership === membership &&
    member.evidence.length === distinct.length &&
    distinct.every((entry) => member.evidence.some((item) => sameEvidence(item, entry)))
  );
};

const provedMembership = (evidence: readonly RetrievalEvidence[], requiredSlots: readonly string[]) => {
  if (evidence.some(({ kind }) => kind === CURRENT_EXACT_CODE)) {
    return CURRENT_EXACT_CODE;
  }
  const slots = new Set(evidence.flatMap((item) => (item.kind === lexical ? item.slots : [])));
  if (slots.size > 0 && requiredSlots.every((slot) => slots.has(slot))) {
    return lexical;
  }
  if (evidence.some(({ kind }) => kind === HISTORICAL_CODE)) {
    return HISTORICAL_CODE;
  }
  return evidence.some(({ kind }) => kind === CODE_PREFIX) ? CODE_PREFIX : undefined;
};

const resultKey = ({ group, ref }: Pick<RetrievalCurrentRead, 'group' | 'ref'>) =>
  coreSearchStableJson([group, ref.moduleId, ref.resourceType, ref.tenantId, ref.resourceId]);
const subjectKey = ({ moduleId, resourceId, resourceType, tenantId }: RetrievalCurrentRead['coherentSubject']) =>
  coreSearchStableJson([moduleId, resourceType, tenantId, resourceId]);
const sameRead = Schema.toEquivalence(RetrievalCurrentReadSchema);
type CurrentReads = Map<string, { readonly revision: string; readonly subjects: Map<string, RetrievalCurrentRead> }>;

const indexCurrentReads = (
  authority: RetrievalAuthoritySnapshot,
  request: CompleteInput['request'],
): Option.Option<CurrentReads> => {
  const groups = new Set(request.groups);
  const index: CurrentReads = new Map();
  let conflict = false;
  for (const read of authority.reads) {
    if (read.ref.tenantId === request.tenantId && groups.has(read.group) && read.evidenceGrants.length > 0) {
      const key = resultKey(read);
      const entry = index.get(key) ?? { revision: read.revision, subjects: new Map<string, RetrievalCurrentRead>() };
      const subject = subjectKey(read.coherentSubject);
      const previous = entry.subjects.get(subject);
      if (entry.revision !== read.revision || (previous !== undefined && !sameRead(previous, read))) {
        conflict = true;
        break;
      }
      entry.subjects.set(subject, read);
      index.set(key, entry);
    }
  }
  return conflict ? Option.none() : Option.some(index);
};

const provesPath = (proof: MemberProof, path: RetrievalProofPath, reads: CurrentReads) => {
  const { group, request } = proof.input;
  const read = reads.get(resultKey({ group, ref: proof.member.ref }))?.subjects.get(subjectKey(path.coherentSubject));
  return (
    path.coherentSubject.tenantId === request.tenantId &&
    path.membership === provedMembership(path.evidence, request.requiredTextSlots) &&
    path.satisfiedPredicates.length === request.hardPredicates.length &&
    request.hardPredicates.every((predicate) =>
      path.satisfiedPredicates.some((item) => samePredicate(item, predicate)),
    ) &&
    read !== undefined &&
    grantsPath(proof, path, read)
  );
};

const provesMembers = (listing: SealedCompleteListing, input: CompleteInput) => {
  const { request } = input;
  const {
    authority,
    members,
    observation: { page },
    witnesses,
  } = listing;
  const reads = indexCurrentReads(authority, request);
  return (
    Option.isSome(reads) &&
    authority.consumer === request.consumer &&
    authority.tenantId === request.tenantId &&
    authority.requestBinding === request.requestBinding &&
    page.hits.every((hit, index) => {
      const member = members[index];
      const sources = witnesses[index];
      return (
        member !== undefined &&
        sources !== undefined &&
        matchesAggregate(member) &&
        member.paths.every((path) => provesPath({ hit, input, member, sources }, path, reads.value))
      );
    })
  );
};

const supportsCompleteInput = ({ group, ownerSort, request }: CompleteInput) =>
  ownerSort.kind === 'none' &&
  request.consumer === commerceDiscoveryOperation &&
  group === 'PRODUCTS' &&
  request.groups.length === 1 &&
  request.groups[0] === group &&
  request.mode === 'RANK_ONLY' &&
  request.paths.includes(lexical);

/** Request-local binding of the exact checked listing to its release proof. */
interface VerifiedCompleteListing {
  readonly completeInput: CompleteInput;
  readonly listing: SealedCompleteListing;
  readonly proof: VerifiedDiscoveryRelease;
  readonly scope: OperationalScope;
}

const verifyCompletePublication = Effect.fn('CommerceSearch.verifyCompletePublication')(
  function* verifyCompletePublication(
    value: SealedCompleteListing,
    input: CompleteInput,
    scope: OperationalScope,
  ): Effect.fn.Return<Option.Option<VerifiedCompleteListing>> {
    const { observation } = value;
    const {
      completeInput: bound,
      evidence: { guest },
      identity,
      page,
      proof,
    } = observation;
    if (
      value.scope !== scope ||
      !observation.isAdmittedScope(scope) ||
      guest.tenantId !== scope.tenantId ||
      guest.sellingLegalEntityId !== scope.legalEntityId ||
      guest.storefrontAppId !== scope.trustedStorefrontId ||
      bound === undefined ||
      coreSearchStableJson(bound) !== coreSearchStableJson(input) ||
      !supportsCompleteInput(bound) ||
      bound.request.tenantId !== scope.tenantId ||
      page.basis.activeRevision !== identity.coreActiveRevision ||
      page.basis.invalidationRevision !== identity.coreInvalidationRevision ||
      page.basis.scopeId !== value.coreScopeId
    ) {
      return Option.none();
    }
    const listing = { ...value, members: structuredClone(value.members) };
    if (!coversWholeRelation(listing, scope.tenantId) || !provesMembers(listing, bound)) {
      return Option.none();
    }
    const fresh = yield* observation.rereadIdentity().pipe(Effect.result);
    return Result.isSuccess(fresh) && sameIdentity(identity, fresh.success)
      ? Option.some({ completeInput: bound, listing, proof, scope })
      : Option.none();
  },
);

export interface CommerceCompleteReader extends CoreSearchCompleteSetReadService {
  /** Internal request-local handoff; the Core result carries no additional evidence or authority. */
  readonly verifiedListingFor: (result: RetrievalCompleteRead) => Effect.Effect<Option.Option<VerifiedCompleteListing>>;
}

/** Create once per request. Complete Product reads are separate from discovery pages and candidate top-k. */
export const commerceCompleteSetRead = Effect.fn('CommerceSearch.makeCompleteSetRead')(function* makeCompleteSetRead(
  listing: CommerceCompleteListingReader,
  admittedScope: OperationalScope,
): Effect.fn.Return<CommerceCompleteReader> {
  const verifiedResults = yield* Ref.make<
    readonly { readonly result: RetrievalCompleteRead; readonly verified: VerifiedCompleteListing }[]
  >([]);
  return {
    read: Effect.fn('CommerceSearch.completeSetRead')(
      function* read(scope, input): Effect.fn.Return<RetrievalCompleteRead> {
        if (!supportsCompleteInput(input)) {
          return unsupported;
        }
        if (scope !== admittedScope || input.request.tenantId !== scope.tenantId) {
          return unavailable;
        }
        const result = yield* listing.read(scope, input).pipe(Effect.result);
        if (Result.isFailure(result)) {
          return result.failure;
        }
        const verified = yield* verifyCompletePublication(result.success, input, scope);
        if (Option.isNone(verified)) {
          return unavailable;
        }
        const { completeInput: bound, listing: verifiedListing } = verified.value;
        const { members, observation } = verifiedListing;
        const { seal } = observation.evidence;
        const authorityRevision = coreSearchStableDigest([
          seal.catalogBasis,
          seal.classificationBasis,
          seal.digest,
          seal.policyEpoch,
        ]);
        const evidence = Schema.decodeUnknownOption(RetrievalCompleteSetEvidenceSchema, { onExcessProperty: 'error' })({
          authorityRef: {
            moduleId: 'commerce.assortment',
            resourceId: seal.setId,
            resourceType: 'commerce.assortment.guest-discovery-coverage',
            tenantId: scope.tenantId,
          },
          authorityRevision,
          distinctCount: members.length,
          group: bound.group,
          kind: 'owner-verified-complete-set',
          matchingMode: bound.request.mode,
          requestBinding: bound.request.requestBinding,
          setRevision: coreSearchStableDigest([
            authorityRevision,
            observation.page.basis,
            bound.request.requestBinding,
          ]),
        });
        if (Option.isNone(evidence)) {
          return unavailable;
        }
        const ready = { evidence: evidence.value, kind: 'ready', members } as const;
        if (!verified.value.proof.allowsReleaseAt(yield* readNow)) {
          return unavailable;
        }
        yield* Ref.update(verifiedResults, (results) => [...results, { result: ready, verified: verified.value }]);
        return ready;
      },
    ),
    verifiedListingFor: (result) =>
      Ref.get(verifiedResults).pipe(
        Effect.map((results) => Option.fromUndefinedOr(results.find((entry) => entry.result === result)?.verified)),
      ),
  };
});
