import { MAX_GUEST_COVERAGE_PAGE_PRODUCTS } from '@app/assortment-contracts/guest-discovery-coverage';
import type {
  CatalogSearchInterval,
  CatalogSearchPosition,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { DateTime, Effect, Match, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Hex } from 'effect/encoding';

import {
  applicabilityCounterpartyRef,
  coverageRefKey as ownerRefKey,
  encodeCoverageParts,
  GuestCoverageMemberSchema,
  GuestCoveragePageReceiptSchema,
  GuestCoverageSetIdSchema,
  guestCoverageProofId,
  intersectCoverageIntervals,
  isInsideCoveragePage,
} from '../../shared/domain/guest-coverage-set.ts';
import type { GuestCoverageMember } from '../../shared/domain/guest-coverage-set.ts';
import {
  guestCoveragePagePositivesDigest,
  guestCoverageSetDigest,
  sealGuestCoverageSet,
} from './guest-coverage-basis.ts';
import type { GuestCoverageBuildBasis } from './guest-coverage-basis.ts';
import { coverageSliceColumns, sameCoverageSlice } from './coverage-audience.ts';
import type { CoverageBuildStep } from './coverage-audience.ts';
import { GuestCoverageRepository } from './guest-coverage-set.repository.ts';
import type {
  CoverageBuildRow,
  CoverageMemberRow,
  CoveragePageRow,
  CoverageSealRow,
} from './guest-coverage-set.repository.ts';

const BASIS_CHANGED = 'BASIS_CHANGED';
const BUILD_INCONSISTENT = 'BUILD_INCONSISTENT';
const BUILD_UNKNOWN = 'BUILD_UNKNOWN';
const COVER_INCOMPLETE = 'COVER_INCOMPLETE';
const PAGE_OUT_OF_ORDER = 'PAGE_OUT_OF_ORDER';
const NO_COMMON_INTERVAL = 'NO_COMMON_INTERVAL';

export class GuestCoverageStageRejected extends Schema.TaggedError<GuestCoverageStageRejected>()(
  'GuestCoverageStageRejected',
  {
    reason: Schema.Literals([
      BASIS_CHANGED,
      BUILD_INCONSISTENT,
      BUILD_UNKNOWN,
      COVER_INCOMPLETE,
      PAGE_OUT_OF_ORDER,
      NO_COMMON_INTERVAL,
    ]),
  },
) {}

const reject = (reason: GuestCoverageStageRejected['reason']) => new GuestCoverageStageRejected({ reason });
const digest = (parts: readonly string[]) => `v1-${Hex.encode(sha256(utf8ToBytes(encodeCoverageParts(parts))))}`;
type Request<Step extends 'BEGIN' | 'PAGE' | 'PATCH' | 'SEAL' | 'STATUS'> = CoverageBuildStep<Step>;
type Products = Request<'PAGE'>['productRefs'];
type ProofBasis = Pick<CoveragePageRow, 'catalogBasis' | 'classificationBasis' | 'policyEpoch' | 'sliceBasisKey'>;

interface EvaluatedPage {
  readonly basis: GuestCoverageBuildBasis;
  readonly positives: readonly GuestCoverageMember[];
}

const sameBasis = (left: ProofBasis, right: ProofBasis) =>
  left.catalogBasis === right.catalogBasis &&
  left.classificationBasis === right.classificationBasis &&
  left.policyEpoch === right.policyEpoch &&
  left.sliceBasisKey === right.sliceBasisKey;
const sameSlice = sameCoverageSlice;
const times = (row: Pick<CoveragePageRow, 'validFrom' | 'validUntil'>) => ({
  validFrom: DateTime.fromDateUnsafe(row.validFrom),
  validUntil: DateTime.fromDateUnsafe(row.validUntil),
});
const storeTimes = (value: Pick<GuestCoverageBuildBasis, 'validFrom' | 'validUntil'>) => ({
  validFrom: DateTime.toDateUtc(value.validFrom),
  validUntil: DateTime.toDateUtc(value.validUntil),
});
const proofFields = (basis: Omit<ProofBasis, 'catalogBasis'>) => ({
  classificationBasis: basis.classificationBasis,
  policyEpoch: basis.policyEpoch,
  sliceBasisKey: basis.sliceBasisKey,
});
const coverFields = (basis: ProofBasis) => ({ catalogBasis: basis.catalogBasis, ...proofFields(basis) });
/**
 * The storefront ref names the attested Registry application UUID; the slug is checked separately by `sameSlice`.
 * A Guest build is proven for the Guest only, a Counterparty build for exactly its own Counterparty.
 */
const ownerMatches = (
  scope: Pick<CoverageBuildRow, 'tenantId' | 'legalEntityId'>,
  basis: GuestCoverageBuildBasis,
  build: Pick<
    CoverageBuildRow,
    'buildId' | 'catalogBasis' | 'channel' | 'counterpartyId' | 'marketId' | 'sliceBasisKey' | 'storefrontApplicationId'
  >,
) => {
  const { applicability } = basis;
  const matches = (ref: typeof applicability.channelRef, moduleId: string, resourceType: string, resourceId: string) =>
    ref.tenantId === scope.tenantId &&
    ref.moduleId === moduleId &&
    ref.resourceType === resourceType &&
    ref.resourceId === resourceId;
  const counterpartyRef = applicabilityCounterpartyRef(applicability);
  const sameAudience =
    build.counterpartyId === null
      ? applicability.subjectClass === 'GUEST' && counterpartyRef === undefined
      : applicability.subjectClass === 'COUNTERPARTY' &&
        counterpartyRef !== undefined &&
        matches(counterpartyRef, 'party.registry', 'party.registry.counterparty', build.counterpartyId);
  return (
    applicability.tenantId === scope.tenantId &&
    sameAudience &&
    applicability.decisionPurpose === 'VISIBILITY' &&
    matches(applicability.sellingLegalEntityRef, 'core.identity', 'core.identity.legal-entity', scope.legalEntityId) &&
    matches(
      applicability.commerceMarketRef,
      'commerce.market-catalog',
      'commerce.market-catalog.market',
      build.marketId,
    ) &&
    matches(applicability.channelRef, 'commerce.channel', 'commerce.channel.channel', build.channel) &&
    matches(
      applicability.storefrontRef,
      'commerce.storefront-registry',
      'commerce.storefront-registry.storefront-application',
      build.storefrontApplicationId,
    ) &&
    basis.buildId === build.buildId &&
    basis.catalogBasis === build.catalogBasis &&
    basis.sliceBasisKey === build.sliceBasisKey
  );
};

type PersistedBuildInput = Omit<CoverageBuildRow, 'tenantId' | 'legalEntityId' | 'recordedAt'>;
const start = Effect.fn('GuestCoverageStage.start')(function* start(input: PersistedBuildInput) {
  const repo = yield* GuestCoverageRepository;
  const row = (yield* repo.insertBuild(input)) ?? (yield* repo.build(input.buildId));
  if (
    row === undefined ||
    !sameSlice(row, input) ||
    row.buildKind !== input.buildKind ||
    row.buildVersion !== input.buildVersion ||
    row.catalogBasis !== input.catalogBasis ||
    row.previousDigest !== input.previousDigest ||
    row.previousSetId !== input.previousSetId ||
    row.sliceBasisKey !== input.sliceBasisKey ||
    row.storefrontApplicationId !== input.storefrontApplicationId
  ) {
    return yield* reject(BUILD_INCONSISTENT);
  }
  return row;
});

/** The application UUID comes only from the owner-attested material basis, never from the request slice. */
export const beginGuestCoverage = (
  request: Request<'BEGIN'>,
  basis: { readonly basisKey: string; readonly storefrontApplicationId: string },
) =>
  start({
    ...coverageSliceColumns(request.slice),
    buildId: request.buildId,
    buildKind: 'COVER',
    buildVersion: request.buildVersion,
    catalogBasis: request.catalogBasis,
    previousDigest: null,
    previousSetId: null,
    sliceBasisKey: basis.basisKey,
    storefrontApplicationId: basis.storefrontApplicationId,
  });

/** Catalog's terminal empty AFTER interval has no through-ID, not a copy of its cursor. */
export const catalogCoverageInterval = (interval: CatalogSearchInterval, position: CatalogSearchPosition) => ({
  afterProductId: Match.valueTags(interval, { AFTER: ({ afterProductId }) => afterProductId, ROOT: () => null }),
  terminal: Match.valueTags(position, { MORE: () => false, SUFFIX_EXHAUSTED: () => true }),
  throughProductId: interval.throughProductId ?? null,
});
type Interval = ReturnType<typeof catalogCoverageInterval>;
const matchesInterval = (request: Request<'PAGE'>['interval'], owner: Interval) =>
  owner.afterProductId === (request.kind === 'after' ? request.afterProductId : null) &&
  owner.throughProductId === (request.throughProductId ?? null) &&
  owner.terminal === request.terminal;

const coverageRefKey = (ref: { readonly resourceId: string; readonly tenantId: string }) =>
  encodeCoverageParts([ref.tenantId, ref.resourceId]);
const productKeys = (products: Products) => products.map(coverageRefKey);
const exactProducts = (left: Products, right: Products) =>
  encodeCoverageParts(productKeys(left)) === encodeCoverageParts(productKeys(right));

const decodeMember = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageMemberSchema));
const fromMember = (row: CoverageMemberRow) =>
  decodeMember({
    ...times(row),
    buildId: row.buildId,
    classificationBasis: row.classificationBasis,
    coverageRef: {
      moduleId: 'commerce.assortment',
      resourceId: row.coverageRef,
      resourceType: 'commerce.assortment.guest-coverage-proof',
      tenantId: row.tenantId,
    },
    pageOrdinal: row.pageOrdinal,
    policyEpoch: row.policyEpoch,
    productRef: {
      moduleId: 'commerce.catalog',
      resourceId: row.productRef,
      resourceType: 'commerce.catalog.product',
      tenantId: row.tenantId,
    },
    sliceBasisKey: row.sliceBasisKey,
  });
const toMember = (member: GuestCoverageMember) => ({
  ...proofFields(member),
  ...storeTimes(member),
  buildId: member.buildId,
  coverageRef: member.coverageRef.resourceId,
  pageOrdinal: member.pageOrdinal,
  productRef: member.productRef.resourceId,
});
interface PageEndpoints {
  afterProductId?: string;
  terminal: boolean;
  throughProductId?: string;
}
const endpoints = (interval: Pick<Interval, 'afterProductId' | 'throughProductId' | 'terminal'>) => {
  const result: PageEndpoints = {
    terminal: interval.terminal,
  };
  if (interval.afterProductId !== null) {
    result.afterProductId = interval.afterProductId;
  }
  if (interval.throughProductId !== null) {
    result.throughProductId = interval.throughProductId;
  }
  return result;
};
const decodeReceipt = Schema.decodeUnknownEffect(Schema.toType(GuestCoveragePageReceiptSchema));
const fromReceipt = (row: Omit<CoveragePageRow, 'tenantId' | 'legalEntityId' | 'recordedAt'>) =>
  decodeReceipt({
    ...coverFields(row),
    ...times(row),
    ...endpoints(row),
    buildId: row.buildId,
    pageOrdinal: row.pageOrdinal,
    positivesDigest: row.positivesDigest,
  });

const validateEvaluation = Effect.fn('GuestCoverageStage.validateEvaluation')(function* validateEvaluation(
  {
    evaluation: { basis, positives },
    ordinal,
    products,
  }: { readonly evaluation: EvaluatedPage; readonly ordinal: number; readonly products: Products },
  tenant: string,
) {
  const pageKeys = new Set(productKeys(products));
  const positiveKeys = new Set(positives.map(({ productRef }) => coverageRefKey(productRef)));
  if (
    pageKeys.size !== products.length ||
    products.length > MAX_GUEST_COVERAGE_PAGE_PRODUCTS ||
    !products.every(({ tenantId }) => tenantId === tenant) ||
    positiveKeys.size !== positives.length ||
    !positives.every(
      (member) =>
        Schema.is(GuestCoverageMemberSchema)(member) &&
        member.buildId === basis.buildId &&
        member.pageOrdinal === ordinal &&
        member.classificationBasis === basis.classificationBasis &&
        member.policyEpoch === basis.policyEpoch &&
        member.sliceBasisKey === basis.sliceBasisKey &&
        pageKeys.has(coverageRefKey(member.productRef)),
    )
  ) {
    return yield* reject(BUILD_INCONSISTENT);
  }
  if (Option.isNone(intersectCoverageIntervals([basis, ...positives]))) {
    return yield* reject(NO_COMMON_INTERVAL);
  }
  return true;
});

const validateCoverPage = Effect.fn('GuestCoverageStage.validateCoverPage')(function* validateCoverPage(
  receipt: Omit<CoveragePageRow, 'tenantId' | 'legalEntityId' | 'recordedAt'>,
  products: Products,
) {
  const interval = yield* fromReceipt(receipt);
  return products.every(({ resourceId }) => isInsideCoveragePage(interval, resourceId))
    ? interval
    : yield* reject(BUILD_INCONSISTENT);
});

const follows = (
  ordinal: number,
  last: CoveragePageRow | undefined,
  changed: readonly string[] | null,
  interval: Interval,
) =>
  (last?.pageOrdinal ?? -1) + 1 === ordinal &&
  last?.terminal !== true &&
  (changed !== null || (last?.throughProductId ?? null) === interval.afterProductId);

const memberIdentity = (member: GuestCoverageMember) =>
  encodeCoverageParts([ownerRefKey(member.productRef), ownerRefKey(member.coverageRef)]);

const patchChain = Effect.fn('GuestCoverageStage.patchChain')(function* patchChain(
  receipts: readonly CoveragePageRow[],
  expected: ReadonlySet<string>,
  basis: ProofBasis,
  terminal: boolean,
) {
  const changed = receipts.flatMap(({ changedProductIds }) => changedProductIds ?? []);
  const ids = new Set(changed);
  if (
    ids.size !== changed.length ||
    !changed.every((id) => expected.has(id)) ||
    !receipts.every(
      (receipt, index) =>
        receipt.changedProductIds !== null &&
        receipt.afterProductId === null &&
        receipt.throughProductId === null &&
        receipt.pageOrdinal === index &&
        receipt.terminal === (terminal && index === receipts.length - 1),
    )
  ) {
    return yield* reject(BUILD_INCONSISTENT);
  }
  if (!receipts.every((receipt) => sameBasis(receipt, basis))) {
    return yield* reject(BASIS_CHANGED);
  }
  if (terminal && ids.size !== expected.size) {
    return yield* reject(COVER_INCOMPLETE);
  }
  return ids;
});

const appendPatch = Effect.fn('GuestCoverageStage.appendPatch')(function* appendPatch(
  buildId: string,
  ordinal: number,
  requestedIds: readonly string[],
  expected: ReadonlySet<string> | undefined,
  basis: ProofBasis,
  terminal: boolean,
) {
  if (expected === undefined) {
    return Option.none();
  }
  const repo = yield* GuestCoverageRepository;
  const receipts = (yield* repo.pages(buildId)).filter(({ pageOrdinal }) => pageOrdinal < ordinal);
  const priorIds = yield* patchChain(receipts, expected, basis, false);
  const changedSet = new Set([...priorIds, ...requestedIds]);
  if (changedSet.size !== priorIds.size + requestedIds.length) {
    return yield* reject(BUILD_INCONSISTENT);
  }
  if (terminal && changedSet.size !== expected.size) {
    return yield* reject(COVER_INCOMPLETE);
  }
  return Option.some({ changedSet, receipts });
});

const replayPatch = Effect.fn('GuestCoverageStage.replayPatch')(function* replayPatch(
  buildId: string,
  expected: ReadonlySet<string> | undefined,
  basis: ProofBasis,
) {
  if (expected === undefined) {
    return Option.none();
  }
  const repo = yield* GuestCoverageRepository;
  const receipts = yield* repo.pages(buildId);
  const changedSet = yield* patchChain(receipts, expected, basis, receipts.at(-1)?.terminal === true);
  return Option.some({ changedSet, receipts });
});

const stage = Effect.fn('GuestCoverageStage.stage')(function* stage(input: {
  readonly build: CoverageBuildRow;
  readonly changed: readonly string[] | null;
  readonly evaluation: EvaluatedPage;
  readonly expectedChanges?: ReadonlySet<string>;
  readonly interval: Interval;
  readonly ordinal: number;
  readonly products: Products;
  readonly requestDigest: string;
}) {
  const repo = yield* GuestCoverageRepository;
  const { build, changed, evaluation, interval, ordinal, products, requestDigest } = input;
  const { basis, positives } = evaluation;
  if (!ownerMatches(repo.scope, basis, build)) {
    return yield* reject(BASIS_CHANGED);
  }
  const requestedIds = products.map(({ resourceId }) => resourceId);
  const pageMembers = () =>
    requestedIds.length === 0 ? Effect.succeed([]) : repo.pageMembers(build.buildId, ordinal, requestedIds);
  const replay = Effect.fn('GuestCoverageStage.replay')(function* replay(row: CoveragePageRow) {
    if (
      row.requestDigest !== requestDigest ||
      row.pageOrdinal !== ordinal ||
      row.afterProductId !== interval.afterProductId ||
      row.throughProductId !== interval.throughProductId ||
      row.terminal !== interval.terminal ||
      (changed === null
        ? row.changedProductIds !== null
        : row.changedProductIds === null || encodeCoverageParts(row.changedProductIds) !== encodeCoverageParts(changed))
    ) {
      return yield* reject(BUILD_INCONSISTENT);
    }
    if (!sameBasis(row, basis)) {
      return yield* reject(BASIS_CHANGED);
    }
    const patch = yield* replayPatch(build.buildId, input.expectedChanges, basis);
    yield* validateEvaluation(input, repo.scope.tenantId);
    const stored = yield* pageMembers();
    const decoded = yield* Effect.option(Effect.forEach(stored, fromMember, { concurrency: 1 }));
    if (Option.isNone(decoded)) {
      return yield* reject(BUILD_INCONSISTENT);
    }
    const members = decoded.value;
    const fresh = new Set(positives.map(memberIdentity));
    if (
      members.length !== fresh.size ||
      !members.every((member) => fresh.has(memberIdentity(member))) ||
      row.positivesDigest !==
        guestCoveragePagePositivesDigest({ buildId: basis.buildId, pageOrdinal: ordinal, positives: members })
    ) {
      return yield* reject(BUILD_INCONSISTENT);
    }
    if (Option.isNone(intersectCoverageIntervals([times(row), basis, ...members, ...positives]))) {
      return yield* reject(NO_COMMON_INTERVAL);
    }
    return { included: stored, patch };
  });
  const existing = yield* repo.page(build.buildId, ordinal);
  if (existing !== undefined) {
    return yield* replay(existing);
  }
  const last = yield* repo.latestPage(build.buildId);
  if (last !== undefined && last.pageOrdinal >= ordinal) {
    const concurrent = yield* repo.page(build.buildId, ordinal);
    return concurrent === undefined
      ? yield* reject(changed === null ? PAGE_OUT_OF_ORDER : BUILD_INCONSISTENT)
      : yield* replay(concurrent);
  }
  const pending = yield* appendPatch(
    build.buildId,
    ordinal,
    requestedIds,
    input.expectedChanges,
    basis,
    interval.terminal,
  );
  if (!follows(ordinal, last, changed, interval)) {
    return yield* reject(PAGE_OUT_OF_ORDER);
  }
  if (last !== undefined && !sameBasis(last, basis)) {
    return yield* reject(BASIS_CHANGED);
  }
  yield* validateEvaluation(input, repo.scope.tenantId);
  const receipt = {
    ...coverFields(basis),
    ...interval,
    ...storeTimes(basis),
    buildId: build.buildId,
    changedProductIds: changed === null ? null : [...changed],
    pageOrdinal: ordinal,
    positivesDigest: guestCoveragePagePositivesDigest({ buildId: basis.buildId, pageOrdinal: ordinal, positives }),
    requestDigest,
  };
  if (changed === null) {
    yield* validateCoverPage(receipt, products);
  }
  // The ordinal PK arbitrates competing writers. No UPDATE grant or lock on a mutable head is needed.
  const inserted = yield* repo.insertPage(receipt);
  if (inserted === undefined) {
    const concurrent = yield* repo.page(build.buildId, ordinal);
    return concurrent === undefined ? yield* reject(BUILD_INCONSISTENT) : yield* replay(concurrent);
  }
  yield* repo.insertMembers(positives.map(toMember));
  const included = yield* pageMembers();
  const patch = pending.pipe(
    Option.map(({ changedSet, receipts }) => ({ changedSet, receipts: [...receipts, inserted] })),
  );
  return { included, patch };
});

export const stageGuestCoveragePage = Effect.fn('GuestCoverageStage.page')(function* stageGuestCoveragePage(
  request: Request<'PAGE'>,
  evaluation: EvaluatedPage,
  owner: {
    readonly catalogBasis: string;
    readonly interval: CatalogSearchInterval;
    readonly position: CatalogSearchPosition;
    readonly productRefs: Products;
  },
) {
  const repo = yield* GuestCoverageRepository;
  const build = yield* repo.build(request.buildId);
  if (build?.buildKind !== 'COVER') {
    return yield* reject(BUILD_UNKNOWN);
  }
  const interval = catalogCoverageInterval(owner.interval, owner.position);
  if (build.catalogBasis !== request.catalogBasis || request.catalogBasis !== owner.catalogBasis) {
    return yield* reject(BASIS_CHANGED);
  }
  if (!matchesInterval(request.interval, interval) || !exactProducts(request.productRefs, owner.productRefs)) {
    return yield* reject(BUILD_INCONSISTENT);
  }
  const { included } = yield* stage({
    build,
    changed: null,
    evaluation,
    interval,
    ordinal: request.pageOrdinal,
    products: request.productRefs,
    requestDigest: digest([
      request.step,
      request.catalogBasis,
      interval.afterProductId ?? '',
      interval.throughProductId ?? '',
      String(interval.terminal),
      ...productKeys(request.productRefs),
    ]),
  });
  return included;
});

const setIdentity = () => Schema.decodeUnknownEffect(GuestCoverageSetIdSchema)(SecureRandom.uuidV4Unsafe());
const persistSeal = Effect.fn('GuestCoverageStage.persistSeal')(function* persistSeal(
  seal: Omit<CoverageSealRow, 'legalEntityId' | 'tenantId' | 'sealedAt'>,
  kind: CoverageBuildRow['buildKind'],
) {
  const repo = yield* GuestCoverageRepository;
  const row = (yield* repo.insertSeal(seal)) ?? (yield* repo.seal(seal.buildId));
  if (
    row === undefined ||
    row.buildId !== seal.buildId ||
    (kind === 'PATCH' && row.digest !== seal.digest) ||
    !sameBasis(row, seal) ||
    row.memberCount !== seal.memberCount ||
    row.pageCount !== seal.pageCount
  ) {
    return yield* reject(BUILD_INCONSISTENT);
  }
  return row;
});

export const sealGuestCoverage = Effect.fn('GuestCoverageStage.seal')(function* sealGuestCoverage(
  request: Request<'SEAL'>,
  basis: GuestCoverageBuildBasis,
) {
  const repo = yield* GuestCoverageRepository;
  const build = yield* repo.build(request.buildId);
  if (build?.buildKind !== 'COVER') {
    return yield* reject(BUILD_UNKNOWN);
  }
  if (build.catalogBasis !== request.catalogBasis || !ownerMatches(repo.scope, basis, build)) {
    return yield* reject(BASIS_CHANGED);
  }
  const terminal = yield* repo.latestPage(request.buildId);
  if (
    terminal?.terminal !== true ||
    terminal.pageOrdinal + 1 !== request.pageCount ||
    terminal.throughProductId !== (request.throughProductId ?? null)
  ) {
    return yield* reject(COVER_INCOMPLETE);
  }
  if (!sameBasis(terminal, basis)) {
    return yield* reject(BASIS_CHANGED);
  }
  const existing = yield* repo.seal(request.buildId);
  if (existing !== undefined) {
    return existing;
  }
  const [receipts, rows, setId] = yield* Effect.all(
    [repo.pages(request.buildId), repo.members(request.buildId), setIdentity()],
    { concurrency: 1 },
  );
  const [members, pageReceipts] = yield* Effect.all(
    [Effect.forEach(rows, fromMember, { concurrency: 1 }), Effect.forEach(receipts, fromReceipt, { concurrency: 1 })],
    { concurrency: 1 },
  );
  const set = yield* sealGuestCoverageSet({
    basis,
    expected: request,
    members,
    receipts: pageReceipts,
    setId,
  });
  return yield* persistSeal(
    {
      ...coverFields(set),
      ...storeTimes(set),
      buildId: set.buildId,
      digest: set.digest,
      memberCount: rows.length,
      pageCount: receipts.length,
      setId,
    },
    build.buildKind,
  );
});

const bucketMembers = (members: readonly GuestCoverageMember[], pages: Map<number, GuestCoverageMember[]>) => {
  for (const member of members) {
    const page = pages.get(member.pageOrdinal);
    if (page === undefined) {
      pages.set(member.pageOrdinal, [member]);
    } else {
      page.push(member);
    }
  }
};

/** The build's owner-proven complete change cover must describe the prior and new Catalog bases. */
export interface GuestCoveragePatchCover {
  readonly catalogBasis: string;
  readonly previousCatalogBasis: string;
  readonly productRefs: Products;
}

const patchBasisMatches = (
  request: Request<'PATCH'>,
  basis: GuestCoverageBuildBasis,
  current: ProofBasis,
  previous: { readonly build: CoverageBuildRow; readonly seal: CoverageSealRow },
  cover: GuestCoveragePatchCover,
) =>
  !(
    basis.buildId !== request.patchId ||
    cover.previousCatalogBasis !== previous.seal.catalogBasis ||
    cover.catalogBasis !== request.catalogBasis ||
    !sameBasis(current, basis) ||
    previous.seal.sliceBasisKey !== basis.sliceBasisKey ||
    previous.seal.policyEpoch !== basis.policyEpoch ||
    previous.seal.classificationBasis !== basis.classificationBasis ||
    request.buildVersion <= previous.build.buildVersion
  );

export const patchGuestCoverage = Effect.fn('GuestCoverageStage.patch')(function* patchGuestCoverage(
  request: Request<'PATCH'>,
  evaluation: EvaluatedPage,
  cover: GuestCoveragePatchCover,
  current: ProofBasis,
) {
  const { basis } = evaluation;
  const repo = yield* GuestCoverageRepository;
  const [previous] = yield* repo.read(request.previous, []);
  if (previous === undefined || !sameSlice(previous.build, coverageSliceColumns(request.slice))) {
    return yield* reject(BUILD_UNKNOWN);
  }
  const storefrontApplicationId = basis.applicability.storefrontRef.resourceId;
  if (
    previous.build.storefrontApplicationId !== storefrontApplicationId ||
    !patchBasisMatches(request, basis, current, previous, cover)
  ) {
    return yield* reject(BASIS_CHANGED);
  }
  const expected = new Set(cover.productRefs.map(({ resourceId }) => resourceId));
  if (
    expected.size !== cover.productRefs.length ||
    !cover.productRefs.every(({ tenantId }) => tenantId === repo.scope.tenantId) ||
    !request.productRefs.every(({ resourceId }) => expected.has(resourceId))
  ) {
    return yield* reject(BUILD_INCONSISTENT);
  }
  const buildInput: PersistedBuildInput = {
    ...coverageSliceColumns(request.slice),
    buildId: request.patchId,
    buildKind: 'PATCH',
    buildVersion: request.buildVersion,
    catalogBasis: request.catalogBasis,
    previousDigest: request.previous.digest,
    previousSetId: request.previous.setId,
    sliceBasisKey: basis.sliceBasisKey,
    storefrontApplicationId,
  };
  if (!ownerMatches(repo.scope, basis, buildInput)) {
    return yield* reject(BASIS_CHANGED);
  }
  const build = yield* start(buildInput);
  const { included, patch } = yield* stage({
    build,
    changed: request.productRefs.map(({ resourceId }) => resourceId),
    evaluation,
    expectedChanges: expected,
    interval: { afterProductId: null, terminal: request.terminal, throughProductId: null },
    ordinal: request.partOrdinal,
    products: request.productRefs,
    requestDigest: digest([
      request.step,
      request.catalogBasis,
      String(request.terminal),
      ...productKeys(request.productRefs),
    ]),
  });
  if (!request.terminal) {
    return { included, seal: null };
  }
  if (Option.isNone(patch)) {
    return yield* reject(BUILD_INCONSISTENT);
  }
  const { changedSet, receipts } = patch.value;
  const existing = yield* repo.seal(request.patchId);
  if (existing !== undefined) {
    return { included, seal: existing };
  }
  const staged = yield* Effect.flatMap(repo.members(request.patchId), (rows) =>
    Effect.forEach(rows, fromMember, { concurrency: 1 }),
  );
  const pages = new Map<number, GuestCoverageMember[]>();
  bucketMembers(staged, pages);
  if (
    !receipts.every(({ changedProductIds, pageOrdinal, positivesDigest }) => {
      const positives = pages.get(pageOrdinal) ?? [];
      const ids = new Set(changedProductIds);
      return (
        positives.every(({ productRef }) => ids.has(productRef.resourceId)) &&
        positivesDigest === guestCoveragePagePositivesDigest({ buildId: basis.buildId, pageOrdinal, positives })
      );
    })
  ) {
    return yield* reject(BUILD_INCONSISTENT);
  }
  const priorRows = yield* repo.members(previous.seal.buildId);
  if (priorRows.length !== previous.seal.memberCount) {
    return yield* reject(BUILD_INCONSISTENT);
  }
  const carried = yield* Effect.forEach(
    priorRows.filter(({ productRef }) => !changedSet.has(productRef)),
    (row) =>
      fromMember({
        ...row,
        buildId: basis.buildId,
        coverageRef: guestCoverageProofId(basis.buildId, row.productRef),
        pageOrdinal: request.partOrdinal,
      }),
    { concurrency: 1 },
  );
  const members = [...staged, ...carried];
  const interval = intersectCoverageIntervals([basis, times(previous.seal), ...receipts.map(times), ...members]);
  if (Option.isNone(interval)) {
    return yield* reject(NO_COMMON_INTERVAL);
  }
  const seal = yield* persistSeal(
    {
      ...coverFields(basis),
      ...storeTimes(interval.value),
      buildId: basis.buildId,
      digest: guestCoverageSetDigest({ basis: { ...basis, ...interval.value }, members }),
      memberCount: members.length,
      pageCount: receipts.length,
      setId: yield* setIdentity(),
    },
    build.buildKind,
  );
  yield* repo.insertMembers(carried.map(toMember));
  return { included, seal };
});
