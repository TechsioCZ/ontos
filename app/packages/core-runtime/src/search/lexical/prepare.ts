import { Effect, Option, Result, Schema } from 'effect';

import { LexicalRequestSchema, MorphologyDictionary, MorphologyReadinessSchema } from './contracts.ts';
import { LexicalAnalyzerUnavailable } from './analyzer-unavailable.ts';
import { LexicalInvalid } from './invalid.ts';
import { LexicalTooComplex } from './too-complex.ts';
import { LexicalUnsupported } from './unsupported.ts';
import type {
  LexicalRequest,
  LexicalRequestInput,
  LexicalScope,
  LexiconRule,
  LexicalSlot,
  MorphologyIdentity,
} from './contracts.ts';
import { tokenizeLexicalText } from './text.ts';
import type { LexicalToken } from './text.ts';

export type LexicalEdge = Readonly<{
  end: number;
  start: number;
  tokens: readonly [LexicalToken, ...LexicalToken[]];
  via:
    | { readonly kind: 'original' }
    | { readonly kind: 'synonym'; readonly ruleRef: LexiconRule['ref']; readonly ruleRevision: string };
}>;

/** Produced by prepareLexicalQuery, not by accepting a client-supplied expansion plan. */
export interface PreparedLexicalQuery {
  readonly dictionaryIdentity: MorphologyIdentity | undefined;
  readonly edges: readonly LexicalEdge[];
  readonly request: LexicalRequest;
  readonly typoExceptions: ReadonlySet<string>;
}

export const sameLexicalScope = (left: LexicalScope, right: LexicalScope): boolean => {
  if (
    left.consumer !== right.consumer ||
    left.tenantId !== right.tenantId ||
    left.actualLanguage !== right.actualLanguage
  ) {
    return false;
  }
  if (left.consumer === 'commerce-search') {
    return right.consumer === 'commerce-search' && left.storefrontId === right.storefrontId;
  }
  return (
    right.consumer === 'ontos-search' &&
    left.legalEntityId === right.legalEntityId &&
    left.consumerScope === right.consumerScope
  );
};

export const sameMorphologyIdentity = (left: MorphologyIdentity, right: MorphologyIdentity): boolean =>
  left.analyzerId === right.analyzerId &&
  left.analyzerVersion === right.analyzerVersion &&
  left.dictionaryId === right.dictionaryId &&
  left.dictionaryVersion === right.dictionaryVersion;

export const requireLexicalDictionary = Effect.fn('CoreSearch.requireLexicalDictionary')(
  function* requireLexicalDictionary(prepared: PreparedLexicalQuery) {
    const expected = prepared.dictionaryIdentity;
    if (expected === undefined) {
      return yield* Effect.void;
    }
    const dictionary = Option.getOrUndefined(yield* Effect.serviceOption(MorphologyDictionary));
    if (dictionary === undefined) {
      return yield* new LexicalAnalyzerUnavailable({ code: 'missing-dictionary' });
    }
    const readiness = yield* Schema.decodeUnknownEffect(MorphologyReadinessSchema)(dictionary.readiness).pipe(
      Effect.mapError((cause) => new LexicalAnalyzerUnavailable({ cause, code: 'identity' })),
    );
    if (readiness.kind !== 'ready') {
      return yield* new LexicalAnalyzerUnavailable({ code: 'missing-dictionary' });
    }
    if (!sameMorphologyIdentity(expected, readiness.identity)) {
      return yield* new LexicalAnalyzerUnavailable({ code: 'identity' });
    }
    return yield* Effect.void;
  },
);

const phraseTokens = (
  text: string,
  code: Extract<LexicalInvalid['code'], 'slots' | 'rule'>,
): Result.Result<readonly [LexicalToken, ...LexicalToken[]], LexicalInvalid | LexicalTooComplex> => {
  const tokens = tokenizeLexicalText(text);
  const [first, ...rest] = tokens;
  if (first === undefined) {
    return Result.fail(new LexicalInvalid({ code }));
  }
  if (
    tokens.length > 8 ||
    tokens.some((token) => token.surface.length > 300 || (token.normalized.match(/./gsu)?.length ?? 0) > 128)
  ) {
    return Result.fail(new LexicalTooComplex({ code: 'tokens' }));
  }
  return Result.succeed([first, ...rest]);
};

const ruleDirections = (
  rule: LexiconRule,
): readonly { readonly source: string; readonly targets: readonly string[] }[] =>
  rule.kind === 'directed'
    ? [{ source: rule.from, targets: rule.to }]
    : rule.terms.map((source) => ({ source, targets: rule.terms.filter((term) => term !== source) }));

/** A rule consumes entire consecutive original slots, never an earlier rule's output. */
const sourceEnds = (
  originals: readonly (readonly (readonly LexicalToken[])[])[],
  start: number,
  source: readonly LexicalToken[],
): readonly number[] => {
  let frontier: readonly number[] = [0];
  const ends = new Set<number>();
  for (let slot = start; slot < originals.length && frontier.length > 0; slot += 1) {
    const next = new Set<number>();
    for (const offset of frontier) {
      for (const alternative of originals[slot] ?? []) {
        if (
          offset + alternative.length <= source.length &&
          alternative.every((token, index) => token.normalized === source[offset + index]?.normalized)
        ) {
          const end = offset + alternative.length;
          if (end === source.length) {
            ends.add(slot + 1);
          } else {
            next.add(end);
          }
        }
      }
    }
    frontier = [...next];
  }
  return [...ends];
};

const compileOriginalSlots = (slots: readonly LexicalSlot[]) =>
  Result.gen(function* compileOriginalSlotGraph() {
    if (new Set(slots.map(({ id }) => id)).size !== slots.length) {
      return yield* Result.fail(new LexicalInvalid({ code: 'slots' }));
    }
    const edges: LexicalEdge[] = [];
    const originals: (readonly (readonly LexicalToken[])[])[] = [];
    for (const [index, slot] of slots.entries()) {
      const alternatives: (readonly LexicalToken[])[] = [];
      for (const alternative of slot.alternatives) {
        const tokens = yield* phraseTokens(alternative.text, 'slots');
        if (alternative.kind === 'token' && tokens.length !== 1) {
          return yield* Result.fail(new LexicalInvalid({ code: 'slots' }));
        }
        alternatives.push(tokens);
        edges.push({ end: index + 1, start: index, tokens, via: { kind: 'original' } });
      }
      originals.push(alternatives);
    }
    return { edges, originals };
  });

/** Exact projection queries use the same validated original phrase/token edges. */
export const compileExactLexicalSlots = (slots: readonly LexicalSlot[]) =>
  compileOriginalSlots(slots).pipe(Result.map(({ originals }) => originals));

const compileSynonymEdges = (
  request: LexicalRequest,
  originals: readonly (readonly (readonly LexicalToken[])[])[],
  originalEdges: readonly LexicalEdge[],
) =>
  Result.gen(function* compileSynonymGraph() {
    const edges = [...originalEdges];
    const activeRules = request.rules.filter((rule) => rule.active && sameLexicalScope(rule.scope, request.scope));
    if (new Set(activeRules.map(({ ref }) => ref)).size !== activeRules.length) {
      return yield* Result.fail(new LexicalInvalid({ code: 'rule' }));
    }
    let directions = 0;
    for (const rule of activeRules) {
      for (const { source, targets } of ruleDirections(rule)) {
        const from = yield* phraseTokens(source, 'rule');
        if (!from.every(({ expandable }) => expandable)) {
          return yield* Result.fail(new LexicalInvalid({ code: 'rule' }));
        }
        for (const target of targets) {
          directions += 1;
          if (directions > 512) {
            return yield* Result.fail(new LexicalTooComplex({ code: 'expansions' }));
          }
          const to = yield* phraseTokens(target, 'rule');
          if (!to.every(({ expandable }) => expandable)) {
            return yield* Result.fail(new LexicalInvalid({ code: 'rule' }));
          }
          if (from.length === to.length && from.every((token, index) => token.normalized === to[index]?.normalized)) {
            return yield* Result.fail(new LexicalInvalid({ code: 'rule' }));
          }
          for (let start = 0; start < originals.length; start += 1) {
            for (const end of sourceEnds(originals, start, from)) {
              edges.push({
                end,
                start,
                tokens: to,
                via: { kind: 'synonym', ruleRef: rule.ref, ruleRevision: rule.revision },
              });
              if (edges.length > 512) {
                return yield* Result.fail(new LexicalTooComplex({ code: 'expansions' }));
              }
            }
          }
        }
      }
    }
    return edges;
  });

const compileLexicalQuery = (request: LexicalRequest) =>
  Result.gen(function* compileLexicalGraph() {
    const typoExceptions = new Set<string>();
    if (request.policy.typo.kind === 'enabled') {
      for (const exception of request.policy.typo.exceptions) {
        const tokens = yield* phraseTokens(exception, 'rule');
        if (tokens.length !== 1 || !tokens[0].expandable) {
          return yield* Result.fail(new LexicalInvalid({ code: 'rule' }));
        }
        typoExceptions.add(tokens[0].normalized);
      }
    }
    const { edges: originalEdges, originals } = yield* compileOriginalSlots(request.slots);
    const edges = request.policy.synonyms
      ? yield* compileSynonymEdges(request, originals, originalEdges)
      : originalEdges;
    return { edges, typoExceptions };
  });

export const prepareLexicalQuery = Effect.fn('CoreSearch.prepareLexicalQuery')(function* prepareLexicalQuery(
  input: LexicalRequestInput,
) {
  const request = yield* Schema.decodeUnknownEffect(LexicalRequestSchema)(input).pipe(
    Effect.mapError((cause) => new LexicalInvalid({ cause, code: 'request' })),
  );
  if (request.policy.morphology.kind === 'enabled' && request.scope.actualLanguage !== 'cs') {
    return yield* new LexicalUnsupported({ code: 'morphology-language' });
  }
  const dictionaryIdentity =
    request.policy.morphology.kind === 'enabled' ? request.policy.morphology.identity : undefined;
  const { edges, typoExceptions } = yield* Effect.fromResult(compileLexicalQuery(request));
  return { dictionaryIdentity, edges, request, typoExceptions } satisfies PreparedLexicalQuery;
});
