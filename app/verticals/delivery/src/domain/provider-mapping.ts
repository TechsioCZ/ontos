import { optionalField } from './delivery-evidence.ts';
import { CarrierVariantSchema } from '../../shared/domain/collection.ts';
import { BigDecimal, Option, Schema } from 'effect';
import { ProviderRouteSchema } from '../../shared/domain/provider.ts';
import type { ProviderHealthObservation, ProviderRoute } from '../../shared/domain/provider.ts';
import {
  ProviderBoundary,
  ProviderWeight,
  currentProviderRoute,
  sameProviderRoute,
  supportsOperation,
} from './provider.ts';
import type { ProviderOperation } from './provider.ts';

const ref = Schema.NonEmptyString.check(Schema.isTrimmed());
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const amount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const parcel = Schema.Struct({ grams: ProviderWeight, heightMm: positive, lengthMm: positive, widthMm: positive });
const weight = Schema.Struct({ unit: Schema.Literals(['G', 'KG']), value: ProviderWeight });
const point = Schema.Struct({
  address: ref,
  id: ref,
  revision: ref,
  status: Schema.Literals(['ACTIVE', 'CLOSED', 'REMOVED']),
  validUntil: positive,
});
const collection = Schema.Struct({
  currency: ref,
  limitMinor: amount,
  method: CarrierVariantSchema,
  restrictions: Schema.Array(ref),
});
export const ProviderEvidenceSchema = Schema.Struct({
  band: Schema.optionalKey(
    Schema.Struct({
      aboveExclusive: Schema.optionalKey(ProviderBoundary),
      aboveInclusive: Schema.optionalKey(ProviderBoundary),
      id: ref,
      serviceAllowed: Schema.Boolean,
      termsRef: ref,
      throughExclusive: Schema.optionalKey(ProviderWeight),
      throughInclusive: Schema.optionalKey(ProviderWeight),
      weight,
    }),
  ),
  collection: collection.pipe(Schema.Array, Schema.optionalKey),
  directory: Schema.optionalKey(
    Schema.Struct({
      count: amount,
      coverage: Schema.Literals(['FULL', 'PARTIAL']),
      limit: positive,
      offset: amount,
      pickupDestinations: Schema.Array(point),
      reason: Schema.optionalKey(Schema.Literals(['REGION', 'TEMPORARY', 'UNSUPPORTED'])),
    }),
  ),
  limits: Schema.optionalKey(
    Schema.Struct({
      documentRef: ref,
      maximum: parcel,
      revision: ref,
      source: Schema.Literals(['PROVIDER', 'OFFICIAL_TERMS']),
      validUntil: positive,
    }),
  ),
  observedAt: amount,
  operation: Schema.Literals(['SERVICE', 'BAND', 'DIRECTORY', 'POINT', 'COLLECTION']),
  packedLimitsRequired: Schema.optionalKey(Schema.Boolean),
  point: Schema.optionalKey(point),
  revision: ref,
  route: ProviderRouteSchema,
  status: Schema.Literals([
    'SUPPORTED',
    'REJECTED',
    'UNSUPPORTED',
    'MISSING_INPUT',
    'OUTAGE',
    'INCOMPLETE',
    'CONFIGURATION',
  ]),
  targetRef: ref,
  validUntil: positive,
});

export interface ProviderCheck {
  readonly candidate?: { readonly address: string; readonly id: string; readonly revision: string };
  readonly now: number;
  readonly operation: ProviderOperation;
  readonly packed?: typeof parcel.Type;
  readonly payment?: {
    readonly amountMinor: number;
    readonly currency: string;
    readonly method: typeof CarrierVariantSchema.Type;
    readonly satisfiedRestrictions?: readonly string[];
  };
  readonly revision?: string;
  readonly route: ProviderRoute;
  // Owner-qualified destination and purchase revision, or the public directory area.
  readonly targetRef: string;
  readonly weight?: typeof weight.Type;
}

type Evidence = typeof ProviderEvidenceSchema.Type;
const compare = (a: string | number, b: string | number) =>
  BigDecimal.Order(BigDecimal.fromStringUnsafe(String(a)), BigDecimal.fromStringUnsafe(String(b)));
const service = (check: ProviderCheck, data: Evidence) => {
  if (data.packedLimitsRequired === false) {
    return data.limits === undefined ? ({ status: 'SUPPORTED' } as const) : ({ status: 'INCOMPLETE' } as const);
  }
  const { packed } = check;
  if (!Schema.is(parcel)(packed)) {
    return { status: 'MISSING_INPUT' } as const;
  }
  if (data.limits === undefined) {
    return { status: 'INCOMPLETE' } as const;
  }
  const { maximum, validUntil } = data.limits;
  if (validUntil <= check.now) {
    return { status: 'STALE' } as const;
  }
  if (
    compare(packed.grams, maximum.grams) > 0 ||
    packed.lengthMm > maximum.lengthMm ||
    packed.widthMm > maximum.widthMm ||
    packed.heightMm > maximum.heightMm
  ) {
    return { status: 'REJECTED' } as const;
  }
  return { limits: data.limits, status: 'SUPPORTED', validUntil: Math.min(data.validUntil, validUntil) } as const;
};

const withinBand = (value: string | number, band: NonNullable<Evidence['band']>) => {
  const { aboveExclusive, aboveInclusive, throughExclusive, throughInclusive } = band;
  const lower = aboveExclusive ?? aboveInclusive;
  const upper = throughExclusive ?? throughInclusive;
  if (
    lower === undefined ||
    upper === undefined ||
    (aboveExclusive !== undefined && aboveInclusive !== undefined) ||
    (throughExclusive !== undefined && throughInclusive !== undefined)
  ) {
    return false;
  }
  return (
    compare(value, lower) >= (aboveExclusive === undefined ? 0 : 1) &&
    compare(value, upper) <= (throughExclusive === undefined ? 0 : -1)
  );
};

const tariff = (check: ProviderCheck, { band }: Evidence) => {
  if (!Schema.is(weight)(check.weight)) {
    return { status: 'MISSING_INPUT' } as const;
  }
  if (
    band === undefined ||
    compare(band.weight.value, check.weight.value) !== 0 ||
    band.weight.unit !== check.weight.unit ||
    !withinBand(check.weight.value, band)
  ) {
    return { status: 'UNVERIFIABLE' } as const;
  }
  return { band, status: band.serviceAllowed ? 'SUPPORTED' : 'REJECTED' } as const;
};

const pickup = (check: ProviderCheck, data: Evidence) => {
  const { candidate } = check;
  if (candidate === undefined) {
    return { status: 'MISSING_INPUT' } as const;
  }
  const place = data.point;
  if (place === undefined || place.id !== candidate.id) {
    return { status: 'UNVERIFIED' } as const;
  }
  if (place.status !== 'ACTIVE') {
    return { status: 'REJECTED' } as const;
  }
  if (place.validUntil <= check.now || place.address !== candidate.address || place.revision !== candidate.revision) {
    return { status: 'STALE' } as const;
  }
  return { point: place, status: 'SUPPORTED', validUntil: Math.min(place.validUntil, data.validUntil) } as const;
};

const directory = ({ directory: page }: Evidence) => {
  if (
    page === undefined ||
    page.offset > page.count ||
    (page.coverage === 'FULL' &&
      (page.reason !== undefined ||
        page.pickupDestinations.length !== Math.min(page.limit, page.count - page.offset))) ||
    new Set(page.pickupDestinations.map((item) => item.id)).size !== page.pickupDestinations.length ||
    page.pickupDestinations.length > page.limit ||
    page.pickupDestinations.length > Math.max(0, page.count - page.offset) ||
    (page.coverage === 'PARTIAL' && page.reason === undefined)
  ) {
    return { status: 'INCOMPLETE' } as const;
  }
  return { directory: page, status: page.coverage === 'FULL' ? 'SUPPORTED' : 'PARTIAL' } as const;
};

const collect = ({ payment }: ProviderCheck, data: Evidence) => {
  if (payment === undefined || !Schema.is(amount)(payment.amountMinor) || !Schema.is(ref)(payment.currency)) {
    return { status: 'MISSING_INPUT' } as const;
  }
  if (data.collection === undefined) {
    return { status: 'INCOMPLETE' } as const;
  }
  const matches = data.collection.filter(
    (item) => item.method === payment.method && item.currency === payment.currency,
  );
  if (matches.length > 1) {
    return { status: 'INCOMPLETE' } as const;
  }
  const [terms] = matches;
  const satisfied = new Set(payment.satisfiedRestrictions);
  if (terms !== undefined && terms.restrictions.some((restriction) => !satisfied.has(restriction))) {
    return { status: 'UNVERIFIABLE' } as const;
  }
  return {
    collection: data.collection,
    status: terms !== undefined && payment.amountMinor <= terms.limitMinor ? 'SUPPORTED' : 'REJECTED',
  } as const;
};

const evaluate = (check: ProviderCheck, data: Evidence) =>
  ({
    BAND: tariff,
    COLLECTION: collect,
    DIRECTORY: (_check: ProviderCheck, page: Evidence) => directory(page),
    POINT: pickup,
    SERVICE: service,
  })[check.operation](check, data);
// Decode only evidence obtained by the owner adapter, never a customer's widget response.
export const mapProviderEvidence = (check: ProviderCheck, input: Evidence) => {
  const { now, operation, route, targetRef } = check;
  if (!supportsOperation(route, operation)) {
    return { status: 'UNSUPPORTED' } as const;
  }
  if (!currentProviderRoute(route, operation, now)) {
    return { status: 'CONFIGURATION' } as const;
  }
  if (!Schema.is(ref)(targetRef)) {
    return { status: 'MISSING_INPUT' } as const;
  }
  const decoded = Schema.decodeUnknownOption(ProviderEvidenceSchema)(input);
  if (Option.isNone(decoded)) {
    return { status: 'INCOMPLETE' } as const;
  }
  const data = decoded.value;
  if (
    !sameProviderRoute(route, data.route) ||
    !data.route.enabled ||
    data.operation !== operation ||
    data.targetRef !== targetRef
  ) {
    return { status: 'UNVERIFIED' } as const;
  }
  const validUntil = Math.min(route.validUntil, data.route.validUntil, data.validUntil);
  if (
    data.observedAt > now ||
    validUntil <= now ||
    (check.revision !== undefined && check.revision !== data.revision)
  ) {
    return { status: 'STALE' } as const;
  }
  if (data.status !== 'SUPPORTED') {
    return { status: data.status } as const;
  }
  return {
    observedAt: data.observedAt,
    operation,
    revision: data.revision,
    route: data.route,
    targetRef,
    validUntil,
    ...evaluate(check, { ...data, validUntil }),
  };
};

export const providerHealthResult = (
  check: ProviderCheck,
  evidence: Evidence,
  correlationRef: string,
  origin: ProviderHealthObservation['origin'] = 'UNKNOWN',
) => {
  const result = mapProviderEvidence(check, evidence);
  const { status } = result;
  if (status === 'OUTAGE' || status === 'PARTIAL' || status === 'SUPPORTED') {
    const recovered = status === 'SUPPORTED';
    const directoryReason = status === 'PARTIAL' ? evidence.directory?.reason : undefined;
    const observation: ProviderHealthObservation = {
      correlationRef,
      ...optionalField('directoryReason', directoryReason),
      coverage: ({ OUTAGE: 'NONE', PARTIAL: 'PARTIAL', SUPPORTED: 'FULL' } as const)[status],
      observedAt: evidence.observedAt,
      operation: check.operation,
      origin,
      outcome: recovered ? 'RECOVERED' : status,
      retryable: status === 'OUTAGE' || directoryReason === 'TEMPORARY',
      route: check.route,
      validUntil:
        'validUntil' in result
          ? result.validUntil
          : Math.min(evidence.validUntil, check.route.validUntil, evidence.route.validUntil),
    };
    return { observation, result };
  }
  return { result };
};
