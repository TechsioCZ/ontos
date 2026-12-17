import { Effect, Result, Schema } from 'effect';
import { CurrencyConflict } from '@app/commerce-market-catalog/currency-save';
import type { CurrencyConflictReason } from '@app/commerce-market-catalog/currency-save';
import { verifyCurrencySave } from './currency-save.ts';
import type { CurrencySaveEvidence, CurrencySaveIntent } from './currency-save.ts';

export class CurrencyConflictError extends Schema.TaggedError<CurrencyConflictError>()(
  'CurrencyConflictError',
  CurrencyConflict.fields,
) {}
export const conflict = (reason: CurrencyConflictReason) => Effect.fail(new CurrencyConflictError({ reason }));
type WriteFailure = CurrencyConflictError | 'unavailable';
export const ConfigurationSchema = Schema.TaggedUnion({
  Configured: { revision: Schema.Number },
  Proposed: {},
  Reload: {},
});
type Configuration = typeof ConfigurationSchema.Type;

export interface CurrencySaveBinding<Authority> {
  readonly configure: (authority: Authority, intent: CurrencySaveIntent) => Effect.Effect<Configuration, WriteFailure>;
  readonly preflight: (intent: CurrencySaveIntent) => Effect.Effect<Authority, WriteFailure>;
  readonly read: (
    authority: Authority,
    intent: CurrencySaveIntent,
    revision: number,
  ) => Effect.Effect<CurrencySaveEvidence, WriteFailure>;
  readonly reconcileAndVerify: (
    authority: Authority,
    evidence: CurrencySaveEvidence,
  ) => Effect.Effect<'verified', WriteFailure>;
}

/** Never reissue a committed settings edit at its old revision on a policy retry. */
export const saveWithCurrencyPolicy = Effect.fn('CurrencySaveFlow.saveWithCurrencyPolicy')(
  function* saveWithCurrencyPolicy<Authority>(intent: CurrencySaveIntent, binding: CurrencySaveBinding<Authority>) {
    const authority = yield* binding.preflight(intent);
    const configuration = yield* binding.configure(authority, intent);
    if (ConfigurationSchema.guards.Proposed(configuration)) {
      return { status: 'proposed' } as const;
    }
    if (ConfigurationSchema.guards.Reload(configuration)) {
      return { status: 'reload' } as const;
    }
    const { revision } = configuration;
    if (
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      (revision !== intent.command.expectedRevision && revision !== intent.command.expectedRevision + 1)
    ) {
      return { status: 'reload' } as const;
    }
    const verified = yield* binding.read(authority, intent, revision).pipe(
      Effect.flatMap((evidence) => binding.reconcileAndVerify(authority, evidence)),
      Effect.result,
    );
    return Result.isSuccess(verified) && verified.success === 'verified'
      ? ({ revision, status: 'verified' } as const)
      : ({ revision, status: 'incomplete' } as const);
  },
);

/** A policy-only retry needs a new owner read, not another settings command. */
export const configureIfChanged = <E>(
  intent: CurrencySaveIntent,
  catalog: CurrencySaveEvidence['catalog'],
  rows: readonly CurrencySaveEvidence['settings'][],
  write: Effect.Effect<Configuration, E>,
) => {
  const [row] = rows;
  if (rows.length !== 1 || row === undefined || row.revision !== intent.command.expectedRevision) {
    return conflict('changed');
  }
  return verifyCurrencySave(intent, row.revision, catalog, rows) === undefined
    ? write
    : Effect.succeed({ _tag: 'Configured', revision: row.revision } as const);
};
