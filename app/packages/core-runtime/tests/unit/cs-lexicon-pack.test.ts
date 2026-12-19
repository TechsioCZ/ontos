import { Effect, Schema } from 'effect';
import { Base64 } from 'effect/encoding';
import { expect, it } from 'effect-rstest';

import { CS_LEXICON_DATA_V1 } from '../../src/search/lexical/morphology/cs-data-v1.ts';
import { loadCsLexicon, readCsLexicon } from '../../src/search/lexical/morphology/cs-lexicon.ts';
import type { CsLexicon, CsLexiconRead } from '../../src/search/lexical/morphology/cs-lexicon.ts';
import { packCsLexicon } from '../../scripts/build-cs-morphology.mts';
import { unpackCsLexicon } from '../../src/search/lexical/morphology/cs-lexicon-pack.ts';

const NOTICE = ['Czech lexicon data reviewed for Commerce Search.', 'CC BY-SA 4.0.'];

const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));
const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

const expectLoaded = (read: CsLexiconRead): CsLexicon => {
  expect(read.kind).toBe('loaded');
  if (read.kind !== 'loaded') {
    throw new Error('Expected a loaded Czech lexicon');
  }
  return read.lexicon;
};

const expectUnreadable = (read: CsLexiconRead, code: string): void => {
  expect(read).toMatchObject({ code, kind: 'invalid' });
};

it.effect('reads a pack as unreadable data on a host without DecompressionStream', () =>
  Effect.gen(function* missingDecompressionStream() {
    const { coverage } = yield* loadCsLexicon(CS_LEXICON_DATA_V1);
    const { metadata, pack } = packCsLexicon(CS_LEXICON_DATA_V1, coverage, NOTICE);
    const result = yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const saved = globalThis.DecompressionStream;
        Reflect.deleteProperty(globalThis, 'DecompressionStream');
        return saved;
      }),
      () => unpackCsLexicon(pack, metadata),
      (saved) =>
        Effect.sync(() => {
          Reflect.defineProperty(globalThis, 'DecompressionStream', {
            configurable: true,
            value: saved,
            writable: true,
          });
        }),
    );
    expectUnreadable(result, 'data');
  }),
);

it.effect('packs and unpacks the lexicon data with matching metadata and lookup', () =>
  Effect.gen(function* roundTripPack() {
    const { coverage } = yield* loadCsLexicon(CS_LEXICON_DATA_V1);
    const { metadata, pack } = packCsLexicon(CS_LEXICON_DATA_V1, coverage, NOTICE);
    const { contentSha256, ...identity } = metadata;
    expect(identity).toEqual({
      coverage: 'seed',
      dataVersion: CS_LEXICON_DATA_V1.dataVersion,
      foldedForms: coverage.foldedForms,
      formatVersion: 1,
      lexemes: 9,
    });
    expect(contentSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(pack.codec).toBe('deflate-raw-base64');
    expect(pack.notice).toEqual(NOTICE);
    const read = yield* unpackCsLexicon(parseJson(jsonText(pack)), metadata);
    const lexicon = expectLoaded(read);
    const expected = expectLoaded(readCsLexicon(CS_LEXICON_DATA_V1));
    expect(lexicon.identity.dictionaryVersion).toBe(CS_LEXICON_DATA_V1.dataVersion);
    expect(lexicon.lookup('zidli')).toEqual(expected.lookup('zidli'));
  }),
);

it.effect('rejects a payload that is not raw deflate data', () =>
  Effect.gen(function* rejectNotRawDeflate() {
    const { coverage } = yield* loadCsLexicon(CS_LEXICON_DATA_V1);
    const { metadata, pack } = packCsLexicon(CS_LEXICON_DATA_V1, coverage, NOTICE);
    const corrupt = { ...pack, payload: Base64.encode(new Uint8Array([0xff, 0xff, 0xff, 0xff])) };
    expectUnreadable(yield* unpackCsLexicon(corrupt, metadata), 'data');
  }),
);

it.effect('rejects a payload that is not base64', () =>
  Effect.gen(function* rejectNotBase64() {
    const { coverage } = yield* loadCsLexicon(CS_LEXICON_DATA_V1);
    const { metadata, pack } = packCsLexicon(CS_LEXICON_DATA_V1, coverage, NOTICE);
    expectUnreadable(yield* unpackCsLexicon({ ...pack, payload: '%%%%' }, metadata), 'data');
  }),
);

it.effect('rejects a truncated payload', () =>
  Effect.gen(function* rejectTruncated() {
    const { coverage } = yield* loadCsLexicon(CS_LEXICON_DATA_V1);
    const { metadata, pack } = packCsLexicon(CS_LEXICON_DATA_V1, coverage, NOTICE);
    const truncated = pack.payload.slice(0, Math.floor(pack.payload.length / 8) * 4);
    expectUnreadable(yield* unpackCsLexicon({ ...pack, payload: truncated }, metadata), 'data');
  }),
);

it.effect('rejects a content digest mismatch', () =>
  Effect.gen(function* rejectDigestMismatch() {
    const { coverage } = yield* loadCsLexicon(CS_LEXICON_DATA_V1);
    const { metadata, pack } = packCsLexicon(CS_LEXICON_DATA_V1, coverage, NOTICE);
    expectUnreadable(yield* unpackCsLexicon(pack, { ...metadata, contentSha256: '0'.repeat(64) }), 'data');
  }),
);

it.effect('rejects metadata that disagrees with the data identity or counts', () =>
  Effect.gen(function* rejectMetadataMismatch() {
    const { coverage } = yield* loadCsLexicon(CS_LEXICON_DATA_V1);
    const { metadata, pack } = packCsLexicon(CS_LEXICON_DATA_V1, coverage, NOTICE);
    expectUnreadable(yield* unpackCsLexicon(pack, { ...metadata, dataVersion: '2026-12-05.00000000' }), 'data-version');
    expectUnreadable(yield* unpackCsLexicon(pack, { ...metadata, lexemes: metadata.lexemes + 1 }), 'data-version');
    expectUnreadable(
      yield* unpackCsLexicon(pack, { ...metadata, foldedForms: metadata.foldedForms + 1 }),
      'data-version',
    );
    expectUnreadable(yield* unpackCsLexicon(pack, { ...metadata, coverage: 'full' }), 'data-version');
  }),
);

it.effect('rejects a non-object or a pack with another codec', () =>
  Effect.gen(function* rejectForeignCodec() {
    const { coverage } = yield* loadCsLexicon(CS_LEXICON_DATA_V1);
    const { metadata, pack } = packCsLexicon(CS_LEXICON_DATA_V1, coverage, NOTICE);
    expectUnreadable(yield* unpackCsLexicon(null, metadata), 'data');
    expectUnreadable(yield* unpackCsLexicon({}, metadata), 'data');
    expectUnreadable(yield* unpackCsLexicon({ ...pack, codec: 'brotli-base64' }, metadata), 'data');
  }),
);

it.effect('rejects edited data whose internal content digest no longer matches its version', () =>
  Effect.gen(function* rejectEditedData() {
    const { coverage } = yield* loadCsLexicon(CS_LEXICON_DATA_V1);
    const edited = { ...CS_LEXICON_DATA_V1, forms: CS_LEXICON_DATA_V1.forms.replace('0zidle', '0zidla') };
    const { metadata, pack } = packCsLexicon(edited, coverage, []);
    expectUnreadable(yield* unpackCsLexicon(pack, metadata), 'data-version');
  }),
);
