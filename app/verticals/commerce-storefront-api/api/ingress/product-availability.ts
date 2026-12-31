import { CurrentAvailabilityRequestSchema } from '@app/availability-contracts/current-availability';
import { executeCurrentAvailabilityWithAuthorization } from '@app/availability-contracts/current-availability/client';
import { availabilityMaterialOwners } from '@app/availability-contracts/current-availability-values';
import type { AvailabilityConsumerResponse } from '@app/availability-contracts/current-availability-values';
import type { StorefrontPurchasingContextView } from '@app/commerce-customer-context-contracts/purchasing-context';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { StorefrontGuestSessionRefSchema } from '@app/commerce-storefront-api-contracts/request-headers';
import { Clock, DateTime, Duration, Effect, Option, Redacted, Schema } from 'effect';

import { channelOutboundTransport } from './channel-gateway.ts';
import { OwnerClock } from './owner-clock.ts';
import type { ProductAvailabilityQuestion } from './product-projection.ts';

const catalogRef = (resourceType: string, resourceId: string, tenantId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});

const sameSelection = Schema.toEquivalence(CurrentAvailabilityRequestSchema.fields.selection);
const sameQuantity = Schema.toEquivalence(CurrentAvailabilityRequestSchema.fields.quantity);
type VisibleQuestion = ProductAvailabilityQuestion & { readonly marketId: string };
type Decision = AvailabilityConsumerResponse['currentDecision'];
type IssuedView = Extract<StorefrontPurchasingContextView, { outcome: 'ISSUED' }>;

export const millis = (instant: string) => {
  const parsed = DateTime.make(instant);
  return Option.isSome(parsed) && DateTime.formatIso(parsed.value) === instant
    ? DateTime.toEpochMillis(parsed.value)
    : Number.NaN;
};

const currentMaterials = (
  { evaluatedAt, materialEvidence: entries, purchasingContext }: Decision,
  view: IssuedView,
  evaluated: number,
  /** The latest the owners' clock can stand at the receipt. */
  received: number,
) =>
  entries.length === availabilityMaterialOwners.length &&
  availabilityMaterialOwners.every((owner) => entries.some((entry) => entry.owner === owner)) &&
  entries.every(
    ({ businessAt, evidenceRef, observedAt, owner, sourceRevisionRefs, validFrom, validUntil }) =>
      // Inventory can observe stock after CCC sets the evaluation time, but never after receipt.
      millis(observedAt) <= received &&
      millis(businessAt) <= received &&
      (owner !== 'COMMERCE_PURCHASING_CONTEXT' ||
        (evidenceRef === purchasingContext.verificationRef &&
          sourceRevisionRefs.length === 2 &&
          sourceRevisionRefs[0] === purchasingContext.contextRevision &&
          businessAt === evaluatedAt &&
          validFrom === view.operationTime &&
          validUntil === view.validUntil &&
          evaluated <= millis(observedAt))) &&
      millis(validFrom) <= evaluated &&
      (validUntil === undefined || received < millis(validUntil)),
  );

const isGuestSession = Schema.is(StorefrontGuestSessionRefSchema);

export const sameGuest = (
  channel: StorefrontChannelRequestContext,
  { accessDecision, actor, subject }: NonNullable<IssuedView['purchasingContext']>,
) =>
  actor.kind === 'GUEST' &&
  subject.kind === 'GUEST' &&
  actor.guestSessionRef === subject.guestSessionRef &&
  actor.guestEvidenceRef === subject.guestEvidenceRef &&
  (channel.guestSessionRef === undefined
    ? actor.guestSessionRef === `ccc:display-only:no-guest-session:${accessDecision.decisionRevision}` &&
      actor.guestEvidenceRef === `ccc:display-only:no-owner-evidence:${accessDecision.decisionRevision}`
    : channel.guestSessionRef === actor.guestSessionRef &&
      isGuestSession(actor.guestSessionRef) &&
      actor.guestEvidenceRef === actor.guestSessionRef.replace('ccc:guest-session:', 'ccc:guest-evidence:'));

export const sameContext = (
  channel: StorefrontChannelRequestContext,
  view: IssuedView,
  { contextRef, contextRevision, dimensions, scope }: Decision['purchasingContext'],
) =>
  contextRef === view.marketContextRef &&
  contextRevision === view.purchasingContext?.contextRevision &&
  scope.tenantId === channel.tenantId &&
  scope.channelId === view.channelId &&
  scope.legalEntityId === view.sellingLegalEntityId &&
  scope.marketId === view.marketId &&
  dimensions !== undefined &&
  dimensions.ownerRef === contextRef &&
  dimensions.ownerRevisionRef === contextRevision &&
  dimensions.cartRef === undefined &&
  dimensions.choicesEvidenceRef === undefined &&
  dimensions.locale === undefined &&
  dimensions.storefrontRef === channel.storefrontAppId;

/** Bind the decoded answer to the complete owner question, including optional Catalog selection dimensions. */
const askAvailability = Effect.fn('ProductsIngress.availability')(function* askAvailability(
  channel: StorefrontChannelRequestContext,
  view: IssuedView,
  { marketId, packageOption, productId, quantity, unitId, variantId }: VisibleQuestion,
  started: number,
  finishBy: number,
) {
  const { purchasingContext: issued } = view;
  const ready = yield* Clock.currentTimeMillis;
  const operationTime = millis(view.operationTime);
  const owners = new OwnerClock();
  const dated = owners.observes(operationTime, channel.startedAtMillis, ready);
  const until = Math.min(finishBy, owners.localEnd(millis(view.validUntil)));
  if (
    issued === undefined ||
    view.marketId !== marketId ||
    issued.contextRef !== view.marketContextRef ||
    view.channelId !== channel.channel ||
    view.channelId !== 'B2C' ||
    view.sellingLegalEntityId !== channel.sellingLegalEntityId ||
    issued.currencyResolution.currencyCode !== view.currencyCode ||
    !sameGuest(channel, issued) ||
    !(dated && started <= ready && ready < until)
  ) {
    return Option.none();
  }
  const { tenantId } = channel;
  const loose = {
    productRef: catalogRef('commerce.catalog.product', productId, tenantId),
    variantRef: catalogRef('commerce.catalog.variant', variantId, tenantId),
  };
  // Availability asks the Catalog about a pack by the id the Catalog itself gives that content revision.
  const packOf = ({ packageDefinitionId, revision, revisionId }: NonNullable<typeof packageOption>) => {
    const optionRef = catalogRef('commerce.catalog.package-definition', packageDefinitionId, tenantId);
    return { contentRevision: { resourceRef: optionRef, revision, revisionId }, optionRef };
  };
  const payload = yield* Schema.decodeUnknownEffect(CurrentAvailabilityRequestSchema)({
    // Availability resolves the reference with Customer Context; it states no context fact of its own.
    contextResolutionRef: issued.contextRef,
    quantity: { amount: quantity, unitRef: catalogRef('commerce.catalog.product-unit', unitId, tenantId) },
    representedInBundle: false,
    requestedUse: 'INFORMATIONAL',
    selection: packageOption === undefined ? loose : { ...loose, packageOption: packOf(packageOption) },
  });
  const delegation = yield* channel.delegate('availability');
  const sent = yield* Clock.currentTimeMillis;
  if (!(ready <= sent && sent < until)) {
    return Option.none();
  }
  const answer = yield* executeCurrentAvailabilityWithAuthorization(
    payload,
    Redacted.value(delegation.authorization),
    channel.correlationId,
    { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
  ).pipe(Effect.provideContext(channelOutboundTransport), Effect.timeout(Duration.millis(until - sent)));
  const received = yield* Clock.currentTimeMillis;
  const decision = answer.currentDecision;
  const evaluated = millis(decision.evaluatedAt);
  // CCC resolves the issued reference again for Availability. That resolution, not issuance, dates the use.
  return Option.some(answer).pipe(
    Option.filter(
      () =>
        operationTime <= evaluated &&
        owners.observes(evaluated, sent, received) &&
        received < until &&
        decision.useBoundary.requiredAt === decision.evaluatedAt &&
        decision.useBoundary.kind === payload.requestedUse &&
        decision.authority === 'INFORMATIONAL_ONLY' &&
        decision.currentness === 'OWNER_VERIFIED_CURRENT' &&
        answer.bundleDisposition === 'NOT_REPRESENTED' &&
        answer.originalDecision === undefined &&
        decision.purchasingContext.verificationRef ===
          `ccc:display-only:verification:${issued.accessDecision.decisionRevision}` &&
        sameContext(channel, view, decision.purchasingContext) &&
        sameSelection(payload.selection, decision.selection) &&
        sameQuantity(payload.quantity, decision.quantity) &&
        currentMaterials(decision, view, evaluated, owners.latestAt(received)),
    ),
  );
});

/**
 * Availability is optional beside a visible Product: a failure, a refusal, no issued context or an answer later than
 * `finishBy` leaves no answer, and the Product is still served.
 */
export const readProductAvailability = Effect.fn('ProductsIngress.optionalAvailability')(function* readAvailability<
  ContextError extends { readonly _tag: string },
  ContextRequirements,
>(
  channel: StorefrontChannelRequestContext,
  purchasingContext: Effect.Effect<StorefrontPurchasingContextView, ContextError, ContextRequirements>,
  question: VisibleQuestion,
  finishBy: number,
) {
  const started = yield* Clock.currentTimeMillis;
  if (!(channel.startedAtMillis <= started && started < finishBy)) {
    return Option.none();
  }
  const remaining = finishBy - started;
  return yield* purchasingContext.pipe(
    Effect.flatMap((view) =>
      view.outcome === 'ISSUED'
        ? askAvailability(channel, view, question, started, finishBy)
        : Effect.logWarning('No purchasing context was issued for the optional availability', {
            outcome: view.outcome,
          }).pipe(Effect.as(Option.none())),
    ),
    Effect.timeout(Duration.millis(remaining)),
    Effect.tapError(({ _tag }) => Effect.logWarning('The optional availability was not answered', { failure: _tag })),
    Effect.orElseSucceed(() => Option.none()),
  );
});
