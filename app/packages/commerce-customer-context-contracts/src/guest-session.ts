/**
 * The consumer view of `commerce.customer-context.issue-guest-session` a storefront channel forwards: one new Guest
 * session of the calling Storefront, which Customer Context records and later verifies. It names no person. Proposals
 * are not part of this view. The owner asserts that its own schemas conform to these.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { ownerActionProblems } from './owner-problems.ts';

const instant = Schema.toEncoded(Schema.DateTimeUtcFromString);

/** The Tenant, selling Legal Entity and Storefront come only from the caller's credential. */
export const IssueGuestSessionViewRequestSchema = Schema.Struct({});

export const IssueGuestSessionViewSchema = Schema.Struct({
  expiresAt: instant,
  guestSessionRef: Schema.String,
  issuedAt: instant,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type IssueGuestSessionView = typeof IssueGuestSessionViewSchema.Type;

export const GuestSessionActionViewApi = HttpApi.make('GuestSessionActionViewApi').add(
  HttpApiGroup.make('issueGuestSessionAction').add(
    HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/issue-guest-session', {
      error: ownerActionProblems('IssueGuestSession'),
      payload: IssueGuestSessionViewRequestSchema,
      success: IssueGuestSessionViewSchema,
    }),
  ),
);
