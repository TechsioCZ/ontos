import { Buffer } from 'node:buffer';

import { Effect, Schema } from 'effect';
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
    expect(pack.codec).toBe('brotli-base64');
    expect(pack.notice).toEqual(NOTICE);
    const read = yield* unpackCsLexicon(parseJson(jsonText(pack)), metadata);
    const lexicon = expectLoaded(read);
    const expected = expectLoaded(readCsLexicon(CS_LEXICON_DATA_V1));
    expect(lexicon.identity.dictionaryVersion).toBe(CS_LEXICON_DATA_V1.dataVersion);
    expect(lexicon.lookup('zidli')).toEqual(expected.lookup('zidli'));
  }),
);

it.effect('rejects a payload that is not brotli', () =>
  Effect.gen(function* rejectNotBrotli() {
    const { coverage } = yield* loadCsLexicon(CS_LEXICON_DATA_V1);
    const { metadata, pack } = packCsLexicon(CS_LEXICON_DATA_V1, coverage, NOTICE);
    const corrupt = { ...pack, payload: Buffer.from('not brotli').toString('base64') };
    expectUnreadable(yield* unpackCsLexicon(corrupt, metadata), 'data');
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
    expectUnreadable(yield* unpackCsLexicon({ ...pack, codec: 'gzip' }, metadata), 'data');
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
