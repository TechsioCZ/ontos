import type { SQL } from 'drizzle-orm';
import { Effect, Option, Result, Schema } from 'effect';

import type { CoreTransaction } from '../../db/types.ts';
import type { MorphologyIdentity } from '../lexical/contracts.ts';
import { sameMorphologyIdentity } from '../lexical/prepare.ts';
import {
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailable,
  validateCoreSearchStructuredPin,
} from '../projection.ts';
import type { CoreSearchProjectionUnavailableError, CoreSearchStructuredBinding } from '../projection.ts';
import type { CoreSearchStructuredProfile } from './contracts.ts';
import {
  STRUCTURED_KEY_SEPARATOR,
  StructuredMorphologyLexicons,
  structuredFacetUnitKey,
  structuredValueKey,
} from './model.ts';
import type { MorphologyLexicon } from './model.ts';
import { STRUCTURED_KEY_KIND_TERM, structuredKeyLookupStatement } from './sql/candidates.ts';
import type { StructuredKeyReference, StructuredSqlScope, STRUCTURED_KEY_KIND_NUMBER } from './sql/candidates.ts';
import { structuredScopeStatement } from './sql/write.ts';
import type { StructuredUnitColumns } from './sql/write.ts';

/*
 * The structured index inside the Core Search store transactions: what the read file
 * (`persistence-read.ts`, one page statement inside the caller's REPEATABLE READ snapshot) and the
 * write file (`persistence-write.ts`, the generation and change hooks and bounded retirement)
 * share. Every function runs inside a transaction its caller owns: the composition fence, the
 * tenant scope and, for a write, the unit advisory lock are already in place.
 *
 * A generation is pinned to what it was begun under: the profile fingerprint on its scope row (no
 * scope row for an unstructured generation) and the owner's lexical scope of the slice. Every
 * write compares both pins with what the unit resolves to now: the profile pin in both directions,
 * so a registration that gained, changed or lost its structured declaration needs a new
 * generation, and the slice pin, so a unit rebound to another storefront or legal entity does too.
 *
 * A database or decoding failure can retain bound customer text, so only the kind of a failure is
 * kept. No query text reaches an error.
 */

const OBJECTS = 'objects';
const SLICE_MISMATCH = 'Core Search structured slice differs from the one pinned to this generation; rebuild the slice';

export const structuredInvalid = (reason: string): CoreSearchProjectionInvalid =>
  new CoreSearchProjectionInvalid({ code: 'core_search_projection_invalid', reason });
export const structuredUnavailable = (kind?: string): CoreSearchProjectionUnavailableError =>
  kind === undefined
    ? new CoreSearchProjectionUnavailable({
        code: 'core_search_projection_unavailable',
        reason: 'Core Search projection is temporarily unavailable',
      })
    : new CoreSearchProjectionUnavailable({
        cause: { kind },
        code: 'core_search_projection_unavailable',
        reason: 'Core Search projection is temporarily unavailable',
      });
/** Keeps only the kind of a failure: a database or decoding failure can retain bound customer text. */
export const structuredPrivateUnavailable = (failure: {
  readonly _tag: string;
}): CoreSearchProjectionUnavailableError => structuredUnavailable(failure._tag);

export const executeStructured = (transaction: CoreTransaction, statement: SQL) =>
  transaction.execute(statement, OBJECTS).pipe(Effect.mapError(structuredPrivateUnavailable));

export const structuredRowsDecoder = <Row>(schema: Schema.Decoder<Row>) => {
  const decode = Schema.decodeUnknownEffect(Schema.Array(schema));
  return (rows: typeof Schema.Unknown.Type) => decode(rows).pipe(Effect.mapError(structuredPrivateUnavailable));
};

const decodeScopeRows = structuredRowsDecoder(
  Schema.Struct({ profile_fingerprint: Schema.String, scope_id: Schema.String }),
);
const decodeKeyRows = structuredRowsDecoder(
  Schema.Struct({
    facet_key: Schema.String,
    key_id: Schema.Number,
    unit_key: Schema.String,
    value_key: Schema.String,
  }),
);

/** The allocated scope of one generation of one projection unit, with the profile pinned to it. */
export interface StructuredScope extends StructuredSqlScope {
  readonly profileFingerprint: string;
}

/** What a store over one database is built with besides the registrations. */
export interface CoreSearchStructuredEnvironment {
  /**
   * The lexicon of an analyzer identity, a pure lookup. Without it a profile with a morphology
   * analyzer is neither built nor read.
   */
  readonly lexicon?: ((identity: MorphologyIdentity) => MorphologyLexicon | undefined) | undefined;
}

/**
 * The lexicons are taken once, from the context the layer is built in, never from the
 * fiber of a later request or worker.
 */
export const coreSearchStructuredEnvironment = Effect.fn('CoreSearchStructuredPersistence.environment')(
  function* structuredEnvironment() {
    const lexicons = Option.getOrUndefined(yield* Effect.serviceOption(StructuredMorphologyLexicons));
    const environment: CoreSearchStructuredEnvironment = {
      lexicon: lexicons === undefined ? undefined : (identity) => lexicons.resolve(identity),
    };
    return environment;
  },
);

/**
 * A generation is pinned to the slice it began under. `pinned` is that pin (`undefined` when the
 * generation has none) and `current` the pin the writer's deployment resolves now. A difference
 * means the unit was rebound and needs a new generation: nothing of another storefront or legal
 * entity is written into, attested for or activated from this one.
 */
export const validateStructuredSlicePin = (
  pinned: string | undefined,
  current: string,
): Result.Result<true, CoreSearchProjectionInvalid> =>
  pinned === current ? Result.succeed(true) : Result.fail(structuredInvalid(SLICE_MISMATCH));

/**
 * The lexicon of the profile's analyzer: none for a profile without one. Without a lookup, or
 * without a lexicon of exactly this identity, the result is `CoreSearchProjectionUnavailable`:
 * neither a build nor a read degrades to working without morphology.
 */
export const resolveStructuredLexicon = (
  profile: CoreSearchStructuredProfile,
  lexiconOf: CoreSearchStructuredEnvironment['lexicon'],
): Result.Result<Option.Option<MorphologyLexicon>, CoreSearchProjectionUnavailableError> => {
  if (profile.analyzer.kind === 'none') {
    return Result.succeed(Option.none());
  }
  const { identity } = profile.analyzer;
  const lexicon = lexiconOf?.(identity);
  return lexicon !== undefined && sameMorphologyIdentity(lexicon.identity, identity)
    ? Result.succeed(Option.some(lexicon))
    : Result.fail(structuredUnavailable());
};

/** The scope row of (unit, generation); none when the generation has no structured index. */
export const readStructuredScope = Effect.fn('CoreSearchStructuredPersistence.readScope')(function* readStructuredScope(
  transaction: CoreTransaction,
  unit: StructuredUnitColumns,
  generationKey: string,
) {
  const rows = yield* executeStructured(transaction, structuredScopeStatement(unit, generationKey)).pipe(
    Effect.flatMap(decodeScopeRows),
  );
  return Option.fromNullishOr(rows[0]).pipe(
    Option.map((row): StructuredScope => ({
      profileFingerprint: row.profile_fingerprint,
      scopeId: row.scope_id,
      tenantId: unit.tenantId,
    })),
  );
});

/**
 * The scope of the generation, checked against what the unit resolves to now in both directions:
 * a structured unit needs a scope pinned to its profile, and an unstructured one must not find a
 * scope. Any difference is `CoreSearchProjectionInvalid`: the slice needs a new generation. None
 * is an unstructured generation of an unstructured unit.
 */
export const readPinnedStructuredScope = Effect.fn('CoreSearchStructuredPersistence.readPinnedScope')(
  function* readPinnedStructuredScope(
    transaction: CoreTransaction,
    unit: StructuredUnitColumns,
    generationKey: string,
    binding: CoreSearchStructuredBinding | undefined,
  ) {
    const scope = yield* readStructuredScope(transaction, unit, generationKey);
    yield* Effect.fromResult(
      validateCoreSearchStructuredPin(Option.getOrUndefined(scope)?.profileFingerprint, binding),
    );
    return scope;
  },
);

export type StructuredKeyKind = typeof STRUCTURED_KEY_KIND_NUMBER | typeof STRUCTURED_KEY_KIND_TERM;

export const distinctTexts = (values: readonly string[]): readonly string[] => [...new Set(values)];

/** A dictionary key split at its separator: the facet, and the value (term) or the unit (number). */
export const structuredKeyReference = (kind: StructuredKeyKind, key: string): StructuredKeyReference => {
  const at = key.indexOf(STRUCTURED_KEY_SEPARATOR);
  const facetKey = at === -1 ? key : key.slice(0, at);
  const rest = at === -1 ? '' : key.slice(at + STRUCTURED_KEY_SEPARATOR.length);
  return kind === STRUCTURED_KEY_KIND_TERM
    ? { facetKey, unitKey: '', valueKey: rest }
    : { facetKey, unitKey: rest, valueKey: '' };
};

/** Ids of the named dictionary keys the scope has allocated; a key without an id is absent. */
export const lookupStructuredKeys = Effect.fn('CoreSearchStructuredPersistence.lookupKeys')(
  function* lookupStructuredKeys(
    transaction: CoreTransaction,
    scope: StructuredSqlScope,
    kind: StructuredKeyKind,
    keys: readonly string[],
  ) {
    if (keys.length === 0) {
      return new Map<string, number>();
    }
    const rows = yield* executeStructured(
      transaction,
      structuredKeyLookupStatement(
        scope,
        kind,
        keys.map((key) => structuredKeyReference(kind, key)),
      ),
    ).pipe(Effect.flatMap(decodeKeyRows));
    return new Map(
      rows.map((row) => [
        kind === STRUCTURED_KEY_KIND_TERM
          ? structuredValueKey(row.facet_key, row.value_key)
          : structuredFacetUnitKey(row.facet_key, row.unit_key),
        row.key_id,
      ]),
    );
  },
);
