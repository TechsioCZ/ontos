import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import type { AuthenticationNamespaceRegistry } from '@app/core-runtime/auth/external-identity-admission';
import { Context } from 'effect';
import type { Effect, Option } from 'effect';

import type { DelegatedSessionUnreadable } from './delegated-session-unreadable.ts';

/*
 * The one question Shell asks an external authentication owner outside the person's own request, before it delegates
 * that request: is this exact session of this exact subject still live. It is by reference only, returns no data about
 * the session, and is asked only by the delegation issuer.
 */

export interface DelegatedSessionQuestion {
  readonly compositionRevision: string;
  /** The audience the delegated context is for: the `targetAudience` of the operator's revalidation grant. */
  readonly destinationAudience: string;
  /** The subject the Current binding records, never one a request states. */
  readonly providerSubjectId: string;
  /** The calling module, the only audience the returned namespace registration admits. */
  readonly receivingAudience: string;
  readonly sessionRef: string;
  readonly tenantId: string;
  /** The operator's dedicated revalidation Principal, as which Shell signs its question to the owner. */
  readonly verifier: TrustedPrincipalContext;
}

/**
 * What the scope of one just revalidated subject is resolved with: a registry of its own namespace, admitting the
 * calling module alone. The delegation provides it to that one resolution.
 */
export type RevalidatedSubjectContext = Context.Context<AuthenticationNamespaceRegistry>;

export interface DelegatedExternalSessionAuthorityService {
  /** The context above only while the owner says the session is live; none when the owner refuses it. */
  readonly revalidate: (
    question: DelegatedSessionQuestion,
  ) => Effect.Effect<Option.Option<RevalidatedSubjectContext>, DelegatedSessionUnreadable>;
}

export class DelegatedExternalSessionAuthority extends Context.Service<
  DelegatedExternalSessionAuthority,
  DelegatedExternalSessionAuthorityService
>()('@app/shell-super-app/api/auth/external-identity/delegated-session/DelegatedExternalSessionAuthority') {}
