import { Effect } from 'effect';
import { verifyCurrencySave } from './currency-save.ts';
import type { CurrencySaveEvidence, CurrencySaveIntent } from './currency-save.ts';
type WriteFailure = 'forbidden' | 'conflict' | 'unavailable';

export interface CurrencySaveBinding<Authority> {
  readonly preflight: (intent: CurrencySaveIntent) => Effect.Effect<Authority, WriteFailure>;
  readonly configure: (
    authority: Authority,
    intent: CurrencySaveIntent,
  ) => Effect.Effect<number | 'proposed' | undefined, WriteFailure>;
  readonly read: (
    authority: Authority,
    intent: CurrencySaveIntent,
    revision: number,
  ) => Effect.Effect<CurrencySaveEvidence | undefined, WriteFailure>;
  readonly reconcileAndVerify: (
    authority: Authority,
    evidence: CurrencySaveEvidence,
  ) => Effect.Effect<'verified', WriteFailure>;
}

/** Never reissue a committed settings edit at its old revision on a policy retry. */
export const saveWithCurrencyPolicy = <Authority>(
  intent: CurrencySaveIntent,
  binding: CurrencySaveBinding<Authority>,
) =>
  Effect.gen(function* saveWithCurrency() {
    const authority = yield* binding.preflight(intent);
    const revision = yield* binding.configure(authority, intent);
    if (revision === 'proposed') return { status: 'proposed' } as const;
    if (
      revision === undefined ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      (revision !== intent.command.expectedRevision && revision !== intent.command.expectedRevision + 1)
    ) {
      return { status: 'reload' } as const;
    }
    const verified = yield* binding.read(authority, intent, revision).pipe(
      Effect.flatMap((evidence) =>
        evidence === undefined ? Effect.fail('conflict' as const) : binding.reconcileAndVerify(authority, evidence),
      ),
      Effect.match({ onFailure: () => false, onSuccess: (outcome) => outcome === 'verified' }),
    );
    return verified ? ({ revision, status: 'verified' } as const) : ({ revision, status: 'incomplete' } as const);
  });

/** A policy-only retry needs a new owner read, not another settings command. */
export const configureIfChanged = <E>(
  intent: CurrencySaveIntent,
  catalog: CurrencySaveEvidence['catalog'],
  rows: readonly CurrencySaveEvidence['settings'][],
  write: Effect.Effect<number | 'proposed' | undefined, E>,
) => {
  const [row] = rows;
  if (rows.length !== 1 || row === undefined || row.revision !== intent.command.expectedRevision)
    return Effect.fail('conflict' as const);
  return verifyCurrencySave(intent, row.revision, catalog, rows) !== undefined ? Effect.succeed(row.revision) : write;
};
