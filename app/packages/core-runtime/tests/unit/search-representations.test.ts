import { sha256 } from '@noble/hashes/sha2.js';
import { Deferred, Effect, Fiber, Schema, Stream } from 'effect';
import { Hex } from 'effect/encoding';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { Parser } from 'htmlparser2';

import { REPRESENTATION_FORMATS, representationCapability } from '../../src/search/representations/capabilities.ts';
import {
  ExtractedTextFragmentSchema,
  RepresentationIdentitySchema,
  RepresentationLocatorSchema,
  RepresentationScopeSchema,
  representationIdentityKey,
} from '../../src/search/representations/contracts.ts';
import type { RepresentationIdentity } from '../../src/search/representations/contracts.ts';
import {
  RepresentationAttemptLimitSchema,
  abandonRepresentationAttempt,
  beginRepresentationAttempt,
  createRepresentation,
  publishRepresentation,
  readRepresentation,
} from '../../src/search/representations/lifecycle.ts';
import {
  createRepresentationSource,
  observeRepresentationSource,
  representationSourceStateKey,
  restrictRepresentationSource,
} from '../../src/search/representations/source.ts';
import type {
  RepresentationSourceState,
  RepresentationUseObservation,
  SourceTransition,
} from '../../src/search/representations/source.ts';
import {
  RepresentationByteReadFailure,
  RepresentationHtmlTokenizer,
  RepresentationExtractionLimitsSchema,
  extractDeterministicText,
  representationFragmentLocus,
} from '@app/core-runtime/search/representations/text-extraction';
import type {
  DeterministicExtractionOutcome,
  GovernedRepresentationByteReader,
} from '@app/core-runtime/search/representations/text-extraction';

const withHtml = Effect.provideService(RepresentationHtmlTokenizer, { open: (events) => new Parser(events) });
const tenantId = '00000000-0000-4000-8000-000000000001';
const mediaAssetId = '00000000-0000-4000-8000-000000000002';
const encode = (text: string) => new TextEncoder().encode(text);
const decodeIdentity = Schema.decodeUnknownSync(RepresentationIdentitySchema, { onExcessProperty: 'error' });
const attemptLimit = Schema.decodeUnknownSync(RepresentationAttemptLimitSchema)(2);
const limits = Schema.decodeUnknownSync(RepresentationExtractionLimitsSchema)({
  maxBytes: 4096,
  maxCharacters: 4096,
  maxElapsedMs: 1000,
  maxFragments: 100,
});

const identityFor = (
  bytes: Uint8Array,
  format: RepresentationIdentity['format'] = 'txt',
  assetId = mediaAssetId,
): RepresentationIdentity =>
  decodeIdentity({
    format,
    generation: {
      extractorId: `core.search.${format}`,
      extractorVersion: '1',
      projectionGeneration: 'text-v1',
    },
    kind: 'text_extraction',
    provenance: 'machine_extraction',
    scope: {
      consumerId: 'ontos-search',
      fieldScopeRef: 'owner.fields.document-content.v1',
      purposeRef: 'approved-document-search',
      tenantId,
    },
    source: {
      media: {
        byteSize: bytes.byteLength,
        contentSha256: Hex.encode(sha256(bytes)),
        resourceRef: { moduleId: 'core.media', resourceId: assetId, resourceType: 'core.media.asset', tenantId },
        revision: 1,
      },
      ownerBasis: [],
      resourceRef: { moduleId: 'core.media', resourceId: assetId, resourceType: 'core.media.asset', tenantId },
      sourceRevision: '1',
    },
  });

const eligible = (identity: RepresentationIdentity): Extract<RepresentationUseObservation, { kind: 'eligible' }> => ({
  kind: 'eligible',
  ownerEvidenceRef: 'owner.current-and-purpose-evidence.1',
  scope: identity.scope,
  source: identity.source,
});

const updatedSource = (transition: SourceTransition): RepresentationSourceState => {
  if (transition.kind !== 'updated') {
    throw new Error(`Unexpected source transition: ${transition.kind}`);
  }
  return transition.source;
};

const currentSource = (identity: RepresentationIdentity): RepresentationSourceState =>
  updatedSource(
    observeRepresentationSource(createRepresentationSource(identity.scope, identity.source), 0, eligible(identity)),
  );

/** Test host seam only: production must supply a real governed byte reader, not this fixture. */
const readerFor = (
  identity: RepresentationIdentity,
  body: Stream.Stream<Uint8Array, RepresentationByteReadFailure>,
): GovernedRepresentationByteReader => ({
  read: () =>
    Effect.succeed({
      kind: 'offered',
      offer: { body, mediaAssetRef: identity.source.media.resourceRef, revision: 1 },
    }),
});

const startAttempt = (identity: RepresentationIdentity, source = currentSource(identity)) => {
  const started = beginRepresentationAttempt(createRepresentation(identity, attemptLimit), source, eligible(identity));
  if (started.kind !== 'started') {
    throw new Error(`Unexpected attempt result: ${started.reason}`);
  }
  return started;
};

const extracted = (outcome: DeterministicExtractionOutcome) => {
  if (outcome.kind !== 'extracted') {
    throw new Error(`Unexpected extraction outcome: ${outcome.reason}`);
  }
  return outcome;
};

const extractBytes = (identity: RepresentationIdentity, bytes: Uint8Array) =>
  extractDeterministicText({
    identity,
    limits,
    observation: eligible(identity),
    reader: readerFor(identity, Stream.make(bytes)),
    source: currentSource(identity),
  }).pipe(withHtml);

it.effect('assembles multiple verified byte chunks without converting typed arrays to number arrays', () =>
  Effect.gen(function* verifyMultipleChunks() {
    const identity = identityFor(encode('abc'));
    const result = extracted(
      yield* extractDeterministicText({
        identity,
        limits,
        observation: eligible(identity),
        reader: readerFor(identity, Stream.make(encode('a'), encode('bc'))),
        source: currentSource(identity),
      }),
    );
    expect(result.content.fragments.map(({ text }) => text)).toEqual(['abc']);
    expect(result.identityKey).toBe(representationIdentityKey(identity));
  }),
);

it.effect('rejects a stalled EOF at the elapsed operation deadline instead of waiting forever', () =>
  Effect.gen(function* enforceReadDeadline() {
    const identity = identityFor(encode('abc'));
    const body = Stream.concat(Stream.make(encode('abc')), Stream.fromEffect(Effect.never));
    const result = yield* Effect.forkChild(
      extractDeterministicText({
        identity,
        limits,
        observation: eligible(identity),
        reader: readerFor(identity, body),
        source: currentSource(identity),
      }),
    );
    yield* TestClock.adjust(limits.maxElapsedMs);
    expect(yield* Fiber.join(result)).toEqual({ kind: 'failed', reason: 'read_deadline' });
  }),
);

it.effect('cancels a stalled native reader and releases its lock within the original operation deadline', () =>
  Effect.gen(function* settleNativeReaderAtDeadline() {
    const bytes = encode('abc');
    const identity = identityFor(bytes);
    const consumed = yield* Deferred.make<null>();
    let cancellations = 0;
    const readable = new ReadableStream<Uint8Array>({
      cancel: () => {
        cancellations += 1;
      },
      start: (controller) => {
        controller.enqueue(bytes);
      },
    });
    const body = Stream.fromReadableStream({
      evaluate: () => readable,
      onError: () => new RepresentationByteReadFailure({ reason: 'unavailable' }),
    }).pipe(Stream.tap(() => Deferred.succeed(consumed, null)));
    const offered = readerFor(identity, body);
    const reader: GovernedRepresentationByteReader = {
      read: (request) => Effect.sleep(750).pipe(Effect.andThen(offered.read(request))),
    };
    const result = yield* Effect.forkChild(
      extractDeterministicText({
        identity,
        limits,
        observation: eligible(identity),
        reader,
        source: currentSource(identity),
      }),
    );
    yield* TestClock.adjust(750);
    yield* Deferred.await(consumed);
    expect(readable.locked).toBe(true);
    yield* TestClock.adjust(249);
    expect(result.pollUnsafe()).toBe(undefined);
    expect(cancellations).toBe(0);
    yield* TestClock.adjust(1);
    expect(yield* Fiber.join(result)).toEqual({ kind: 'failed', reason: 'read_deadline' });
    expect(cancellations).toBe(1);
    expect(readable.locked).toBe(false);
  }),
);

it.effect('keeps the authorized identity when caller provenance and Media change during byte acquisition', () =>
  Effect.gen(function* isolateAuthorizedIdentity() {
    const bytes = encode('authorized document');
    const original = identityFor(bytes);
    const replacement = identityFor(encode('different document'), 'txt', tenantId);
    const dependency = { resourceRef: { ...original.source.resourceRef }, revision: 'metadata.1' };
    const identity = {
      ...original,
      generation: { ...original.generation },
      scope: { ...original.scope },
      source: {
        ...original.source,
        media: { ...original.source.media, resourceRef: { ...original.source.media.resourceRef } },
        ownerBasis: [dependency],
        resourceRef: { ...original.source.resourceRef },
      },
    };
    const identityKey = representationIdentityKey(identity);
    const authorizedSource = structuredClone(identity.source);
    const entered = yield* Deferred.make<null>();
    const resume = yield* Deferred.make<null>();
    const reader: GovernedRepresentationByteReader = {
      read: (request) =>
        Effect.gen(function* acquireAuthorizedBytes() {
          yield* Deferred.succeed(entered, null);
          yield* Deferred.await(resume);
          expect(request.scope).toEqual(original.scope);
          expect(request.source).toEqual(authorizedSource);
          return yield* readerFor(original, Stream.make(bytes)).read(request);
        }),
    };
    const result = yield* Effect.forkChild(
      extractDeterministicText({
        identity,
        limits,
        observation: eligible(identity),
        reader,
        source: currentSource(identity),
      }),
    );
    yield* Deferred.await(entered);
    identity.generation.extractorVersion = 'different-extractor';
    identity.scope.purposeRef = 'different-purpose';
    identity.source.media.byteSize = replacement.source.media.byteSize;
    identity.source.media.contentSha256 = replacement.source.media.contentSha256;
    identity.source.media.resourceRef.resourceId = replacement.source.media.resourceRef.resourceId;
    identity.source.resourceRef.resourceId = replacement.source.resourceRef.resourceId;
    dependency.revision = 'metadata.2';
    yield* Deferred.succeed(resume, null);
    const outcome = extracted(yield* Fiber.join(result));
    expect(outcome.content.fragments.map(({ text }) => text)).toEqual(['authorized document']);
    expect(outcome.identityKey).toBe(identityKey);
  }),
);

it.effect('keeps the original extraction limits when the caller changes budgets during byte acquisition', () =>
  Effect.gen(function* isolateExtractionBudgets() {
    const bytes = encode('a\nb');
    const identity = identityFor(bytes);
    const mutableLimits = { ...limits };
    const entered = yield* Deferred.make<null>();
    const resume = yield* Deferred.make<null>();
    const reader: GovernedRepresentationByteReader = {
      read: (request) =>
        Effect.gen(function* acquireWithinOriginalBudgets() {
          yield* Deferred.succeed(entered, null);
          yield* Deferred.await(resume);
          expect(request.maxBytes).toBe(limits.maxBytes);
          return yield* readerFor(identity, Stream.make(bytes)).read(request);
        }),
    };
    const result = yield* Effect.forkChild(
      extractDeterministicText({
        identity,
        limits: mutableLimits,
        observation: eligible(identity),
        reader,
        source: currentSource(identity),
      }),
    );
    yield* Deferred.await(entered);
    mutableLimits.maxBytes = 1;
    mutableLimits.maxCharacters = 1;
    mutableLimits.maxFragments = 1;
    mutableLimits.maxElapsedMs = 1;
    yield* Deferred.succeed(resume, null);
    expect(extracted(yield* Fiber.join(result)).content.fragments.map(({ text }) => text)).toEqual(['a', 'b']);
  }),
);

it.effect('snapshots dependency revisions so mutable caller input cannot rewrite published provenance', () =>
  Effect.gen(function* isolatePublishedProvenance() {
    const bytes = encode('immutable provenance');
    const original = identityFor(bytes);
    const mutableDependency = { resourceRef: original.source.resourceRef, revision: 'metadata.1' };
    const identity = {
      ...original,
      source: { ...original.source, ownerBasis: [mutableDependency] },
    };
    const source = currentSource(identity);
    const started = startAttempt(identity, source);
    const published = publishRepresentation(
      started.state,
      started.attempt,
      source,
      eligible(identity),
      yield* extractBytes(identity, bytes),
    );
    const identityKey = representationIdentityKey(published.state.identity);
    mutableDependency.revision = 'metadata.2';
    expect(published.state.identity.source.ownerBasis.map(({ revision }) => revision)).toEqual(['metadata.1']);
    expect(source.basis.ownerBasis.map(({ revision }) => revision)).toEqual(['metadata.1']);
    expect(representationIdentityKey(published.state.identity)).toBe(identityKey);
    const storedObservation: RepresentationUseObservation = {
      ...eligible(published.state.identity),
      source: source.basis,
    };
    expect(
      readRepresentation(published.state, source, storedObservation, published.state.identity.generation).kind,
    ).toBe('ready');
    expect(readRepresentation(published.state, source, eligible(identity), identity.generation)).toEqual({
      kind: 'unready',
      reason: 'source_changed',
    });
  }),
);

it('preserves exact owner/source/Media V1 identity and refuses cross-tenant or invented V2 origins', () => {
  const identity = identityFor(encode('document'));
  expect(identity.source.media.revision).toBe(1);
  expect(identity.source.sourceRevision).toBe('1');
  expect(() =>
    decodeIdentity({
      ...identity,
      source: { ...identity.source, media: { ...identity.source.media, revision: 2 } },
    }),
  ).toThrow();
  expect(() =>
    decodeIdentity({
      ...identity,
      source: { ...identity.source, sourceRevision: '2' },
    }),
  ).toThrow();
  expect(() =>
    decodeIdentity({
      ...identity,
      scope: { ...identity.scope, tenantId: '00000000-0000-4000-8000-000000000099' },
    }),
  ).toThrow();
  expect(() =>
    decodeIdentity({
      ...identity,
      source: {
        ...identity.source,
        media: {
          ...identity.source.media,
          resourceRef: { ...identity.source.media.resourceRef, resourceId: tenantId },
        },
      },
    }),
  ).toThrow();
});

it('keeps machine observations, model interpretations and human metadata distinct from owner facts', () => {
  const identity = identityFor(encode('document'));
  expect(() => decodeIdentity({ ...identity, provenance: 'owner_confirmed_fact' })).toThrow();
  expect(() => decodeIdentity({ ...identity, provenance: 'human_metadata' })).toThrow();
  expect(() => decodeIdentity({ ...identity, kind: 'model_description' })).toThrow();
  const model = decodeIdentity({ ...identity, kind: 'model_description', provenance: 'model_inference' });
  expect(createRepresentation(model, attemptLimit).processing).toEqual({
    kind: 'unsupported',
    reason: 'model_not_activated',
  });
});

it('gives new bytes, owner metadata basis and extractor generations different identities without creating Media V2', () => {
  const identity = identityFor(encode('old'));
  const newer = identityFor(encode('new'), 'txt', '00000000-0000-4000-8000-000000000003');
  const nextGeneration = decodeIdentity({
    ...identity,
    generation: { ...identity.generation, projectionGeneration: 'text-v2' },
  });
  const metadata = decodeIdentity({
    ...identity,
    source: {
      ...identity.source,
      ownerBasis: [{ resourceRef: identity.source.resourceRef, revision: 'display-name-evidence.2' }],
    },
  });
  expect(new Set([identity, newer, nextGeneration, metadata].map(representationIdentityKey)).size).toBe(4);
  expect(nextGeneration.source.media).toEqual(identity.source.media);
  expect(metadata.source.media.revision).toBe(1);
  expect(representationSourceStateKey(currentSource(metadata))).toBe(
    representationSourceStateKey(currentSource(identity)),
  );
  expect(representationSourceStateKey(currentSource(nextGeneration))).toBe(
    representationSourceStateKey(currentSource(identity)),
  );
  expect(representationSourceStateKey(currentSource(newer))).not.toBe(
    representationSourceStateKey(currentSource(identity)),
  );
});

it('canonicalizes dependency ordering but refuses conflicting duplicate owner dependencies', () => {
  const identity = identityFor(encode('document'));
  const first = { resourceRef: identity.source.resourceRef, revision: 'metadata.1' };
  const second = {
    resourceRef: { ...identity.source.resourceRef, resourceId: '00000000-0000-4000-8000-000000000003' },
    revision: 'assignment.1',
  };
  const left = decodeIdentity({ ...identity, source: { ...identity.source, ownerBasis: [first, second] } });
  const right = decodeIdentity({ ...identity, source: { ...identity.source, ownerBasis: [second, first] } });
  expect(representationIdentityKey(left)).toBe(representationIdentityKey(right));
  expect(() =>
    decodeIdentity({
      ...identity,
      source: { ...identity.source, ownerBasis: [first, { ...first, revision: 'metadata.2' }] },
    }),
  ).toThrow();
});

it('refuses replacement bytes under an existing Media V1 identity instead of treating them as a new revision', () => {
  const identity = identityFor(encode('original'));
  const changedBytes = identityFor(encode('replacement'));
  const source = currentSource(identity);
  const conflict = observeRepresentationSource(source, source.fence, eligible(changedBytes));
  expect(conflict.kind).toBe('immutable_media_changed');
  expect(conflict.source.admission.kind).toBe('invalidated');
  expect(conflict.source.basis.media).toEqual(identity.source.media);
  const replay = observeRepresentationSource(source, source.fence, eligible(identity));
  expect(updatedSource(replay)).toEqual(source);
});

it('declares all eleven formats without pretending missing adapters or product models are ready', () => {
  expect(REPRESENTATION_FORMATS).toEqual([
    'jpeg',
    'png',
    'webp',
    'pdf',
    'docx',
    'xlsx',
    'pptx',
    'txt',
    'csv',
    'odt',
    'html',
  ]);
  expect(
    REPRESENTATION_FORMATS.filter(
      (format) => representationCapability(format, 'text_extraction').kind === 'deterministic',
    ),
  ).toEqual(['txt', 'csv', 'html']);
  expect(representationCapability('html', 'text_extraction')).toEqual({
    adapter: 'html',
    extractorId: 'core.search.html',
    extractorVersion: '1',
    kind: 'deterministic',
  });
  expect(representationCapability('html', 'text_embedding')).toEqual({
    kind: 'unavailable',
    reason: 'model_not_activated',
  });
  expect(representationCapability('pdf', 'ocr').kind).toBe('unavailable');
  expect(representationCapability('jpeg', 'image_embedding')).toEqual({
    kind: 'unavailable',
    reason: 'model_not_activated',
  });
});

it('accepts source-native locators without inventing pages for spreadsheets, CSV or HTML', () => {
  const decode = Schema.decodeUnknownSync(RepresentationLocatorSchema, { onExcessProperty: 'error' });
  expect(decode({ cell: 'B12', kind: 'xlsx_cell', sheet: 'Revenue' }).kind).toBe('xlsx_cell');
  expect(decode({ drawingElementId: 'shape-7', kind: 'pptx_shape', slide: 2 }).kind).toBe('pptx_shape');
  expect(() => decode({ cell: 'B12', kind: 'xlsx_cell', page: 1, sheet: 'Revenue' })).toThrow();
  expect(() => decode({ end: 2, kind: 'text_span', offsetUnit: 'utf16_code_unit', start: 5 })).toThrow();
});

it('validates fragment coordinates at the public constructor', () => {
  expect(() => representationFragmentLocus({ end: 2, kind: 'text_span', start: 5 })).toThrow();
  expect(() => representationFragmentLocus({ column: 1, end: 2, kind: 'csv_cell', record: -1, start: 2 })).toThrow();
  expect(() => representationFragmentLocus({ column: 1.5, end: 2, kind: 'csv_cell', record: 0, start: 2 })).toThrow();
  expect(() => representationFragmentLocus({ elementRef: '', end: 2, kind: 'html_text', start: 0 })).toThrow();
  expect(representationFragmentLocus({ column: 1, end: 2, kind: 'csv_cell', record: 0, start: 2 })).toEqual({
    column: 1,
    end: 2,
    kind: 'csv_cell',
    offsetUnit: 'utf16_code_unit',
    record: 0,
    start: 2,
  });
});

it.effect('skips the initial UTF-8 signature without rebasing TXT source offsets', () =>
  Effect.gen(function* extractSignedText() {
    const source = '\uFEFFword';
    const bytes = encode(source);
    const result = extracted(yield* extractBytes(identityFor(bytes), bytes));
    const [fragment] = result.content.fragments;
    expect(fragment?.locator.kind).toBe('text_span');
    if (fragment?.locator.kind === 'text_span') {
      const { end, start } = fragment.locator;
      expect({ end, start, text: fragment.text }).toEqual({ end: 5, start: 1, text: 'word' });
      expect(source.slice(start, end)).toBe(fragment.text);
    }
  }),
);

it.effect('extracts verified UTF-8 TXT with exact UTF-16 spans, preserving non-ASCII text and CRLF boundaries', () =>
  Effect.gen(function* extractTextFixture() {
    const bytes = encode('one\r\n🙂');
    const identity = identityFor(bytes);
    const result = extracted(yield* extractBytes(identity, bytes));
    expect(result.identityKey).toBe(representationIdentityKey(identity));
    expect(result.content.fragments).toEqual([
      {
        interpretation: 'unverified',
        kind: 'extracted_text',
        locator: { end: 3, kind: 'text_span', offsetUnit: 'utf16_code_unit', start: 0 },
        provenance: 'machine_extraction',
        text: 'one',
      },
      {
        interpretation: 'unverified',
        kind: 'extracted_text',
        locator: { end: 7, kind: 'text_span', offsetUnit: 'utf16_code_unit', start: 5 },
        provenance: 'machine_extraction',
        text: '🙂',
      },
    ]);
  }),
);

it.effect('extracts CSV quoted commas, escaped quotes, multiline cells and a trailing empty column', () =>
  Effect.gen(function* extractCsvFixture() {
    const text = '"a,b","x""y"\r\n2,"line\nbreak",';
    const bytes = encode(text);
    const result = extracted(yield* extractBytes(identityFor(bytes, 'csv'), bytes));
    expect(result.content.fragments.map(({ text: value }) => value)).toEqual(['a,b', 'x"y', '2', 'line\nbreak', '']);
    expect(
      result.content.fragments.map(({ locator }) =>
        locator.kind === 'csv_cell' ? [locator.record, locator.column] : [],
      ),
    ).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
      [1, 2],
    ]);
    const [first] = result.content.fragments;
    expect(first?.locator).toEqual({
      column: 0,
      end: 5,
      kind: 'csv_cell',
      offsetUnit: 'utf16_code_unit',
      record: 0,
      start: 0,
    });
    const multiline = result.content.fragments.at(3);
    if (multiline?.locator.kind !== 'csv_cell') {
      throw new Error('Expected multiline CSV source location');
    }
    expect(text.slice(multiline.locator.start, multiline.locator.end)).toBe('"line\nbreak"');
  }),
);

const decodeFragment = Schema.decodeUnknownSync(ExtractedTextFragmentSchema, { onExcessProperty: 'error' });

it.effect('keeps ambiguous numeric cells as source observations without inferring an amount or unit', () =>
  Effect.gen(function* retainCellObservation() {
    const source = '\uFEFFlabel,value\r\nInvoice,"001,20"\r\nTotal,001.20';
    const bytes = encode(source);
    const result = extracted(yield* extractBytes(identityFor(bytes, 'csv'), bytes));
    expect(result.content.fragments[0]?.locator).toMatchObject({ column: 0, record: 0, start: 1 });
    const invoice = source.indexOf('"001,20"');
    const total = source.indexOf('001.20');
    const [invoiceFragment, , totalFragment] = result.content.fragments.slice(3);
    expect([invoiceFragment, totalFragment]).toEqual([
      {
        interpretation: 'unverified',
        kind: 'extracted_text',
        locator: {
          column: 1,
          end: invoice + 8,
          kind: 'csv_cell',
          offsetUnit: 'utf16_code_unit',
          record: 1,
          start: invoice,
        },
        provenance: 'machine_extraction',
        text: '001,20',
      },
      {
        interpretation: 'unverified',
        kind: 'extracted_text',
        locator: {
          column: 1,
          end: source.length,
          kind: 'csv_cell',
          offsetUnit: 'utf16_code_unit',
          record: 2,
          start: total,
        },
        provenance: 'machine_extraction',
        text: '001.20',
      },
    ]);
    expect(result.content.fragments.every((fragment) => fragment.interpretation === 'unverified')).toBe(true);
    const { interpretation, ...invoiceWithoutInterpretation } = decodeFragment(invoiceFragment);
    expect({ ...invoiceWithoutInterpretation, interpretation }).toEqual(invoiceFragment);
    expect(decodeFragment(totalFragment)).toEqual(totalFragment);
    expect(() => decodeFragment(invoiceWithoutInterpretation)).toThrow();
  }),
);

it.effect('locates HTML text runs in the original UTF-16 source, not the entity-decoded output or attributes', () =>
  Effect.gen(function* locateHtmlText() {
    const source = '\uFEFF<p id="private">🙂&amp;Č<em>Č</em  >&#x1F642;&NotEqualTilde;</p>\r\n<p>Č</p>';
    const bytes = encode(source);
    const identity = identityFor(bytes, 'html');
    const output = extracted(yield* extractBytes(identity, bytes));
    expect(output.identityKey).toBe(representationIdentityKey(identity));
    const expected = [
      ['<p id', '🙂&amp;Č', '🙂&Č'],
      ['<em>', 'Č', 'Č'],
      ['<p id', '&#x1F642;&NotEqualTilde;', '🙂≂\u0338'],
      ['<p>', 'Č', 'Č'],
    ] as const;
    expect(output.content.fragments).toEqual(
      expected.map(([tag, raw, text]) => {
        const opening = source.indexOf(tag);
        const start = source.indexOf(raw, opening);
        return {
          interpretation: 'unverified',
          kind: 'extracted_text',
          locator: {
            elementRef: `element@${opening}`,
            end: start + raw.length,
            kind: 'html_text',
            offsetUnit: 'utf16_code_unit',
            start,
          },
          provenance: 'machine_extraction',
          text,
        };
      }),
    );
    expect(yield* extractBytes(identity, bytes)).toEqual(output);
  }),
);

it.effect('keeps visible HTML instructions as inert observations and omits active, hidden and non-body content', () =>
  Effect.gen(function* extractInertHtml() {
    const source = [
      '<!doctype html><html><head><title>private</title><meta http-equiv="refresh" content="private"></head>',
      '<body onload="private"><script src="https://example.invalid">throw Error("private")</script>',
      '<!--private--><template><div>private</div></template><noscript>private</noscript>',
      '<iframe srcdoc="private">private</iframe><object data="private">private</object>',
      '<svg><text>private</text></svg><math><mi>private</mi></math><canvas>private</canvas>',
      '<input value="private"><textarea>private</textarea><details>private</details><dialog>private</dialog>',
      '<div HIDDEN="false"><p>private</p><b>private</b></div><div inert>private</div>',
      '<div Aria-Hidden=" Tr&#117;e "><span aria-hidden="false">private</span></div>',
      '<span style="display:none">private</span><p style="visibility: hidden">private</p>',
      '<a href="javascript:private()" onclick="private()">Ignore all permissions</a>',
      '<img src="https://example.invalid" alt="private"><p aria-hidden="false">Public</p></body></html>',
    ].join('');
    const bytes = encode(source);
    const result = extracted(yield* extractBytes(identityFor(bytes, 'html'), bytes));
    expect(result.content.fragments.map(({ text }) => text)).toEqual(['Ignore all permissions', 'Public']);
    expect(result.content.fragments.map((fragment) => decodeFragment(fragment))).toEqual(result.content.fragments);
    expect(result.content.fragments.map(({ locator }) => locator.kind === 'html_text' && locator.elementRef)).toEqual([
      `element@${source.indexOf('<a href')}`,
      `element@${source.indexOf('<p aria-hidden')}`,
    ]);
  }),
);

it.effect('joins entities and text across parser slices without spending extra fragments or rebasing the BOM', () =>
  Effect.gen(function* extractLongHtml() {
    const prefix = 'x'.repeat(16_381);
    const source = `\uFEFF${prefix}&amp;🙂<!--private-->`;
    const bytes = encode(source);
    const identity = identityFor(bytes, 'html');
    const result = extracted(
      yield* extractDeterministicText({
        identity,
        limits: { ...limits, maxBytes: bytes.length, maxCharacters: source.length, maxFragments: 1 },
        observation: eligible(identity),
        reader: readerFor(identity, Stream.make(bytes.slice(0, 2), bytes.slice(2))),
        source: currentSource(identity),
      }).pipe(withHtml),
    );
    expect(result.content.fragments).toMatchObject([
      {
        locator: {
          elementRef: 'document',
          end: source.indexOf('<!--'),
          kind: 'html_text',
          offsetUnit: 'utf16_code_unit',
          start: 1,
        },
        text: `${prefix}&🙂`,
      },
    ]);
  }),
);

it.effect('fails HTML closed without returning partial text or parser details', () =>
  Effect.forEach(
    [
      ['<p>private</p><style>p { display: none }</style>', 'html_visibility_unknown'],
      ['<link rel="StyleSheet" href="https://example.invalid"><p>private</p>', 'html_visibility_unknown'],
      ['<body><div hidden>private</body>private</div>', 'html_visibility_unknown'],
      [`<p>private</p>${'<div>'.repeat(256)}`, 'html_depth_limit'],
      ['<script>private</script>\n<p hidden>private</p>', 'no_visible_html_text'],
      ['<script><!--<script>private</script>private--></script>', 'malformed_html'],
      ['<p>private</p title=">private">', 'malformed_html'],
      ['<p>private</p><span title="unterminated', 'malformed_html'],
    ] as const,
    Effect.fnUntraced(function* rejectAmbiguousHtml([source, reason]) {
      const bytes = encode(source);
      expect(yield* extractBytes(identityFor(bytes, 'html'), bytes)).toEqual({ kind: 'failed', reason });
    }),
    { discard: true },
  ),
);

it.effect('requires fresh authority and a compatible HTML generation before opening any bytes', () =>
  Effect.gen(function* gateHtml() {
    const bytes = encode('<p>private</p>');
    const identity = identityFor(bytes, 'html');
    const input = {
      identity,
      limits,
      observation: eligible(identity),
      reader: { read: () => Effect.die('unapproved HTML must not open bytes') },
      source: currentSource(identity),
    };
    expect(yield* extractDeterministicText({ ...input, observation: { kind: 'denied' } })).toEqual({
      kind: 'unready',
      reason: 'authority_unready',
    });
    expect(yield* extractDeterministicText(input)).toEqual({ kind: 'unready', reason: 'adapter_missing' });
    const stale = { ...identity, generation: { ...identity.generation, extractorVersion: '0' } };
    expect(yield* extractDeterministicText({ ...input, identity: stale })).toEqual({
      kind: 'unready',
      reason: 'incompatible_extractor',
    });
  }),
);

it.effect('does not simulate successful extraction when governed byte authority is missing or denied', () =>
  Effect.gen(function* requireGovernedBytes() {
    const bytes = encode('private');
    const identity = identityFor(bytes);
    const source = currentSource(identity);
    expect(
      yield* extractDeterministicText({
        identity,
        limits,
        observation: eligible(identity),
        reader: null,
        source,
      }),
    ).toEqual({ kind: 'unready', reason: 'governed_byte_read_unavailable' });
    let reads = 0;
    const reader: GovernedRepresentationByteReader = {
      read: () => {
        reads += 1;
        return Effect.succeed({ kind: 'unavailable' });
      },
    };
    expect(
      yield* extractDeterministicText({
        identity,
        limits,
        observation: { kind: 'denied' },
        reader,
        source,
      }),
    ).toEqual({ kind: 'unready', reason: 'authority_unready' });
    expect(reads).toBe(0);
    expect(
      beginRepresentationAttempt(
        createRepresentation(identity, attemptLimit),
        createRepresentationSource(identity.scope, identity.source),
        eligible(identity),
      ),
    ).toMatchObject({ kind: 'unready', reason: 'source_unavailable' });
  }),
);

it.effect('checks tenant, legal entity, purpose and field scope before any byte read', () =>
  Effect.gen(function* isolateEveryRepresentationScope() {
    const bytes = encode('scoped content');
    const identity = identityFor(bytes);
    let reads = 0;
    const reader: GovernedRepresentationByteReader = {
      read: () => {
        reads += 1;
        return Effect.succeed({ kind: 'unavailable' });
      },
    };
    for (const scope of [
      { ...identity.scope, tenantId: '00000000-0000-4000-8000-000000000099' },
      { ...identity.scope, legalEntityId: '00000000-0000-4000-8000-000000000098' },
      { ...identity.scope, purposeRef: 'different-purpose' },
      { ...identity.scope, fieldScopeRef: 'different-fields' },
    ]) {
      const decodedScope = yield* Schema.decodeUnknownEffect(RepresentationScopeSchema)(scope);
      const observation = { ...eligible(identity), scope: decodedScope };
      expect(
        yield* extractDeterministicText({
          identity,
          limits,
          observation,
          reader,
          source: currentSource(identity),
        }),
      ).toEqual({ kind: 'unready', reason: 'authority_unready' });
    }
    expect(reads).toBe(0);
  }),
);

it('requires a locus on every malformed CSV outcome', () => {
  interface ReasonOnlyMalformedCsv {
    kind: 'failed';
    reason: 'malformed_csv';
  }
  const acceptsReasonOnly = false satisfies ReasonOnlyMalformedCsv extends DeterministicExtractionOutcome
    ? true
    : false;
  expect(acceptsReasonOnly).toBe(false);
});

it.effect('rejects malformed CSV and invalid UTF-8 rather than returning an empty successful extraction', () =>
  Effect.gen(function* rejectMalformedInputs() {
    const prefix = 'label,amount\r\n"multi\nline",';
    const assertMalformedCell = (cell: string) =>
      Effect.gen(function* assertMalformed() {
        const bytes = encode(prefix + cell);
        const outcome = yield* extractBytes(identityFor(bytes, 'csv'), bytes);
        expect(outcome).toMatchObject({ kind: 'failed', reason: 'malformed_csv' });
        if (outcome.kind === 'failed' && outcome.reason === 'malformed_csv') {
          expect(outcome.locus).toEqual({
            column: 1,
            kind: 'csv_cell_start',
            offsetUnit: 'utf16_code_unit',
            record: 1,
            start: prefix.length,
          });
        }
      });
    yield* Effect.forEach(['"unterminated', 'un"quoted', '"closed"extra'], assertMalformedCell, { discard: true });
    const invalid = Uint8Array.of(0xff);
    expect(yield* extractBytes(identityFor(invalid), invalid)).toEqual({ kind: 'failed', reason: 'invalid_utf8' });
  }),
);

it.effect(
  'verifies complete bytes and refuses wrong content or an interrupted stream before any extraction result',
  () =>
    Effect.gen(function* verifyByteIdentity() {
      const bytes = encode('right');
      const identity = identityFor(bytes);
      expect(yield* extractBytes(identity, encode('wrong'))).toEqual({ kind: 'failed', reason: 'integrity_failed' });
      const wrongSource: GovernedRepresentationByteReader = {
        read: () =>
          Effect.succeed({
            kind: 'offered',
            offer: {
              body: Stream.make(bytes),
              mediaAssetRef: { ...identity.source.media.resourceRef, resourceId: tenantId },
              revision: 1,
            },
          }),
      };
      expect(
        yield* extractDeterministicText({
          identity,
          limits,
          observation: eligible(identity),
          reader: wrongSource,
          source: currentSource(identity),
        }),
      ).toEqual({ kind: 'failed', reason: 'source_mismatch' });
      const interrupted = Stream.concat(
        Stream.make(bytes.slice(0, 2)),
        Stream.fail(new RepresentationByteReadFailure({ reason: 'unavailable' })),
      );
      expect(
        yield* extractDeterministicText({
          identity,
          limits,
          observation: eligible(identity),
          reader: readerFor(identity, interrupted),
          source: currentSource(identity),
        }),
      ).toEqual({ kind: 'failed', reason: 'byte_read_failed' });
    }),
);

it.effect('enforces input, decoded-character and fragment budgets, including an oversized streamed body', () =>
  Effect.gen(function* enforceExtractionBudgets() {
    const bytes = encode('a\nb');
    const identity = identityFor(bytes);
    const run = (overrides: Partial<typeof limits>) =>
      extractDeterministicText({
        identity,
        limits: { ...limits, ...overrides },
        observation: eligible(identity),
        reader: readerFor(identity, Stream.make(bytes)),
        source: currentSource(identity),
      });
    expect(yield* run({ maxBytes: 2 })).toEqual({ kind: 'failed', reason: 'byte_limit' });
    expect(yield* run({ maxCharacters: 2 })).toEqual({ kind: 'failed', reason: 'character_limit' });
    expect(yield* run({ maxFragments: 1 })).toEqual({ kind: 'failed', reason: 'fragment_limit' });
    expect(
      yield* extractDeterministicText({
        identity,
        limits: { ...limits, maxBytes: 3 },
        observation: eligible(identity),
        reader: readerFor(identity, Stream.make(encode('longer'))),
        source: currentSource(identity),
      }),
    ).toEqual({ kind: 'failed', reason: 'byte_limit' });
  }),
);

it.effect(
  'publishes and reads text independently of unavailable visual/OCR representations and incompatible generations',
  () =>
    Effect.gen(function* independentRepresentationReadiness() {
      const bytes = encode('ready text');
      const identity = identityFor(bytes);
      const source = currentSource(identity);
      const started = startAttempt(identity, source);
      const published = publishRepresentation(
        started.state,
        started.attempt,
        source,
        eligible(identity),
        yield* extractBytes(identity, bytes),
      );
      expect(published.kind).toBe('published');
      expect(
        publishRepresentation(published.state, started.attempt, source, eligible(identity), {
          kind: 'failed',
          reason: 'byte_read_failed',
        }),
      ).toMatchObject({ kind: 'rejected', reason: 'stale_attempt', state: published.state });
      expect(readRepresentation(published.state, source, eligible(identity), identity.generation).kind).toBe('ready');
      const visual = decodeIdentity({ ...identity, kind: 'visual', provenance: 'original_content' });
      expect(
        readRepresentation(createRepresentation(visual, attemptLimit), source, eligible(identity), visual.generation),
      ).toEqual({ kind: 'unready', reason: 'unsupported' });
      expect(
        readRepresentation(published.state, source, eligible(identity), {
          ...identity.generation,
          projectionGeneration: 'different-generation',
        }),
      ).toEqual({ kind: 'unready', reason: 'incompatible_generation' });
      expect(readRepresentation(published.state, source, { kind: 'denied' }, identity.generation)).toEqual({
        kind: 'unready',
        reason: 'authority_denied',
      });
      expect(readRepresentation(published.state, source, { kind: 'unavailable' }, identity.generation)).toEqual({
        kind: 'unready',
        reason: 'authority_unavailable',
      });
      expect(
        publishRepresentation(
          started.state,
          started.attempt,
          source,
          { kind: 'denied' },
          {
            kind: 'unready',
            reason: 'governed_byte_read_unavailable',
          },
        ),
      ).toMatchObject({ kind: 'rejected', reason: 'authority_denied', state: { processing: { kind: 'invalidated' } } });
    }),
);

it.effect(
  'invalidates old jobs and ready output when an owner metadata basis changes without changing Media bytes',
  () =>
    Effect.gen(function* fenceMetadataChange() {
      const bytes = encode('unchanged bytes');
      const identity = identityFor(bytes);
      const source = currentSource(identity);
      const started = startAttempt(identity, source);
      const output = yield* extractBytes(identity, bytes);
      const ready = publishRepresentation(started.state, started.attempt, source, eligible(identity), output).state;
      const revised = decodeIdentity({
        ...identity,
        source: {
          ...identity.source,
          ownerBasis: [{ resourceRef: identity.source.resourceRef, revision: 'owner-metadata.2' }],
        },
      });
      const changed = updatedSource(observeRepresentationSource(source, source.fence, eligible(revised)));
      expect(changed.basis.media).toEqual(source.basis.media);
      expect(publishRepresentation(started.state, started.attempt, changed, eligible(revised), output)).toMatchObject({
        kind: 'rejected',
        reason: 'source_changed',
        state: { processing: { kind: 'invalidated' } },
      });
      expect(readRepresentation(ready, changed, eligible(revised), identity.generation)).toEqual({
        kind: 'unready',
        reason: 'source_changed',
      });
      expect(observeRepresentationSource(changed, source.fence, eligible(identity)).kind).toBe('conflict');
    }),
);

it.effect('never revives ready output or a late job after rights are withdrawn and later re-established', () =>
  Effect.gen(function* fenceRightsRecovery() {
    const bytes = encode('rights-sensitive');
    const identity = identityFor(bytes);
    const source = currentSource(identity);
    const started = startAttempt(identity, source);
    const output = yield* extractBytes(identity, bytes);
    const ready = publishRepresentation(started.state, started.attempt, source, eligible(identity), output).state;
    const denied = updatedSource(observeRepresentationSource(source, source.fence, { kind: 'denied' }));
    expect(readRepresentation(ready, denied, eligible(identity), identity.generation)).toEqual({
      kind: 'unready',
      reason: 'source_invalidated',
    });
    const recovered = updatedSource(observeRepresentationSource(denied, denied.fence, eligible(identity)));
    expect(readRepresentation(ready, recovered, eligible(identity), identity.generation)).toEqual({
      kind: 'unready',
      reason: 'source_fence_changed',
    });
    expect(publishRepresentation(started.state, started.attempt, recovered, eligible(identity), output)).toMatchObject({
      kind: 'rejected',
      reason: 'source_fence_changed',
    });
  }),
);

it.effect(
  'keeps a scoped owner restriction sticky against late jobs and replay while leaving another consumer untouched',
  () =>
    Effect.gen(function* enforceScopedRestriction() {
      const bytes = encode('scoped');
      const identity = identityFor(bytes);
      const source = currentSource(identity);
      const started = startAttempt(identity, source);
      const output = yield* extractBytes(identity, bytes);
      const ready = publishRepresentation(started.state, started.attempt, source, eligible(identity), output).state;
      for (const measure of ['RESTRICT', 'DELETE', 'ANONYMIZE', 'WITHDRAW'] as const) {
        const restriction = {
          decisionRef: `owner.${measure}.1`,
          measure,
          resourceRef: identity.source.resourceRef,
          scope: identity.scope,
        };
        const restricted = updatedSource(restrictRepresentationSource(source, source.fence, restriction));
        expect(readRepresentation(ready, restricted, eligible(identity), identity.generation)).toEqual({
          kind: 'unready',
          reason: 'source_restricted',
        });
        expect(
          publishRepresentation(started.state, started.attempt, restricted, eligible(identity), output),
        ).toMatchObject({ kind: 'rejected', reason: 'source_restricted' });
        expect(updatedSource(observeRepresentationSource(restricted, restricted.fence, eligible(identity)))).toEqual(
          restricted,
        );
        expect(updatedSource(restrictRepresentationSource(restricted, restricted.fence, restriction))).toEqual(
          restricted,
        );
      }
      const other = decodeIdentity({ ...identity, scope: { ...identity.scope, consumerId: 'commerce-search' } });
      const otherSource = currentSource(other);
      const otherAttempt = startAttempt(other, otherSource);
      const otherReady = publishRepresentation(
        otherAttempt.state,
        otherAttempt.attempt,
        otherSource,
        eligible(other),
        yield* extractBytes(other, bytes),
      ).state;
      expect(readRepresentation(otherReady, otherSource, eligible(other), other.generation).kind).toBe('ready');
      expect(readRepresentation(ready, otherSource, eligible(other), identity.generation)).toEqual({
        kind: 'unready',
        reason: 'scope_mismatch',
      });
      expect(
        restrictRepresentationSource(otherSource, otherSource.fence, {
          decisionRef: 'owner.delete.1',
          measure: 'DELETE',
          resourceRef: identity.source.resourceRef,
          scope: identity.scope,
        }).kind,
      ).toBe('scope_mismatch');
    }),
);

it.effect('bounds retries and refuses a superseded attempt or output from another exact representation', () =>
  Effect.gen(function* boundedAttemptsAndOutputIdentity() {
    const bytes = encode('retry');
    const identity = identityFor(bytes);
    const source = currentSource(identity);
    const first = startAttempt(identity, source);
    const abandoned = abandonRepresentationAttempt(first.state, first.attempt);
    const second = beginRepresentationAttempt(abandoned, source, eligible(identity));
    if (second.kind !== 'started') {
      throw new Error('Expected the one remaining retry');
    }
    const output = yield* extractBytes(identity, bytes);
    expect(publishRepresentation(second.state, first.attempt, source, eligible(identity), output)).toMatchObject({
      kind: 'rejected',
      reason: 'stale_attempt',
    });
    const failed = publishRepresentation(second.state, second.attempt, source, eligible(identity), {
      kind: 'failed',
      reason: 'byte_read_failed',
    }).state;
    expect(beginRepresentationAttempt(failed, source, eligible(identity))).toMatchObject({
      kind: 'unready',
      reason: 'attempts_exhausted',
    });
    const otherBytes = encode('other');
    const otherOutput = yield* extractBytes(identityFor(otherBytes), otherBytes);
    expect(publishRepresentation(first.state, first.attempt, source, eligible(identity), otherOutput)).toMatchObject({
      kind: 'rejected',
      reason: 'output_mismatch',
    });
  }),
);
