import { Effect, Schema } from 'effect';
import type { OperationalScope } from '../../operations/context.ts';
import { RetrievalAuthoritySnapshotSchema } from './contracts.ts';
import type { UnparsedRetrievalInput } from './contracts.ts';
import { RetrievalReadInputSchema } from './data.ts';
import { CoreRetrievalCurrentAuthorityRead } from './current-authority-read.ts';
import { RetrievalSession, withinRetrievalScope } from './session-internal.ts';
import { RetrievalBoundaryError } from './errors.ts';
import type { VerifiedRetrievalAuthority as SessionAuthority } from './session-internal.ts';

export type VerifiedRetrievalAuthority = SessionAuthority;

/** The only public issuance operation performs the governed Current read before retaining a capability. */
export const readRetrievalAuthority = Effect.fn('RetrievalAuthority.read')(function* readGovernedCurrentAuthority(
  scope: OperationalScope,
  input: UnparsedRetrievalInput,
) {
  const decoded = yield* Schema.decodeUnknownEffect(RetrievalReadInputSchema, { onExcessProperty: 'error' })(
    input,
  ).pipe(Effect.mapError((cause) => new RetrievalBoundaryError({ cause, stage: 'input' })));
  const data = structuredClone(decoded);
  if (scope.tenantId !== data.request.tenantId) {
    return yield* new RetrievalBoundaryError({ cause: 'Tenant scope mismatch', stage: 'scope' });
  }
  const reader = yield* CoreRetrievalCurrentAuthorityRead;
  const answer = yield* reader.readCurrentAuthority(scope, data);
  const snapshot = yield* Schema.decodeUnknownEffect(RetrievalAuthoritySnapshotSchema, { onExcessProperty: 'error' })(
    answer,
  ).pipe(Effect.mapError((cause) => new RetrievalBoundaryError({ cause, stage: 'current-authority' })));
  if (
    snapshot.tenantId !== data.request.tenantId ||
    snapshot.consumer !== data.request.consumer ||
    snapshot.requestBinding !== data.request.requestBinding
  ) {
    return yield* new RetrievalBoundaryError({ cause: 'Current read binding mismatch', stage: 'binding' });
  }
  const session = yield* RetrievalSession;
  return yield* session.issueAuthority(data, snapshot);
}, withinRetrievalScope);
