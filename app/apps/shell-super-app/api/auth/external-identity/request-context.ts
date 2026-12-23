import { Context, Effect } from 'effect';

export { ExternalIdentityHttpWorkloadContext, provideExternalIdentityHttpWorkload } from './workload-context.ts';
export type { ExternalIdentityHttpWorkloadContextValue } from './workload-context.ts';

export class ExternalIdentityHttpCorrelationId extends Context.Service<ExternalIdentityHttpCorrelationId, string>()(
  '@app/shell-super-app/api/auth/external-identity/request-context/ExternalIdentityHttpCorrelationId',
) {}

export const provideExternalIdentityHttpCorrelation = <Value, Failure, Requirements>(
  value: string,
  effect: Effect.Effect<Value, Failure, Requirements>,
): Effect.Effect<Value, Failure, Exclude<Requirements, ExternalIdentityHttpCorrelationId>> =>
  effect.pipe(Effect.provideContext(Context.make(ExternalIdentityHttpCorrelationId, value)));

export { SessionSubjectRevision } from './session-subject-revision.ts';
