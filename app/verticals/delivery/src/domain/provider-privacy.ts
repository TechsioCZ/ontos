import { CarrierVariantSchema } from '../../shared/domain/collection.ts';
import { Clock, Data, Effect, Equal, Option, Schema } from 'effect';
import type { ProviderRoute } from '../../shared/domain/provider.ts';
import { ProviderWeight, currentProviderRoute, sameProviderRoute } from './provider.ts';
import type { ProviderOperation } from './provider.ts';

const ref = Schema.NonEmptyString.check(Schema.isTrimmed());
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const area = { area: ref };
const payloads = {
  BAND: Schema.Struct({ ...area, unit: Schema.Literals(['G', 'KG']), value: ProviderWeight }),
  COLLECTION: Schema.Struct({
    amountMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    currency: ref,
    destinationRef: ref,
    method: CarrierVariantSchema,
  }),
  DIRECTORY: Schema.Struct(area),
  POINT: Schema.Struct({ pointRef: ref }),
  SERVICE: Schema.Struct({ ...area, grams: ProviderWeight, heightMm: positive, lengthMm: positive, widthMm: positive }),
  WIDGET: Schema.Struct(area),
};
type Purpose = ProviderOperation | 'WIDGET';
export type ProviderPayload = (typeof payloads)[Purpose]['Type'];
export interface ProviderDisclosure {
  readonly purpose: Purpose;
  readonly recipientRef: string;
  readonly route: ProviderRoute;
  readonly targetRef: string;
}

// Supplied by the owner from verified context, never decoded from consumer input.
export type ProviderAuthority = ProviderDisclosure & {
  readonly actor:
    | { readonly kind: 'PUBLIC' }
    | { readonly kind: 'SUBJECT'; readonly principalRef: string; readonly subjectRef: string }
    | { readonly contextRef: string; readonly continuity: boolean; readonly guestRef: string; readonly kind: 'GUEST' };
  readonly payload: ProviderPayload;
  readonly processing: 'REQUIRED' | 'NOT_APPLICABLE';
  readonly validUntil: number;
};

export class ProviderDisclosureDenied extends Data.TaggedError('ProviderDisclosureDenied')<{
  readonly reason: 'DENIED' | 'NOT_ALLOWED' | 'INDETERMINATE' | 'UNAVAILABLE' | 'STALE' | 'MISSING_INPUT';
}> {}

const authorized = (grant: ProviderAuthority, request: ProviderDisclosure) => {
  const { actor, purpose } = grant;
  if (
    !sameProviderRoute(grant.route, request.route) ||
    grant.purpose !== request.purpose ||
    grant.targetRef !== request.targetRef ||
    grant.recipientRef !== request.recipientRef ||
    !Schema.is(ref)(grant.recipientRef) ||
    !Schema.is(ref)(grant.targetRef)
  ) {
    return false;
  }

  if (actor.kind === 'PUBLIC') {
    return purpose === 'DIRECTORY' || purpose === 'WIDGET';
  }
  if (actor.kind === 'GUEST') {
    return actor.continuity && Schema.is(ref)(actor.contextRef) && Schema.is(ref)(actor.guestRef);
  }

  return actor.kind === 'SUBJECT' && Schema.is(ref)(actor.subjectRef) && Schema.is(ref)(actor.principalRef);
};

interface Decision {
  readonly outcome: 'ALLOWED' | 'NOT_ALLOWED' | 'INDETERMINATE';
  readonly validUntil: number;
}
export const transmitProviderData = Effect.fn('ProviderPrivacy.transmitProviderData')(function* transmitProviderData<
  A,
  E,
  R,
>(
  grant: ProviderAuthority,
  request: ProviderDisclosure,
  input: ProviderPayload,
  eligibility: (scope: ProviderAuthority) => Effect.Effect<Decision, ProviderDisclosureDenied, R>,
  send: (payload: ProviderPayload) => Effect.Effect<A, E, R>,
) {
  const operation = request.purpose === 'WIDGET' ? 'DIRECTORY' : request.purpose;
  const current = (now: number) =>
    currentProviderRoute(request.route, operation, now) &&
    currentProviderRoute(grant.route, operation, now) &&
    grant.validUntil > now;
  if (!authorized(grant, request) || !current(yield* Clock.currentTimeMillis)) {
    return yield* new ProviderDisclosureDenied({ reason: 'DENIED' });
  }
  const payload = Schema.decodeUnknownOption(payloads[request.purpose])(input);
  if (Option.isNone(payload)) {
    return yield* new ProviderDisclosureDenied({ reason: 'MISSING_INPUT' });
  }
  if (!Equal.equals(payload.value, grant.payload)) {
    return yield* new ProviderDisclosureDenied({ reason: 'DENIED' });
  }
  if (grant.processing !== 'NOT_APPLICABLE') {
    const decision = yield* eligibility(grant);
    if (decision.outcome !== 'ALLOWED') {
      return yield* new ProviderDisclosureDenied({
        reason: decision.outcome === 'NOT_ALLOWED' ? 'NOT_ALLOWED' : 'INDETERMINATE',
      });
    }
    const now = yield* Clock.currentTimeMillis;
    if (!Number.isSafeInteger(decision.validUntil) || decision.validUntil <= now || !current(now)) {
      return yield* new ProviderDisclosureDenied({ reason: 'STALE' });
    }
  }
  return yield* send(payload.value);
});
