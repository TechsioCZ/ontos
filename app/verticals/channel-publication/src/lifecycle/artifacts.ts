import { Array as Arr, Effect, Match, Option, Order, Schema } from 'effect';
import { Digest } from 'effect/crypto';

/*
 * What a stored artifact is and how its bytes are cut and checked (#1734, #1735). The stored bytes are the identity
 * representation: the digest and the length describe exactly those bytes, never a compressed transfer form. The
 * database stores the digest the issuer declares and does not recompute it, so this module is where a candidate's
 * declared digest is compared with its bytes before anything is written. A reader checks the byte count against the
 * stored length; the platform digest API is one-shot, so a streamed read does not re-hash.
 */

/** A stored chunk holds at most this many bytes; the database bounds it at the same value. */
export const MAX_CHUNK_BYTES = 1_048_576;
/** Bytes per stored chunk. Smaller than the bound so a response streams steadily. */
export const CHUNK_BYTES = 262_144;

/** The path-safe name of an artifact. It is the address of a sitemap part, so it never carries a separator, and it stays within the 100 characters one path parameter of the router may have. */
export const ARTIFACT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;

const ArtifactKindSchema = Schema.Literals(['SITEMAP_INDEX', 'SITEMAP_PART', 'FEED']);
export type ArtifactKind = typeof ArtifactKindSchema.Type;

/** A sitemap part is addressed by name inside its revision; the index or the feed is the address of the target itself. */
export const isPrimaryKind = (kind: ArtifactKind): boolean =>
  Match.value(kind).pipe(
    Match.when('SITEMAP_PART', () => false),
    Match.orElse(() => true),
  );

/** The consecutive pieces of `bytes`, each at most `size` bytes. An empty artifact has no chunk. */
export const chunksOf = (bytes: Uint8Array, size: number = CHUNK_BYTES): readonly Uint8Array[] => {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += size) {
    chunks.push(bytes.subarray(offset, offset + size));
  }
  return chunks;
};

/** Why a candidate's artifacts cannot be stored as one revision. None of these carries a byte of content. */
export const ArtifactSetProblemSchema = Schema.Literals([
  'ARTIFACT_EMPTY',
  'ARTIFACT_NAME_INVALID',
  'ARTIFACT_NAMES_NOT_UNIQUE',
  'DIGEST_DOES_NOT_MATCH_BYTES',
  'INDEX_DOES_NOT_LIST_THE_PARTS',
  'PRIMARY_ARTIFACT_NOT_ONE',
]);
export type ArtifactSetProblem = typeof ArtifactSetProblemSchema.Type;

interface CandidateArtifact {
  readonly bytes: Uint8Array;
  readonly kind: ArtifactKind;
  readonly name: string;
  readonly sha256: string;
}

const LISTED_ADDRESS = /<loc>(?<address>[^<]*)<\/loc>/gu;
const XML_ENTITIES = new Map([
  ['&amp;', '&'],
  ['&apos;', "'"],
  ['&gt;', '>'],
  ['&lt;', '<'],
  ['&quot;', '"'],
]);
const decoder = new TextDecoder();

/** The part name an index address ends in: the last path segment of the address, without its query or fragment. */
const partNameOfAddress = (address: string): string => (address.split(/[?#]/u)[0] ?? '').split('/').at(-1) ?? '';

/** The part names a sitemap index lists, in order, as the `loc` of each entry names them. */
const listedPartNames = (indexBytes: Uint8Array): readonly string[] =>
  [...decoder.decode(indexBytes).matchAll(LISTED_ADDRESS)].map(({ groups }) =>
    partNameOfAddress(
      (groups?.['address'] ?? '').replaceAll(
        /&(?:amp|apos|gt|lt|quot);/gu,
        (entity) => XML_ENTITIES.get(entity) ?? entity,
      ),
    ),
  );

/**
 * Whether the index lists exactly the parts of the set, each once: an index that points to a part the revision does not
 * hold, or leaves one out, would let a crawler follow a link that answers another revision's bytes or nothing.
 */
const indexListsTheParts = (artifacts: readonly CandidateArtifact[]): boolean => {
  const parts = artifacts.flatMap(({ kind, name }) => (kind === 'SITEMAP_PART' ? [name] : []));
  const index = artifacts.find(({ kind }) => kind === 'SITEMAP_INDEX');
  const listed = index === undefined ? [] : listedPartNames(index.bytes);
  return Arr.sort(listed, Order.String).join('\n') === Arr.sort(parts, Order.String).join('\n');
};

/**
 * The first problem that keeps a set of built artifacts from being one revision: exactly one primary artifact, unique
 * path-safe names, no empty file (an empty answer is never a document), a declared digest equal to the digest of the
 * bytes, and an index that lists exactly the parts of the set. The builder's digest is a claim, and a claim that differs
 * from the bytes is refused.
 */
export const artifactSetProblem = Effect.fn('Artifacts.artifactSetProblem')(function* artifactSetProblem(
  artifacts: readonly CandidateArtifact[],
) {
  if (artifacts.filter(({ kind }) => isPrimaryKind(kind)).length !== 1) {
    return Option.some<ArtifactSetProblem>('PRIMARY_ARTIFACT_NOT_ONE');
  }
  if (artifacts.some(({ name }) => !ARTIFACT_NAME_PATTERN.test(name))) {
    return Option.some<ArtifactSetProblem>('ARTIFACT_NAME_INVALID');
  }
  if (new Set(artifacts.map(({ name }) => name)).size !== artifacts.length) {
    return Option.some<ArtifactSetProblem>('ARTIFACT_NAMES_NOT_UNIQUE');
  }
  if (artifacts.some(({ bytes }) => bytes.byteLength === 0)) {
    return Option.some<ArtifactSetProblem>('ARTIFACT_EMPTY');
  }
  const digest = yield* Digest.Digest;
  const digests = yield* Effect.forEach(artifacts, ({ bytes }) => digest.digestHex(Digest.sha256, bytes), {
    concurrency: 1,
  });
  if (digests.some((hex, index) => hex !== artifacts[index]?.sha256)) {
    return Option.some<ArtifactSetProblem>('DIGEST_DOES_NOT_MATCH_BYTES');
  }
  return indexListsTheParts(artifacts)
    ? Option.none<ArtifactSetProblem>()
    : Option.some<ArtifactSetProblem>('INDEX_DOES_NOT_LIST_THE_PARTS');
});

/** The entity tag of one artifact: strong, bound to its revision and to the digest of its stored bytes. */
export const entityTagOf = (revisionId: string, sha256: string): string => `"${revisionId}.${sha256}"`;
