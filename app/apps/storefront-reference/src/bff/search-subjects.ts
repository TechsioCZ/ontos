import { D24Reader } from '@app/storefront-foundation/d24';
import type { StorefrontDeploymentProfile } from '@app/storefront-foundation/host';
import { Effect, Option, Schema } from 'effect';
import type { Redacted } from 'effect';

const noCompanies: readonly string[] = [];
const validId = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));
export const searchSubjects = Effect.fn('StorefrontBff.searchSubjects')(function* subjects(
  profile: StorefrontDeploymentProfile,
  customerSession: Redacted.Redacted,
) {
  const reader = yield* D24Reader;
  const context = { application: profile.application, channel: profile.d24.channel };
  const me = yield* reader
    .read({ call: (client) => client.me.read(), context, customerSession, operation: 'me.read' })
    .pipe(Effect.option);
  if (Option.isNone(me)) {
    return 'SEARCH_UNAVAILABLE' as const;
  }
  if (me.value.outcome === 'SESSION_REFUSED') {
    return 'SIGN_IN_REQUIRED' as const;
  }
  if (me.value.outcome !== 'ANSWER') {
    return 'ACCESS_DENIED' as const;
  }
  const data = me.value.value;
  if (context.channel === 'B2C' && 'retailProfiles' in data) {
    const active = data.retailProfiles.filter(({ state }) => state === 'ACTIVE');
    const [only] = active;
    return active.length === 1 && only !== undefined
      ? { companies: noCompanies, retailProfileId: only.profileId }
      : ('ACCESS_DENIED' as const);
  }
  if (context.channel !== 'B2B' || !('counterparties' in data)) {
    return 'ACCESS_DENIED' as const;
  }
  const ids = data.counterparties.map(({ counterpartyId }) => counterpartyId);
  if (new Set(ids).size !== ids.length || !ids.every(validId)) {
    return 'ACCESS_DENIED' as const;
  }
  const companies: string[] = data.counterparties.flatMap(({ counterpartyId, state }) =>
    state === undefined || state === 'ACTIVE' ? [counterpartyId] : [],
  );
  return { companies };
});
