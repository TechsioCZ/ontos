/**
 * The purchase-purpose Commerce Purchasing Context of E29 (#1930): issued and verified by this owner for one purpose,
 * one operation and one exact purchase candidate, before a Cart exists. See
 * `@app/commerce-customer-context-contracts/domain/purchase-purpose-context`.
 *
 * The sealed reference states only what was verified when it was issued, and only for the Tenant, selling Legal Entity
 * and Storefront it was issued for. Every verification opens it and then reads the owner facts again: the Guest
 * session, the Binding and the Cart permission of the Principal, the Market. Nothing a caller states is taken as a
 * fact; a display reference of ADR-0036 never opens here, and a reference of this kind never opens as a display one,
 * because the two authenticate under different domain labels.
 */
import { trustedNow } from '@app/core-runtime';
import {
  CHECKOUT_SUBMIT_PERMISSIONS,
  decideCheckoutAuthority,
  requiredCartPermission,
} from '@app/commerce-customer-context-contracts/domain/cart-authority';
import type { CartAuthorityAudience } from '@app/commerce-customer-context-contracts/domain/cart-authority';
import {
  PURCHASE_PURPOSE_CONTEXT_REFERENCE_PREFIX,
  PurchaseGuestEvidenceRefSchema,
  PurchaseGuestSessionRefSchema,
  PurchaseCounterpartyResourceIdSchema,
  PurchaseMarketIdSchema,
  PurchasePrincipalIdSchema,
  PurchaseProfileResourceIdSchema,
  PURCHASE_PURPOSE_CONTEXT_REVISION,
  PurchasePurposeContextRefSchema,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type {
  PurchaseCheckoutAuthority,
  PurchasePurposeContextEvidence,
  PurchasePurposeContextIssued,
  PurchasePurposeContextOutcome,
  PurchasePurposeContextRequest,
  PurchasePurposeHolder,
  PurchasePurposeOperation,
  PurchasePurposeScope,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { DateTime, Duration, Effect, Match, Option, Predicate, Redacted, Result, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import { Base64Url, Hex } from 'effect/encoding';

import { guestEvidenceRefOf, guestSessionIdOf, guestSessionRefOf } from '../../shared/domain/guest-session.ts';
import { RetailPortalPermissionCodeSchema } from '../../shared/domain/profile-contracts.ts';
import type { RetailAccessDecisionServices } from '../api/retail-access-decision.read.ts';
import type { RetailPortalAccessDecision } from '../../shared/domain/profile-decisions.ts';
import type { CounterpartyCartAuthorityServices } from '../persistence/counterparty-subject-persistence.ts';
import type { GuestSessionRecord } from '../persistence/guest-session-persistence.ts';
import { isCurrentGuestSession } from './guest-session.service.ts';
import { purchasingContextKey } from './purchasing-context-reference.service.ts';
import type { PurchasingContextRightsServices } from './storefront-purchasing-context.service.ts';
import type { PurchasingContextKey } from './purchasing-context-reference.service.ts';

/** One Cart operation uses a context at once: five minutes, as the display context and the Storefront token. */
export const PURCHASE_PURPOSE_CONTEXT_LIFETIME = Duration.minutes(5);

/**
 * A context is issued at the start of the window its clock falls in, never at the instant of the request, and its nonce is
 * derived from what it states: the same holder asking for the same candidate in the same window is given the very same
 * reference, byte for byte. A repeated change (an honest retry with its Idempotency-Key) then states the same content to
 * the owner Action as the first send, which Core compares exactly; a random nonce and the instant of issue would make
 * every repeat another request. The window is short against the lifetime, so a context always has most of it left.
 */
export const PURCHASE_PURPOSE_CONTEXT_WINDOW = Duration.minutes(1);

const DOMAIN_LABEL = 'ontos.commerce.purchase-purpose-context.v1';
const NONCE_BYTES = 16;
const NONCE_DOMAIN = `${DOMAIN_LABEL}.nonce`;
const NONCE_PLACEHOLDER = 'A'.repeat(22);

export class PurchasePurposeOwnerUnavailable extends Schema.TaggedError<PurchasePurposeOwnerUnavailable>()(
  'PurchasePurposeOwnerUnavailable',
  { reason: Schema.Literals(['OWNER_UNAVAILABLE', 'MARKET_UNVERIFIABLE']) },
) {}

export const PurchasePurposeRightsAnswerSchema = Schema.Literals([
  'ALLOWED',
  'PERMISSION_NOT_HELD',
  'PROFILE_NOT_CURRENT',
]);
export type PurchasePurposeRightsAnswer = typeof PurchasePurposeRightsAnswerSchema.Type;

/** The owner facts of Customer Context. `OWNER_UNAVAILABLE` is never an answer of "not held". */
export interface PurchasePurposeRights {
  readonly counterparty: (input: {
    readonly counterpartyId: string;
    readonly permission: string;
    readonly principalId: string;
  }) => Effect.Effect<PurchasePurposeRightsAnswer, PurchasePurposeOwnerUnavailable>;
  readonly guestSession: (input: {
    readonly guestSessionId: string;
    readonly storefrontAppId: string;
  }) => Effect.Effect<Option.Option<GuestSessionRecord>, PurchasePurposeOwnerUnavailable>;
  readonly retail: (input: {
    readonly permission: string;
    readonly principalId: string;
    readonly profileId: string;
  }) => Effect.Effect<PurchasePurposeRightsAnswer, PurchasePurposeOwnerUnavailable>;
}

/**
 * Whether the exact Commerce Market is an eligible one for this seller, Storefront and Channel (#346). The owner of
 * that fact is the Market Catalog with the Customer Commerce Policy; an absent answer is never eligibility.
 */
/** `SELECTION_REQUIRED`: the owner could not take the claimed Market as the one choice and asks for a selection. */
export const PurchasePurposeMarketVerdictSchema = Schema.Literals(['ELIGIBLE', 'NOT_ELIGIBLE', 'SELECTION_REQUIRED']);
export type PurchasePurposeMarketVerdict = typeof PurchasePurposeMarketVerdictSchema.Type;

export interface PurchasePurposeMarketEligibility {
  /**
   * A context issued on a verdict taken from a sealed Market reference of this owner is never valid longer than that
   * reference (epoch milliseconds).
   */
  readonly notAfter?: number;
  readonly verify: (input: {
    readonly channelId: string;
    /** The purchasing subject the Market owner decides for (#346): the holder of the claimed context. */
    readonly holder: PurchasePurposeHolder;
    readonly marketId: string;
    readonly sellingLegalEntityId: string;
    readonly storefrontId: string;
    readonly tenantId: string;
  }) => Effect.Effect<PurchasePurposeMarketVerdict, PurchasePurposeOwnerUnavailable>;
}

export const unavailablePurchasePurposeMarketEligibility: PurchasePurposeMarketEligibility = {
  verify: () => Effect.fail(new PurchasePurposeOwnerUnavailable({ reason: 'MARKET_UNVERIFIABLE' })),
};

/** What the governed operation itself establishes. None of it comes from the request. */
export interface PurchasePurposeTrustedScope {
  readonly legalEntityId: string;
  /** The verified acting Principal: the customer relayed by the Storefront API, or its workload for a Guest. */
  readonly principalId: string;
  /**
   * Whether the caller is a signed-in shop customer another module relays (ADR-0035), not the Storefront's own
   * workload. Such a caller cannot hold a Guest session: a Guest holder is refused for it.
   */
  readonly relayedShopCustomer: boolean;
  readonly storefrontId: string;
  readonly tenantId: string;
}

const audienceOf = (holder: PurchasePurposeHolder): CartAuthorityAudience | 'GUEST' => {
  if (holder.kind === 'GUEST') {
    return 'GUEST';
  }
  return holder.purchasingSubject.kind === 'RETAIL_PROFILE' ? 'RETAIL' : 'COUNTERPARTY';
};

const GuestSessionIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('PurchasePurposeGuestSessionId'),
  Schema.decodeTo(Schema.String),
);

const FactsSchema = Schema.Struct({
  audience: Schema.Literals(['GUEST', 'RETAIL', 'COUNTERPARTY']),
  candidateDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  channelId: Schema.Literals(['B2C', 'B2B']),
  counterpartyId: Schema.optionalKey(PurchaseCounterpartyResourceIdSchema),
  expiresAt: Schema.NumberFromString,
  guestSessionId: Schema.optionalKey(GuestSessionIdSchema),
  issuedAt: Schema.NumberFromString,
  marketId: PurchaseMarketIdSchema,
  nonce: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{22}$/u)),
  operation: Schema.Literals(['READ', 'PREPARE']),
  principalId: Schema.optionalKey(PurchasePrincipalIdSchema),
  profileId: Schema.optionalKey(PurchaseProfileResourceIdSchema),
  purpose: Schema.Literal('PURCHASE'),
});
type Facts = typeof FactsSchema.Type;

/** Positional body fields; an absent identifier is an empty field. */
const FIELDS = [
  'purpose',
  'operation',
  'audience',
  'channelId',
  'marketId',
  'principalId',
  'profileId',
  'counterpartyId',
  'guestSessionId',
  'candidateDigest',
  'issuedAt',
  'expiresAt',
  'nonce',
] as const;

const authenticator = (key: PurchasingContextKey, binding: PurchasePurposeTrustedScope, body: string): Uint8Array =>
  hmac(
    sha256,
    Redacted.value(key),
    utf8ToBytes([DOMAIN_LABEL, binding.tenantId, binding.legalEntityId, binding.storefrontId, body].join('\u0000')),
  );

const sameAuthenticator = (key: PurchasingContextKey, presented: Uint8Array, expected: Uint8Array): boolean => {
  const mask = (value: Uint8Array) => Hex.encode(hmac(sha256, Redacted.value(key), value));
  return mask(presented) === mask(expected);
};

/**
 * The identifiers a Profile or Counterparty names itself with are free text. They travel base64url-encoded so that no
 * character of one can be read as the separator of the body, whatever the owner's identifiers look like.
 */
const ENCODED_FIELDS: ReadonlySet<string> = new Set(['profileId', 'counterpartyId']);
const encodeField = (field: string, value: string): string =>
  ENCODED_FIELDS.has(field) && value !== '' ? Base64Url.encode(utf8ToBytes(value)) : value;
const decodeField = (field: string, value: string): string | undefined => {
  if (!ENCODED_FIELDS.has(field)) {
    return value;
  }
  const bytes = Base64Url.decode(value);
  return Result.isFailure(bytes) ? undefined : new TextDecoder().decode(bytes.success);
};

const seal = (key: PurchasingContextKey, binding: PurchasePurposeTrustedScope, facts: Facts) =>
  Schema.encodeEffect(FactsSchema)(facts).pipe(
    Effect.orDie,
    Effect.map((encoded) => {
      const body = FIELDS.map((field) => encodeField(field, encoded[field] ?? '')).join('.');
      return `${PURCHASE_PURPOSE_CONTEXT_REFERENCE_PREFIX}${body}.${Base64Url.encode(authenticator(key, binding, body))}`;
    }),
  );

/** `none` for anything this owner did not seal for exactly this Tenant, company and Storefront. */
const open = (key: PurchasingContextKey, binding: PurchasePurposeTrustedScope, contextRef: string) => {
  const separator = contextRef.lastIndexOf('.');
  if (
    !Schema.is(PurchasePurposeContextRefSchema)(contextRef) ||
    separator <= PURCHASE_PURPOSE_CONTEXT_REFERENCE_PREFIX.length
  ) {
    return Effect.succeed(Option.none<Facts>());
  }
  const body = contextRef.slice(PURCHASE_PURPOSE_CONTEXT_REFERENCE_PREFIX.length, separator);
  const presented = Base64Url.decode(contextRef.slice(separator + 1));
  if (Result.isFailure(presented) || !sameAuthenticator(key, presented.success, authenticator(key, binding, body))) {
    return Effect.succeed(Option.none<Facts>());
  }
  const parts = body.split('.');
  return Schema.decodeUnknownEffect(FactsSchema)(
    Object.fromEntries(
      FIELDS.flatMap((field, index) => {
        const raw = parts[index];
        const value = raw === undefined || raw === '' ? undefined : decodeField(field, raw);
        return value === undefined ? [] : [[field, value]];
      }),
    ),
  ).pipe(Effect.option);
};

const instantOf = (epochMillis: number): string => DateTime.formatIso(DateTime.makeUnsafe(epochMillis));

type Refusal = Exclude<PurchasePurposeContextOutcome, { readonly _tag: 'PURCHASE_CONTEXT_VERIFIED' }>;

/**
 * The owner facts held (the subject authority and, for a `READ` context, the Checkout authority) or the refusal that
 * says why not.
 */
interface OwnerFacts {
  readonly checkoutAuthority?: PurchaseCheckoutAuthority;
  readonly subjectAuthority: PurchasePurposeContextEvidence['subjectAuthority'];
}
type OwnerCheck = Result.Result<OwnerFacts, Refusal>;

/** The scope and actor of a claim against what the operation itself establishes. */
const claimMismatch = (
  trusted: PurchasePurposeTrustedScope,
  scope: PurchasePurposeScope,
): Option.Option<'ACTOR_MISMATCH' | 'SCOPE_MISMATCH'> => {
  if (
    scope.tenantId !== trusted.tenantId ||
    scope.sellingLegalEntityId !== trusted.legalEntityId ||
    scope.storefrontId !== trusted.storefrontId ||
    (scope.holder.kind === 'GUEST') !== (scope.channelId === 'B2C' && scope.holder.kind === 'GUEST') ||
    (scope.holder.kind === 'PRINCIPAL' &&
      scope.holder.purchasingSubject.kind === 'COUNTERPARTY' &&
      scope.channelId !== 'B2B') ||
    (scope.holder.kind === 'PRINCIPAL' &&
      scope.holder.purchasingSubject.kind === 'RETAIL_PROFILE' &&
      scope.channelId !== 'B2C')
  ) {
    return Option.some('SCOPE_MISMATCH');
  }
  const { holder } = scope;
  if (holder.kind === 'GUEST' && trusted.relayedShopCustomer) {
    return Option.some('ACTOR_MISMATCH');
  }
  if (holder.kind === 'PRINCIPAL') {
    return holder.principalId === trusted.principalId ? Option.none() : Option.some('ACTOR_MISMATCH');
  }
  if (
    !Schema.is(PurchaseGuestSessionRefSchema)(holder.continuity.guestSessionRef) ||
    !Schema.is(PurchaseGuestEvidenceRefSchema)(holder.continuity.guestEvidenceRef)
  ) {
    return Option.some('ACTOR_MISMATCH');
  }
  const sessionId = guestSessionIdOf(holder.continuity.guestSessionRef);
  return holder.continuity.guestSessionRef === guestSessionRefOf(sessionId) &&
    holder.continuity.guestEvidenceRef === guestEvidenceRefOf(sessionId)
    ? Option.none()
    : Option.some('ACTOR_MISMATCH');
};

const refuse = (refusal: Refusal): OwnerCheck => Result.fail(refusal);
const notAuthorized = (
  reason: Extract<Refusal, { readonly _tag: 'PURCHASE_CONTEXT_NOT_AUTHORIZED' }>['reason'],
): OwnerCheck => refuse({ _tag: 'PURCHASE_CONTEXT_NOT_AUTHORIZED', reason });

const ownerUnavailable = (cause: unknown) =>
  Object.defineProperty(new PurchasePurposeOwnerUnavailable({ reason: 'OWNER_UNAVAILABLE' }), 'cause', {
    value: cause,
  });

/**
 * The Guest session behind a claimed continuity, read now. A Guest holds no permission: the verified continuity of this
 * purchase is what lets it submit (#2112), so a `READ` context states `SUBMIT`.
 */
const checkGuest = Effect.fn('PurchasePurposeContext.checkGuest')(function* checkGuest(
  rights: PurchasePurposeRights,
  trusted: PurchasePurposeTrustedScope,
  continuity: { readonly guestSessionRef: string },
  operation: PurchasePurposeOperation,
) {
  const guestSessionId = guestSessionIdOf(continuity.guestSessionRef);
  const [record, now] = yield* Effect.all(
    [
      rights.guestSession({ guestSessionId, storefrontAppId: trusted.storefrontId }),
      trustedNow.pipe(Effect.mapError(ownerUnavailable)),
    ],
    { concurrency: 1 },
  );
  if (Option.isNone(record) || !isCurrentGuestSession(record.value, DateTime.toEpochMillis(now))) {
    return notAuthorized('GUEST_CONTINUITY_NOT_CURRENT');
  }
  const subjectAuthority = {
    guestSessionRef: continuity.guestSessionRef,
    kind: 'GUEST',
    revision: record.value.revision,
  } satisfies PurchasePurposeContextEvidence['subjectAuthority'];
  return Result.succeed<OwnerFacts>(
    operation === 'READ' ? { checkoutAuthority: 'SUBMIT', subjectAuthority } : { subjectAuthority },
  );
});

type PrincipalSubject = Extract<PurchasePurposeHolder, { readonly kind: 'PRINCIPAL' }>['purchasingSubject'];

/** The owner's answer for one permission of the Principal on the exact profile or Counterparty, read now. */
const askPermission = (
  rights: PurchasePurposeRights,
  principalId: string,
  subject: PrincipalSubject,
  permission: string,
) =>
  subject.kind === 'RETAIL_PROFILE'
    ? rights.retail({ permission, principalId, profileId: subject.profileResourceId })
    : rights.counterparty({ counterpartyId: subject.counterpartyResourceId, permission, principalId });

/**
 * The Checkout authority of a Principal whose read permission was just verified (E33 #2113, #2114): its prepare and
 * submit permissions on the same profile or Counterparty, read now, so a revoked grant lowers it at this very use. The
 * submit permission is asked only once prepare is held, because submit without prepare gives no more than read. An
 * owner that cannot answer fails the verification as unavailable; it never lowers the authority to a refusal.
 */
const checkoutAuthorityOf = Effect.fn('PurchasePurposeContext.checkoutAuthority')(function* checkoutAuthorityOf(
  rights: PurchasePurposeRights,
  principalId: string,
  subject: PrincipalSubject,
) {
  const audience = subject.kind === 'RETAIL_PROFILE' ? 'RETAIL' : 'COUNTERPARTY';
  const read = requiredCartPermission(audience, 'READ');
  const prepare = requiredCartPermission(audience, 'PREPARE');
  const prepareAnswer = yield* askPermission(rights, principalId, subject, prepare);
  if (prepareAnswer === 'PROFILE_NOT_CURRENT') {
    return Result.fail('PROFILE_NOT_CURRENT' as const);
  }
  if (prepareAnswer !== 'ALLOWED') {
    return Result.succeed(decideCheckoutAuthority({ audience, held: [read] }) ?? 'READ');
  }
  const submit = CHECKOUT_SUBMIT_PERMISSIONS[audience];
  const submitAnswer = yield* askPermission(rights, principalId, subject, submit);
  if (submitAnswer === 'PROFILE_NOT_CURRENT') {
    return Result.fail('PROFILE_NOT_CURRENT' as const);
  }
  const held = submitAnswer === 'ALLOWED' ? [read, prepare, submit] : [read, prepare];
  return Result.succeed(decideCheckoutAuthority({ audience, held }) ?? 'READ');
});

/** The Principal's Binding or access and its permission of the operation, read now. */
const checkPrincipal = Effect.fn('PurchasePurposeContext.checkPrincipal')(function* checkPrincipal(
  rights: PurchasePurposeRights,
  principalId: string,
  subject: PrincipalSubject,
  operation: PurchasePurposeOperation,
) {
  const retail = subject.kind === 'RETAIL_PROFILE';
  const permission = requiredCartPermission(retail ? 'RETAIL' : 'COUNTERPARTY', operation);
  const subjectResourceId = retail ? subject.profileResourceId : subject.counterpartyResourceId;
  const answer = yield* askPermission(rights, principalId, subject, permission);
  if (answer === 'PROFILE_NOT_CURRENT') {
    return notAuthorized('PROFILE_NOT_CURRENT');
  }
  if (answer === 'PERMISSION_NOT_HELD') {
    return notAuthorized('PERMISSION_NOT_HELD');
  }
  const subjectAuthority = {
    kind: 'PROFILE',
    permission,
    principalId,
    subjectResourceId,
  } satisfies PurchasePurposeContextEvidence['subjectAuthority'];
  if (operation !== 'READ') {
    return Result.succeed<OwnerFacts>({ subjectAuthority });
  }
  const checkout = yield* checkoutAuthorityOf(rights, principalId, subject);
  return Result.isFailure(checkout)
    ? notAuthorized(checkout.failure)
    : Result.succeed<OwnerFacts>({ checkoutAuthority: checkout.success, subjectAuthority });
});

/**
 * Owner facts first (the Market, then the Guest, Principal and permission), each read now: an owner that cannot
 * answer is `UNAVAILABLE`, an owner that answers "no" is a refusal, and neither is mistaken for the other.
 */
const decideChecked = Effect.fn('PurchasePurposeContext.decide')(function* decide(
  ports: PurchasePurposePorts,
  trusted: PurchasePurposeTrustedScope,
  claim: Pick<PurchasePurposeContextRequest, 'operation' | 'scope'>,
) {
  const { scope } = claim;
  const eligible = yield* ports.market.verify({
    channelId: scope.channelId,
    holder: scope.holder,
    marketId: scope.marketId,
    sellingLegalEntityId: scope.sellingLegalEntityId,
    storefrontId: scope.storefrontId,
    tenantId: scope.tenantId,
  });
  if (eligible === 'SELECTION_REQUIRED') {
    return notAuthorized('MARKET_SELECTION_REQUIRED');
  }
  if (eligible !== 'ELIGIBLE') {
    return notAuthorized('MARKET_NOT_ELIGIBLE');
  }
  const { holder } = scope;
  const check = (rights: PurchasePurposeRights) =>
    holder.kind === 'GUEST'
      ? checkGuest(rights, trusted, holder.continuity, claim.operation)
      : checkPrincipal(rights, holder.principalId, holder.purchasingSubject, claim.operation);
  return yield* Predicate.isFunction(ports.rights) ? ports.rights(check) : check(ports.rights);
});

const decide = (
  ports: PurchasePurposePorts,
  trusted: PurchasePurposeTrustedScope,
  claim: Pick<PurchasePurposeContextRequest, 'operation' | 'scope'>,
): Effect.Effect<OwnerCheck> =>
  decideChecked(ports, trusted, claim).pipe(
    Effect.catchTag('PurchasePurposeOwnerUnavailable', (cause) =>
      Effect.succeed(refuse({ _tag: 'PURCHASE_CONTEXT_UNAVAILABLE', reason: cause.reason, retryable: true })),
    ),
  );

type MutableFacts = { -readonly [Key in keyof Facts]: Facts[Key] };

const factsOf = (
  claim: PurchasePurposeContextRequest,
  issuedAt: number,
  nonce: string,
  notAfter: number = Number.POSITIVE_INFINITY,
): Facts => {
  const { holder } = claim.scope;
  const facts: MutableFacts = {
    audience: audienceOf(holder),
    candidateDigest: claim.candidateDigest,
    channelId: claim.scope.channelId,
    expiresAt: Math.min(issuedAt + Duration.toMillis(PURCHASE_PURPOSE_CONTEXT_LIFETIME), notAfter),
    issuedAt,
    marketId: claim.scope.marketId,
    nonce,
    operation: claim.operation,
    purpose: 'PURCHASE',
  };
  if (holder.kind === 'GUEST') {
    facts.guestSessionId = guestSessionIdOf(holder.continuity.guestSessionRef);
    return facts;
  }
  facts.principalId = holder.principalId;
  if (holder.purchasingSubject.kind === 'RETAIL_PROFILE') {
    facts.profileId = holder.purchasingSubject.profileResourceId;
  } else {
    facts.counterpartyId = holder.purchasingSubject.counterpartyResourceId;
  }
  return facts;
};

const evidenceOf = (
  claim: PurchasePurposeContextRequest,
  contextRef: string,
  facts: Facts,
  evaluatedAt: number,
  owner: OwnerFacts,
): PurchasePurposeContextEvidence => {
  const evidence = {
    candidateDigest: claim.candidateDigest,
    contextRef,
    contextRevision: PURCHASE_PURPOSE_CONTEXT_REVISION,
    currentness: {
      evaluatedAt: instantOf(evaluatedAt),
      validFrom: instantOf(facts.issuedAt),
      validTo: instantOf(facts.expiresAt),
    },
    operation: claim.operation,
    purpose: 'PURCHASE',
    scope: claim.scope,
    subjectAuthority: owner.subjectAuthority,
  } satisfies PurchasePurposeContextEvidence;
  // Only a `READ` context states the Checkout authority; every other evidence keeps exactly its earlier shape.
  return owner.checkoutAuthority === undefined ? evidence : { ...evidence, checkoutAuthority: owner.checkoutAuthority };
};

export interface PurchasePurposeContextAuthority {
  readonly issue: (
    request: PurchasePurposeContextRequest,
  ) => Effect.Effect<PurchasePurposeContextIssued, never, SecureRandom.SecureRandom>;
  readonly verify: (input: {
    readonly contextRef: string;
    readonly request: PurchasePurposeContextRequest;
  }) => Effect.Effect<PurchasePurposeContextOutcome>;
}

const keyUnavailable = { _tag: 'PURCHASE_CONTEXT_UNAVAILABLE', reason: 'KEY_UNAVAILABLE', retryable: true } as const;

interface PurchasePurposePorts {
  readonly market: PurchasePurposeMarketEligibility;
  /** A staged resolution opens one scoped transaction for all rights, only after the Market answered. */
  readonly rights:
    | PurchasePurposeRights
    | ((
        check: (rights: PurchasePurposeRights) => Effect.Effect<OwnerCheck, PurchasePurposeOwnerUnavailable>,
      ) => Effect.Effect<OwnerCheck, PurchasePurposeOwnerUnavailable>);
}

const issueWithKey = Effect.fn('PurchasePurposeContext.issueWithKey')(function* issueWithKey(
  ports: PurchasePurposePorts,
  trusted: PurchasePurposeTrustedScope,
  key: PurchasingContextKey,
  request: PurchasePurposeContextRequest,
) {
  const decided = yield* decide(ports, trusted, request);
  if (Result.isFailure(decided)) {
    return decided.failure;
  }
  const windowMillis = Duration.toMillis(PURCHASE_PURPOSE_CONTEXT_WINDOW);
  const issuedAt =
    Math.floor(DateTime.toEpochMillis(yield* trustedNow.pipe(Effect.mapError(ownerUnavailable))) / windowMillis) *
    windowMillis;
  const { notAfter } = ports.market;
  const draft = yield* seal(key, trusted, factsOf(request, issuedAt, NONCE_PLACEHOLDER, notAfter));
  const nonce = Base64Url.encode(sha256(utf8ToBytes(`${NONCE_DOMAIN}\u0000${draft}`)).slice(0, NONCE_BYTES));
  const facts = factsOf(request, issuedAt, nonce, notAfter);
  const contextRef = yield* seal(key, trusted, facts);
  return {
    _tag: 'PURCHASE_CONTEXT_ISSUED',
    contextRef,
    evidence: evidenceOf(
      request,
      contextRef,
      facts,
      DateTime.toEpochMillis(yield* trustedNow.pipe(Effect.mapError(ownerUnavailable))),
      decided.success,
    ),
  } as const;
});

const mismatching = (reason: Extract<Refusal, { readonly _tag: 'PURCHASE_CONTEXT_MISMATCH' }>['reason']) =>
  ({ _tag: 'PURCHASE_CONTEXT_MISMATCH', reason }) as const;

/** What the seal states against what the request now claims, before any owner fact is read. */
const sealMismatch = (facts: Facts, request: PurchasePurposeContextRequest) => {
  const sealed = factsOf(request, facts.issuedAt, facts.nonce);
  if (facts.operation !== request.operation) {
    return Option.some(mismatching('OPERATION_MISMATCH'));
  }
  if (facts.candidateDigest !== request.candidateDigest) {
    return Option.some(mismatching('CANDIDATE_MISMATCH'));
  }
  const sameHolder =
    facts.audience === sealed.audience &&
    facts.principalId === sealed.principalId &&
    facts.profileId === sealed.profileId &&
    facts.counterpartyId === sealed.counterpartyId &&
    facts.guestSessionId === sealed.guestSessionId;
  if (!sameHolder) {
    return Option.some(mismatching('ACTOR_MISMATCH'));
  }
  return facts.marketId === request.scope.marketId && facts.channelId === request.scope.channelId
    ? Option.none()
    : Option.some(mismatching('SCOPE_MISMATCH'));
};

const verifyWithKey = Effect.fn('PurchasePurposeContext.verifyWithKey')(function* verifyWithKey(
  ports: PurchasePurposePorts,
  trusted: PurchasePurposeTrustedScope,
  key: PurchasingContextKey,
  input: { readonly contextRef: string; readonly request: PurchasePurposeContextRequest },
) {
  const { contextRef, request } = input;
  const opened = yield* open(key, trusted, contextRef);
  if (Option.isNone(opened)) {
    return mismatching('NOT_A_PURCHASE_CONTEXT');
  }
  const facts = opened.value;
  const inconsistent = sealMismatch(facts, request);
  if (Option.isSome(inconsistent)) {
    return inconsistent.value;
  }
  const now = DateTime.toEpochMillis(yield* trustedNow.pipe(Effect.mapError(ownerUnavailable)));
  if (now < facts.issuedAt || now >= facts.expiresAt) {
    return { _tag: 'PURCHASE_CONTEXT_NOT_AUTHORIZED', reason: 'CONTEXT_EXPIRED' } as const;
  }
  const decided = yield* decide(ports, trusted, request);
  if (Result.isFailure(decided)) {
    return decided.failure;
  }
  return {
    _tag: 'PURCHASE_CONTEXT_VERIFIED',
    evidence: evidenceOf(request, contextRef, facts, now, decided.success),
  } as const;
});

/**
 * The Principal a sealed context was issued to, taken from the seal alone (E29 D2): a verifier that holds only the
 * reference needs the holder to ask the owner facts of. It is no proof of anything by itself; the verification that
 * follows reads the holder's rights again and compares the seal with the claim. `none` for anything this owner did not
 * seal for exactly this Tenant, company and Storefront, for a Guest context, and while the key is unavailable.
 */
export const purchasePurposeContextHolderPrincipal = (
  trusted: Pick<PurchasePurposeTrustedScope, 'legalEntityId' | 'storefrontId' | 'tenantId'>,
  contextRef: string,
) =>
  purchasingContextKey.pipe(
    Effect.flatMap((key) => open(key, { ...trusted, principalId: '', relayedShopCustomer: false }, contextRef)),
    Effect.map((facts) => Option.flatMapNullishOr(facts, ({ principalId }) => principalId)),
    Effect.catchTag('PurchasingContextKeyUnavailable', () => Effect.succeed(Option.none<string>())),
  );

/**
 * The holder a sealed context was issued to, for a caller that holds no person's Principal itself: the Principal the context
 * states, or, for a Guest's context (which states none), `guestPrincipalId`. `none` for a context that does not open.
 */
export const purchasePurposeContextHolderPrincipalOrGuest = (
  trusted: Pick<PurchasePurposeTrustedScope, 'legalEntityId' | 'storefrontId' | 'tenantId'>,
  contextRef: string,
  guestPrincipalId: string,
) =>
  purchasingContextKey.pipe(
    Effect.flatMap((key) => open(key, { ...trusted, principalId: '', relayedShopCustomer: false }, contextRef)),
    Effect.map(Option.map(({ principalId }) => principalId ?? guestPrincipalId)),
    Effect.catchTag('PurchasingContextKeyUnavailable', () => Effect.succeed(Option.none<string>())),
  );

export const purchasePurposeContextAuthority = (
  ports: PurchasePurposePorts,
  trusted: PurchasePurposeTrustedScope,
): PurchasePurposeContextAuthority => ({
  issue: Effect.fn('PurchasePurposeContext.issue')(function* issue(request) {
    const refused = claimMismatch(trusted, request.scope);
    if (Option.isSome(refused)) {
      return mismatching(refused.value);
    }
    return yield* purchasingContextKey.pipe(
      Effect.flatMap((key) => issueWithKey(ports, trusted, key, request)),
      Effect.catchTags({
        PurchasePurposeOwnerUnavailable: ({ reason }) =>
          Effect.succeed({ _tag: 'PURCHASE_CONTEXT_UNAVAILABLE', reason, retryable: true } as const),
        PurchasingContextKeyUnavailable: () => Effect.succeed(keyUnavailable),
      }),
    );
  }),
  verify: Effect.fn('PurchasePurposeContext.verify')(function* verify(input) {
    const refused = claimMismatch(trusted, input.request.scope);
    if (Option.isSome(refused)) {
      return mismatching(refused.value);
    }
    return yield* purchasingContextKey.pipe(
      Effect.flatMap((key) => verifyWithKey(ports, trusted, key, input)),
      Effect.catchTags({
        PurchasePurposeOwnerUnavailable: ({ reason }) =>
          Effect.succeed({ _tag: 'PURCHASE_CONTEXT_UNAVAILABLE', reason, retryable: true } as const),
        PurchasingContextKeyUnavailable: () => Effect.succeed(keyUnavailable),
      }),
    );
  }),
});

export interface PurchasePurposeRightsServices extends PurchasingContextRightsServices {
  /** The Counterparty Cart permissions of the verified Principal, from the owner record. */
  readonly counterpartyCart: CounterpartyCartAuthorityServices;
  /** The Current Binding and Retail Portal Permission grant of the verified Principal. */
  readonly retailAccess: RetailAccessDecisionServices;
}

const profileNotCurrent: PurchasePurposeRightsAnswer = 'PROFILE_NOT_CURRENT';

const counterpartyAnswer = (
  authority: Effect.Success<ReturnType<CounterpartyCartAuthorityServices['readCartAuthority']>>,
  input: { readonly counterpartyId: string; readonly permission: string },
): PurchasePurposeRightsAnswer =>
  Match.value(authority).pipe(
    Match.tag('CART_AUTHORITY_RECONCILIATION_REQUIRED', () => profileNotCurrent),
    Match.tag('CART_AUTHORITY_AVAILABLE', ({ counterparties }): PurchasePurposeRightsAnswer => {
      const found = counterparties.find(
        ({ counterpartyId, state }) => counterpartyId === input.counterpartyId && state === 'ACTIVE',
      );
      if (found === undefined) {
        return profileNotCurrent;
      }
      return found.permissions.some((held) => held === input.permission) ? 'ALLOWED' : 'PERMISSION_NOT_HELD';
    }),
    Match.exhaustive,
  );

const retailProfileActive = (
  subjects: Effect.Success<ReturnType<PurchasePurposeRightsServices['retail']['readSubjects']>>,
  profileId: string,
): boolean =>
  Match.value(subjects).pipe(
    Match.tag('SUBJECTS_RECONCILIATION_REQUIRED', () => false),
    Match.tag('SUBJECTS_AVAILABLE', ({ retailProfiles }) =>
      retailProfiles.some(({ profileRef, state }) => profileRef.resourceId === profileId && state === 'ACTIVE'),
    ),
    Match.exhaustive,
  );

type RetailOutcome = RetailPortalAccessDecision['outcome'];

/** `UNAVAILABLE` is the owner failing to answer: it is never reported as a right that is not held (#1930). */
const RETAIL_ANSWERS = {
  ALLOWED: 'ALLOWED',
  AUTHORIZATION_UNAVAILABLE: 'UNAVAILABLE',
  BINDING_AMBIGUOUS: 'UNAVAILABLE',
  BINDING_NOT_FOUND: 'PROFILE_NOT_CURRENT',
  BINDING_REVOKED: 'PROFILE_NOT_CURRENT',
  PERMISSION_DENIED: 'PERMISSION_NOT_HELD',
  PROFILE_SCOPE_MISMATCH: 'PROFILE_NOT_CURRENT',
} as const satisfies Record<RetailOutcome, PurchasePurposeRightsAnswer | 'UNAVAILABLE'>;

export const retailAnswer = (outcome: RetailOutcome): PurchasePurposeRightsAnswer | undefined => {
  const answer = RETAIL_ANSWERS[outcome];
  return answer === 'UNAVAILABLE' ? undefined : answer;
};

/**
 * The owner facts of this module over one scoped transaction: the Guest session record, the Retail Binding with its
 * grant of the exact code, the Counterparty access with its permissions. Each read is for the verified Principal of
 * the operation; a failed read is `OWNER_UNAVAILABLE`, never "not held".
 */
export const purchasePurposeRightsFromServices = (
  services: PurchasePurposeRightsServices,
  tenantId: string,
): PurchasePurposeRights => {
  const retail = Effect.fn('PurchasePurposeRights.retail')(function* retail(input: {
    readonly permission: string;
    readonly principalId: string;
    readonly profileId: string;
  }) {
    if (!Schema.is(RetailPortalPermissionCodeSchema)(input.permission)) {
      return 'PERMISSION_NOT_HELD' satisfies PurchasePurposeRightsAnswer;
    }
    const subjects = yield* services.retail.readSubjects().pipe(Effect.mapError(ownerUnavailable));
    if (!retailProfileActive(subjects, input.profileId)) {
      return profileNotCurrent;
    }
    return yield* services.retailAccess
      .decideAccess(
        {
          profileRef: {
            moduleId: 'commerce.customer-context',
            resourceId: input.profileId,
            resourceType: 'commerce.customer-context.retail-customer-profile',
            tenantId,
          },
          requiredPermission: input.permission,
        },
        input.principalId,
        tenantId,
      )
      .pipe(
        // The profile not existing is the owner's definite answer; an ambiguous Binding or unavailable authorization
        // is the owner failing to answer, which is an outage and never "not held" (#1930).
        Effect.catchTag('ReadHandlerNotFound', () => Effect.undefined),
        Effect.mapError(ownerUnavailable),
        Effect.flatMap((response) => {
          if (response === undefined) {
            return Effect.succeed(profileNotCurrent);
          }
          const answer = retailAnswer(response.decision.outcome);
          return answer === undefined
            ? Effect.fail(ownerUnavailable('retail access is indeterminate'))
            : Effect.succeed(answer);
        }),
      );
  });
  return {
    counterparty: (input) =>
      services.counterpartyCart.readCartAuthority().pipe(
        Effect.map((authority) => counterpartyAnswer(authority, input)),
        Effect.mapError(ownerUnavailable),
      ),
    guestSession: ({ guestSessionId, storefrontAppId }) =>
      services.guestSessions.read({ guestSessionId, storefrontAppId }).pipe(Effect.mapError(ownerUnavailable)),
    retail,
  };
};
