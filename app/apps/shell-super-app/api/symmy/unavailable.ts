import { Effect, Schema } from 'effect';

import { symmyUnavailableProblem } from './contract.ts';

/**
 * Why the Shell itself could not serve a Symmy request: the active release does not admit it, or something the
 * request needs could not be asked. The public answer is the same 503; only the log code tells them apart.
 */
export const SymmyUnavailableCodeSchema = Schema.Literals(['dependency_unavailable', 'release_unavailable']);
export type SymmyUnavailableCode = typeof SymmyUnavailableCodeSchema.Type;

/** Nothing logged here holds a tenant, route, credential or configuration value. */
export const logSymmyUnavailable = (code: SymmyUnavailableCode) =>
  Effect.logWarning('Symmy request unavailable').pipe(Effect.annotateLogs({ boundary: 'symmy-ingress', code }));

export const failSymmyUnavailable = (code: SymmyUnavailableCode) =>
  logSymmyUnavailable(code).pipe(Effect.andThen(Effect.fail(symmyUnavailableProblem)));
