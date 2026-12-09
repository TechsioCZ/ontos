import { Option } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { providerStopOf } from '../../src/handoff/audience-group.ts';

/**
 * [AD-4 / T2-6, #1655 GOLD F9] A provider block of the original endpoint is a fact of the provider account and environment
 * (`provider_key`) that reported it. A message bound to that account stops; one bound to another account does not. Which
 * account reported the latest conclusive evidence is decided by the store (`worker_read_handoff_context`); this is only the
 * application of those blocks to the account the message was bound to.
 */
const ACCOUNT_X = 'resend:account-x:production';
const ACCOUNT_Y = 'resend:account-y:production';

const blockOf = (providerKey: string) => ({ providerKey });

const alone = (blocks: readonly { readonly providerKey: string }[]) => ({ providerBlocks: blocks, siblings: [] });

const withMember = (
  own: readonly { readonly providerKey: string }[],
  member: readonly { readonly providerKey: string }[],
) => ({
  providerBlocks: own,
  siblings: [{ kind: 'MEMBER' as const, providerBlocks: member }],
});

describe('a provider block applies to the account that reported it (AD-4, T2-6)', () => {
  it('a bounce through account X stops a message bound to X as provider-suppressed', () => {
    expect(providerStopOf(alone([blockOf(ACCOUNT_X)]), ACCOUNT_X)).toEqual(
      Option.some({ category: 'PROVIDER_SUPPRESSED', cause: 'PROVIDER_BOUNCED', proven: true }),
    );
  });

  it('a bounce through account X does not stop a message bound to account Y', () => {
    expect(Option.isNone(providerStopOf(alone([blockOf(ACCOUNT_X)]), ACCOUNT_Y))).toBe(true);
  });

  it('an endpoint without any block stops nothing', () => {
    expect(Option.isNone(providerStopOf(alone([]), ACCOUNT_X))).toBe(true);
  });

  it('a member of an indivisible group blocked through the bound account holds the whole group', () => {
    expect(providerStopOf(withMember([], [blockOf(ACCOUNT_X)]), ACCOUNT_X)).toEqual(
      Option.some({ category: 'AUDIENCE_GROUP_INCOMPLETE', cause: 'AUDIENCE_GROUP_INCOMPLETE', proven: true }),
    );
    expect(Option.isNone(providerStopOf(withMember([], [blockOf(ACCOUNT_X)]), ACCOUNT_Y))).toBe(true);
  });

  it('a withheld member is not read for provider blocks: the group already cannot complete', () => {
    const group = { providerBlocks: [], siblings: [{ kind: 'WITHHELD' as const }] };
    expect(Option.isNone(providerStopOf(group, ACCOUNT_X))).toBe(true);
  });
});
