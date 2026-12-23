import { sha256 } from '@noble/hashes/sha2.js';
import { Effect, Match, Option, Schema, Stream } from 'effect';
import { Hex } from 'effect/encoding';

import type { MediaAssetRef } from '../../resources/media-asset.ts';
import { representationCapability } from './capabilities.ts';
import type { RepresentationTextAdapter } from './capabilities.ts';
import { extractionFailure as fail } from './extraction-error.ts';
import type { ExtractionFailureReason } from './extraction-error.ts';
import { representationIdentityKey } from './contracts.ts';
import type {
  ExtractedText,
  ExtractedTextFragment,
  RepresentationIdentity,
  RepresentationScope,
  RepresentationSourceBasis,
} from './contracts.ts';
import { MalformedCsvCell, malformedCsvCellLocus, representationFragmentLocus } from './fragment-locus.ts';
import type { MalformedCsvCellLocus } from './fragment-locus.ts';
import { extractHtml, RepresentationHtmlTokenizer } from './html-extraction.ts';
import { representationUseBarrier, snapshotRepresentationIdentity } from './source.ts';
import type { RepresentationSourceState, RepresentationUseObservation } from './source.ts';

export { RepresentationHtmlTokenizer } from './html-extraction.ts';
export { representationFragmentLocus } from './fragment-locus.ts';

const utf8Signature = '\uFEFF';
const bound = Schema.Int.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 1 }));

/** Required operation budgets, supplied by the host; these are not new Media product size limits. */
export const RepresentationExtractionLimitsSchema = Schema.Struct({
  maxBytes: bound,
  maxCharacters: bound,
  maxElapsedMs: bound,
  maxFragments: bound,
});
export type RepresentationExtractionLimits = typeof RepresentationExtractionLimitsSchema.Type;

export class RepresentationByteReadFailure extends Schema.TaggedError<RepresentationByteReadFailure>()(
  'RepresentationByteReadFailure',
  { reason: Schema.Literals(['denied', 'unavailable', 'integrity_failed']) },
) {}

export interface RepresentationByteOffer {
  readonly body: Stream.Stream<Uint8Array, RepresentationByteReadFailure>;
  readonly mediaAssetRef: MediaAssetRef;
  readonly revision: 1;
}

/**
 * Host integration seam, NOT a new extraction permission or a storage adapter. Only an existing governed boundary
 * may supply it after evaluating the caller and exact use. No implementation is installed here. The stream is
 * consumed and its sealed size/hash verified before any extraction result can be published.
 */
export interface GovernedRepresentationByteReader<Requirements = never> {
  readonly read: (input: {
    readonly maxBytes: number;
    readonly scope: RepresentationScope;
    readonly source: RepresentationSourceBasis;
  }) => Effect.Effect<
    { readonly kind: 'offered'; readonly offer: RepresentationByteOffer } | { readonly kind: 'unavailable' },
    RepresentationByteReadFailure,
    Requirements
  >;
}

type NonCsvFailureReason = Exclude<ExtractionFailureReason, 'malformed_csv'>;

export type DeterministicExtractionOutcome =
  | { readonly content: ExtractedText; readonly identityKey: string; readonly kind: 'extracted' }
  | { readonly kind: 'failed'; readonly reason: NonCsvFailureReason }
  | { readonly kind: 'failed'; readonly locus: MalformedCsvCellLocus; readonly reason: 'malformed_csv' }
  | {
      readonly kind: 'unready';
      readonly reason:
        | 'governed_byte_read_unavailable'
        | 'authority_unready'
        | 'adapter_missing'
        | 'model_not_activated'
        | 'incompatible_extractor';
    };

type DeterministicExtractionFailure = ReturnType<typeof fail>;

const sameMedia = (left: MediaAssetRef, right: MediaAssetRef): boolean =>
  left.tenantId === right.tenantId &&
  left.moduleId === right.moduleId &&
  left.resourceType === right.resourceType &&
  left.resourceId === right.resourceId;

const readBoundedBytes = Effect.fn('Representations.readBoundedBytes')(function* readBoundedBytes(
  offer: RepresentationByteOffer,
  identity: RepresentationIdentity,
  limits: RepresentationExtractionLimits,
) {
  if (!sameMedia(offer.mediaAssetRef, identity.source.media.resourceRef) || offer.revision !== 1) {
    return yield* fail('source_mismatch');
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  const digest = sha256.create();
  yield* offer.body.pipe(
    Stream.mapError((error) => fail(error.reason === 'integrity_failed' ? 'integrity_failed' : 'byte_read_failed')),
    Stream.runForEach(
      Effect.fn('Representations.acceptBoundedChunk')(function* acceptBoundedChunk(chunk: Uint8Array) {
        if (chunk.byteLength > limits.maxBytes - length) {
          return yield* fail('byte_limit');
        }
        length += chunk.byteLength;
        digest.update(chunk);
        if (chunk.byteLength > 0) {
          chunks.push(new Uint8Array(chunk));
        }
        return yield* Effect.void;
      }),
    ),
  );
  if (
    length !== identity.source.media.byteSize ||
    Hex.encode(digest.digest()) !== identity.source.media.contentSha256
  ) {
    return yield* fail('integrity_failed');
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
});

const textFragment = (text: string, start: number, end: number): ExtractedTextFragment => ({
  interpretation: 'unverified',
  kind: 'extracted_text',
  locator: representationFragmentLocus({ end, kind: 'text_span', start }),
  provenance: 'machine_extraction',
  text,
});

const extractTxt = Effect.fn('Representations.extractTxt')(function* extractTxt(
  text: string,
  limits: RepresentationExtractionLimits,
) {
  const fragments: ExtractedTextFragment[] = [];
  let start = text.startsWith(utf8Signature) ? 1 : 0;
  for (let cursor = start; cursor < text.length; cursor += 1) {
    const character = text[cursor];
    if (character !== '\r' && character !== '\n') {
      continue;
    }
    if (fragments.length >= limits.maxFragments) {
      return yield* fail('fragment_limit');
    }
    fragments.push(textFragment(text.slice(start, cursor), start, cursor));
    if (character === '\r' && text[cursor + 1] === '\n') {
      cursor += 1;
    }
    start = cursor + 1;
  }
  if (start < text.length) {
    if (fragments.length >= limits.maxFragments) {
      return yield* fail('fragment_limit');
    }
    fragments.push(textFragment(text.slice(start), start, text.length));
  }
  return fragments;
});

const readCsvCell = (text: string, start: number): { cursor: number; value: string } | null => {
  let cursor = start;
  let value = '';
  if (text[cursor] !== '"') {
    while (cursor < text.length && text[cursor] !== ',' && text[cursor] !== '\r' && text[cursor] !== '\n') {
      if (text[cursor] === '"') {
        return null;
      }
      value += text.charAt(cursor);
      cursor += 1;
    }
    return { cursor, value };
  }
  cursor += 1;
  while (cursor < text.length) {
    const character = text.charAt(cursor);
    if (character !== '"') {
      value += character;
      cursor += 1;
    } else if (text[cursor + 1] === '"') {
      value += '"';
      cursor += 2;
    } else {
      return { cursor: cursor + 1, value };
    }
  }
  return null;
};

interface CsvExtractionState {
  readonly column: number;
  readonly cursor: number;
  readonly pendingCell: boolean;
  readonly record: number;
}

/** Strict comma CSV: quoted newlines and escaped quotes are content; headers and types are not guessed. */
const extractCsv = Effect.fn('Representations.extractCsv')(function* extractCsv(
  text: string,
  limits: RepresentationExtractionLimits,
): Effect.fn.Return<readonly ExtractedTextFragment[], MalformedCsvCell | DeterministicExtractionFailure> {
  const cursor = text.startsWith(utf8Signature) ? 1 : 0;
  const initial: CsvExtractionState = {
    column: 0,
    cursor,
    pendingCell: cursor < text.length,
    record: 0,
  };
  const fragments: ExtractedTextFragment[] = [];
  let current = initial;
  const tick = Effect.fn('Representations.extractCsvCell')(function* extractCsvCell(
    state: CsvExtractionState,
  ): Effect.fn.Return<CsvExtractionState, MalformedCsvCell | DeterministicExtractionFailure> {
    const { column, cursor: start, record } = state;
    if (fragments.length >= limits.maxFragments) {
      return yield* fail('fragment_limit');
    }
    const cell = readCsvCell(text, start);
    if (cell === null) {
      return yield* new MalformedCsvCell({ locus: malformedCsvCellLocus({ column, record, start }) });
    }
    const { cursor: end, value } = cell;
    const separator = text[end];
    if (end < text.length && separator !== ',' && separator !== '\r' && separator !== '\n') {
      return yield* new MalformedCsvCell({ locus: malformedCsvCellLocus({ column, record, start }) });
    }
    fragments.push({
      interpretation: 'unverified',
      kind: 'extracted_text',
      locator: representationFragmentLocus({ column, end, kind: 'csv_cell', record, start }),
      provenance: 'machine_extraction',
      text: value,
    });
    if (separator === ',') {
      return { ...state, column: state.column + 1, cursor: end + 1, pendingCell: true };
    }
    if (separator === '\r' || separator === '\n') {
      const next = end + (separator === '\r' && text[end + 1] === '\n' ? 2 : 1);
      return { column: 0, cursor: next, pendingCell: next < text.length, record: state.record + 1 };
    }
    return { ...state, cursor: end, pendingCell: false };
  });
  yield* Effect.whileLoop({
    body: () => tick(current),
    step: (next) => {
      current = next;
    },
    while: () => current.pendingCell,
  });
  return fragments;
});

export const textExtractionCapability = (identity: RepresentationIdentity) => {
  const capability = representationCapability(identity.format, identity.kind);
  if (capability.kind === 'unavailable') {
    return { kind: 'unready', reason: capability.reason } as const;
  }
  if (
    identity.generation.extractorId !== capability.extractorId ||
    identity.generation.extractorVersion !== capability.extractorVersion
  ) {
    return { kind: 'unready', reason: 'incompatible_extractor' } as const;
  }
  return capability;
};

const resolveAdapter = (adapter: RepresentationTextAdapter) =>
  Match.value(adapter).pipe(
    Match.when('txt', () => Effect.succeed(extractTxt)),
    Match.when('csv', () => Effect.succeed(extractCsv)),
    Match.when('html', () =>
      Effect.serviceOption(RepresentationHtmlTokenizer).pipe(
        Effect.map(
          Option.match({
            onNone: () => null,
            onSome: (tokenizer) => (text: string, limits: RepresentationExtractionLimits) =>
              extractHtml(text, limits.maxFragments, tokenizer),
          }),
        ),
      ),
    ),
    Match.exhaustive,
  );

export interface ExtractDeterministicTextInput<Requirements = never> {
  readonly identity: RepresentationIdentity;
  readonly limits: RepresentationExtractionLimits;
  readonly observation: RepresentationUseObservation;
  readonly reader: GovernedRepresentationByteReader<Requirements> | null;
  readonly source: RepresentationSourceState;
}

export const extractDeterministicText = Effect.fn('Representations.extractDeterministicText')(
  function* extractDeterministicText<Requirements = never>(
    input: ExtractDeterministicTextInput<Requirements>,
  ): Effect.fn.Return<DeterministicExtractionOutcome, never, Requirements> {
    const identity = snapshotRepresentationIdentity(input.identity);
    const limits = Object.freeze({ ...input.limits });
    const { reader } = input;
    if (representationUseBarrier(input.source, identity.scope, identity.source, input.observation) !== undefined) {
      return { kind: 'unready', reason: 'authority_unready' } as const;
    }
    const capability = textExtractionCapability(identity);
    if (capability.kind === 'unready') {
      return capability;
    }
    const extract = yield* resolveAdapter(capability.adapter);
    if (extract === null) {
      return { kind: 'unready', reason: 'adapter_missing' } as const;
    }
    if (reader === null) {
      return { kind: 'unready', reason: 'governed_byte_read_unavailable' } as const;
    }
    if (identity.source.media.byteSize > limits.maxBytes) {
      return { kind: 'failed', reason: 'byte_limit' } as const;
    }
    const extraction = Effect.gen(function* readAndExtract() {
      const offered = yield* reader
        .read({ maxBytes: limits.maxBytes, scope: identity.scope, source: identity.source })
        .pipe(
          Effect.mapError((error) =>
            fail(error.reason === 'integrity_failed' ? 'integrity_failed' : 'byte_read_failed'),
          ),
        );
      if (offered.kind === 'unavailable') {
        return { kind: 'unready', reason: 'governed_byte_read_unavailable' } as const;
      }
      const bytes = yield* readBoundedBytes(offered.offer, identity, limits);
      const text = yield* Effect.try({
        catch: (cause) => fail('invalid_utf8', cause),
        try: () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
      });
      if (text.length > limits.maxCharacters) {
        return yield* fail('character_limit');
      }
      const fragments = yield* extract(text, limits);
      return {
        content: { fragments, kind: 'text_extraction', provenance: 'machine_extraction' },
        identityKey: representationIdentityKey(identity),
        kind: 'extracted',
      } as const satisfies DeterministicExtractionOutcome;
    });
    return yield* extraction.pipe(
      Effect.timeoutOrElse({ duration: limits.maxElapsedMs, orElse: () => Effect.fail(fail('read_deadline')) }),
      Effect.catchTag('MalformedCsvCell', ({ locus }) =>
        Effect.succeed({ kind: 'failed', locus, reason: 'malformed_csv' } as const),
      ),
      Effect.catchTag('RepresentationExtractionFailure', ({ reason }) =>
        Effect.succeed({ kind: 'failed', reason } as const),
      ),
    );
  },
);
