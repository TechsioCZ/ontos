import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  decodeSymmyGtinCandidate,
  encodeSymmyGtinCandidate,
  SymmyGtinCandidateJsonSchema,
} from '../../shared/domain/symmy-gtin-candidate.ts';

const retained = Schema.Struct({ candidateJson: SymmyGtinCandidateJsonSchema });

describe('lossless JSONB-safe GTIN candidates', () => {
  it.effect('round-trips every UTF-16 code unit without putting NUL or lone surrogates in retained JSON strings', () =>
    Effect.gen(function* roundtripCandidate() {
      for (const code of [
        '4006381333931',
        '1234567',
        '\u0000',
        'a\u0000b',
        '\uD800',
        '\uDFFF',
        '\uD800\uDFFF',
        '\uD800'.repeat(64),
      ]) {
        const candidateJson = yield* encodeSymmyGtinCandidate(code);
        expect(Schema.is(SymmyGtinCandidateJsonSchema)(candidateJson)).toBe(true);
        expect(candidateJson.includes('\u0000')).toBe(false);
        const saved = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(retained))(
          yield* Schema.encodeEffect(Schema.fromJsonString(retained))({ candidateJson }),
        );
        const decoded = yield* decodeSymmyGtinCandidate(saved.candidateJson);
        expect(decoded).toBe(code);
        expect(yield* encodeSymmyGtinCandidate(decoded)).toBe(candidateJson);
      }
      expect(yield* encodeSymmyGtinCandidate('\uD800')).toBe(String.raw`"\ud800"`);
      expect(yield* encodeSymmyGtinCandidate('\u0000')).toBe(String.raw`"\u0000"`);
    }),
  );

  it('accepts only canonical bounded JSON-string text, never a raw candidate or alternative spelling', () => {
    for (const text of [
      '4006381333931',
      'null',
      '{}',
      '""',
      `"${'1'.repeat(65)}"`,
      String.raw`"\u0031"`,
      '"\uD800"',
      '"\u0000"',
    ]) {
      expect(Schema.is(SymmyGtinCandidateJsonSchema)(text)).toBe(false);
    }
  });

  it.effect('retains SchemaError and its ParseIssue in the typed producer and consumer error channels', () =>
    Effect.gen(function* typedCodecFailures() {
      const encodeError = yield* encodeSymmyGtinCandidate('').pipe(Effect.flip);
      const decodeError = yield* decodeSymmyGtinCandidate('null').pipe(Effect.flip);
      expect(Schema.isSchemaError(encodeError)).toBe(true);
      expect(Schema.isSchemaError(decodeError)).toBe(true);
      expect(encodeError.issue).toBeDefined();
      expect(decodeError.issue).toBeDefined();
    }),
  );
});
