import { Effect, Match, Option, Redacted } from 'effect';

import type {
  PortalAuthIssuanceSourceResponse,
  PortalAuthSourceVerdict,
} from '@app/portal-auth-contracts/portal-auth-issuance-source';
import type {
  PortalAuthProtectedReleaseRequest,
  PortalAuthProtectedReleaseResponse,
  PortalAuthReleaseRefusal,
} from '@app/portal-auth-contracts/portal-auth-protected-release';
import { PortalAuthRecipientSubjectIdSchema } from '@app/portal-auth-contracts/portal-auth-issuance';
import type {
  PortalAuthIssuanceStopReason,
  PortalAuthRecipientSubjectId,
} from '@app/portal-auth-contracts/portal-auth-issuance';
import { PORTAL_AUTH_ISSUANCE_REVISION } from '../../../shared/portal-auth-communications.ts';
import type { PortalAuthIssuanceRef } from '../../../shared/portal-auth-communications.ts';
import type { PortalAuthIssuanceStateUnavailable } from './issuance-state-unavailable.ts';
import type { IssuanceCurrentness } from './issuance.ts';
import type { OwnerSlotStop } from './owner-slot-stop.ts';
import type { ProtectedHandoffService } from './protected-handoff.ts';

/**
 * What Auth, as the sole source owner, answers about one issuance (AUTH-COM-02/04/07). It is Auth's own CURRENT lifecycle and
 * original binding, never a language, revision or recipient-profile fact, so no localisation choice can extend, shorten or
 * redirect an issuance.
 *
 * There are two answers and they are kept apart. The SAFE assessment (`portal-auth-issuance-source`) states a verdict, the
 * binding and a mask, and never the address, token, one-time code or link. The PROTECTED release
 * (`portal-auth-protected-release`) gives the original address and the one slot value of one attempt, after a new check.
 * Auth alone judges its lifecycle: the asking owner receives the verdict, never Auth's states.
 */

/** The reason an issuance that is no longer Current can lead to no message, as Auth judges it. */
const issuanceStopReasonOf = (state: Exclude<IssuanceCurrentness, 'CURRENT'>): PortalAuthIssuanceStopReason =>
  Match.value(state).pipe(
    Match.when('EXPIRED', () => 'SOURCE_EXPIRED' as const),
    Match.when('CONSUMED', () => 'SOURCE_CONSUMED' as const),
    Match.when('REVOKED', () => 'SOURCE_REVOKED' as const),
    Match.when('SUPERSEDED', () => 'SOURCE_SUPERSEDED' as const),
    Match.when('NOT_RESUMABLE', () => 'SOURCE_NOT_RESUMABLE' as const),
    Match.exhaustive,
  );

/** Auth's verdict on an issuance it holds. Only `CURRENT` lets an approved type proceed. */
export const issuanceSourceVerdictOf = (state: IssuanceCurrentness): PortalAuthSourceVerdict =>
  state === 'CURRENT' ? { kind: 'CURRENT' } : { kind: 'STOPPED', reason: issuanceStopReasonOf(state) };

const MASK_PREFIX_LENGTH = 1;
const MASK_HIDDEN = '***';

/**
 * A mask that hides the address: one visible character, three hidden ones and the domain of the original address. It is the only
 * form of the address that may be stored; it is never the whole address.
 */
export const maskedAddressOf = (address: Redacted.Redacted): string => {
  const value = Redacted.value(address);
  const at = value.lastIndexOf('@');
  const domain = at === -1 ? '' : value.slice(at);
  return `${value.slice(0, MASK_PREFIX_LENGTH)}${MASK_HIDDEN}${domain}`;
};

/**
 * The safe assessment of ONE issuance (never a secret, an address or a provider reference), from one reading of Auth's lifecycle:
 * - an issuance Auth holds no record of answers `NO_FACTS`;
 * - one that belongs to ANOTHER account than the named one answers `FOREIGN_RECIPIENT` and discloses nothing about it, so the
 *   same address on two accounts never merges;
 * - otherwise Auth's verdict, and for a named account whether the ORIGINAL endpoint is still Current, with only its mask.
 * A store that cannot answer is `PortalAuthIssuanceStateUnavailable`, never a verdict.
 */
export const issuanceSourceAnswerOf = Effect.fn('PortalAuthOwnerFacts.issuanceSourceAnswer')(function* answer(
  handoff: Pick<ProtectedHandoffService, 'assess'>,
  input: {
    readonly issuanceRef: PortalAuthIssuanceRef;
    readonly recipientSubjectId?: PortalAuthRecipientSubjectId | undefined;
  },
): Effect.fn.Return<PortalAuthIssuanceSourceResponse, PortalAuthIssuanceStateUnavailable> {
  const { issuanceRef, recipientSubjectId } = input;
  const { endpoint, issuance, state } = yield* handoff.assess(issuanceRef);
  if (Option.isNone(issuance)) {
    return { kind: 'NO_FACTS' };
  }
  const facts = {
    kind: 'FACTS',
    latestRevision: PORTAL_AUTH_ISSUANCE_REVISION,
    verdict: issuanceSourceVerdictOf(state),
  } as const;
  if (recipientSubjectId === undefined) {
    return { ...facts, binding: { issuanceRef } };
  }
  if (issuance.value.providerSubjectId !== recipientSubjectId) {
    return { kind: 'FOREIGN_RECIPIENT' };
  }
  return {
    ...facts,
    binding: { issuanceRef, recipientSubjectId },
    originalEndpoint: Option.match(endpoint, {
      onNone: () => ({ kind: 'NOT_CURRENT' as const }),
      onSome: (address) => ({ kind: 'CURRENT' as const, mask: maskedAddressOf(address) }),
    }),
  };
});

/** What Auth tells the asking owner when it releases nothing: its lifecycle verdict, else only that this request gets nothing. */
const releaseRefusalOf = (reason: OwnerSlotStop['reason']): PortalAuthReleaseRefusal =>
  Match.value(reason).pipe(
    Match.when('FOREIGN_RECIPIENT', () => 'SOURCE_STATE_INELIGIBLE' as const),
    Match.when('SLOT_NOT_DECLARED', () => 'SOURCE_STATE_INELIGIBLE' as const),
    Match.orElse(issuanceStopReasonOf),
  );

/**
 * The protected release of ONE attempt: the original address and the value of the flow's own slot after a new check, only for
 * an intent Communications decided for the issuance's request (Auth's own record of that decision) and only into the template
 * content the first release served; it then echoes the attempt it was asked for and the issuance and account Auth holds. A refusal is a fact about the issuance; a store
 * that cannot answer is `PortalAuthIssuanceStateUnavailable` and never a refusal.
 */
export const protectedReleaseAnswerOf = Effect.fn('PortalAuthOwnerFacts.protectedReleaseAnswer')(function* answer(
  handoff: Pick<ProtectedHandoffService, 'bindRelease' | 'release'>,
  request: PortalAuthProtectedReleaseRequest,
): Effect.fn.Return<PortalAuthProtectedReleaseResponse, PortalAuthIssuanceStateUnavailable> {
  const { binding, slot } = request;
  // the issuance's own checks come first (they write nothing); the binding is then checked against Auth's record, not echoed
  const outcome = yield* handoff.release(request).pipe(
    Effect.map((value) => ({ released: value }) as const),
    Effect.catchTag('OwnerSlotStop', ({ reason }) => Effect.succeed({ refused: releaseRefusalOf(reason) } as const)),
  );
  if ('refused' in outcome) {
    return { kind: 'REFUSED', reason: outcome.refused };
  }
  const verdict = yield* handoff.bindRelease({
    intentId: binding.intentId,
    issuanceRef: request.issuanceRef,
    templateContentDigest: binding.templateContentDigest,
  });
  if (verdict !== 'BOUND') {
    // another intent's attempt, or other content than the first release served: nothing of the issuance is told
    return { kind: 'REFUSED', reason: 'SOURCE_STATE_INELIGIBLE' };
  }
  const { endpoint, issuance, secret } = outcome.released;
  return {
    binding,
    endpoint,
    issuanceRef: issuance.issuanceRef,
    kind: 'RELEASED',
    recipientSubjectId: PortalAuthRecipientSubjectIdSchema.make(issuance.providerSubjectId),
    slot,
    value: secret,
  };
});
