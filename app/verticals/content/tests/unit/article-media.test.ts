import { sha256 } from '@noble/hashes/sha2.js';
import { Effect, Option, Result } from 'effect';
import { Hex } from 'effect/encoding';
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';
import { assetRef } from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { downloadImage, uploadImage } from '../../src/cms/media/media-client.ts';
import { describePlacement, placementNode, placementOf } from '../../src/cms/media/placement.ts';

const ref = assetRef();
const placement = {
  alt: 'Stroj',
  assetRef: ref,
  blockId: 'stroj',
  caption: [{ emphasis: 'strong', text: 'Výroba', type: 'text' }],
  purpose: 'Ukázka',
  type: 'mediaPlacement',
} as const;

describe('Article image placements', () => {
  it('preserves rich captions and attribution when switching to decorative and removes stale alt text', () => {
    const node = placementNode(placement);
    const original = Option.getOrThrow(placementOf(node.attrs?.['original']));
    const edited = Option.getOrThrow(
      describePlacement(original, { alt: 'Stroj', caption: 'Výroba', decorative: true }),
    );
    expect(edited).not.toHaveProperty('alt');
    expect(edited.caption).toEqual(placement.caption);
    expect(edited.purpose).toBe(placement.purpose);
    expect(Option.isNone(describePlacement(edited, { alt: ' ', caption: '', decorative: false }))).toBe(true);
    const replaced = Option.getOrThrow(describePlacement(edited, { alt: 'Dílna', caption: '', decorative: false }));
    expect(replaced).not.toHaveProperty('decorative');
    expect(replaced).not.toHaveProperty('caption');
    expect(replaced.alt).toBe('Dílna');
  });
});

const bytes = new Uint8Array([1, 2, 3]);
const ready = {
  byteSize: bytes.length,
  contentSha256: Hex.encode(sha256(bytes)),
  mediaAssetRef: ref,
  processingStatus: 'ready',
};
const runUpload = (answer: typeof ready, status = 200) =>
  Effect.gen(function* executeUpload() {
    const stages: string[] = [];
    const requests: string[] = [];
    const client = HttpClient.make((request) => {
      requests.push(`${request.method} ${new URL(request.url).pathname}`);
      const response =
        request.method === 'POST'
          ? Response.json({ mediaAssetRef: ref, processingStatus: 'uploaded' })
          : Response.json(answer, { status });
      return Effect.succeed(HttpClientResponse.fromWeb(request, response));
    }).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl('https://shell.example')));
    const result = yield* uploadImage(new File([bytes], 'foto.png', { type: 'image/png' }), (stage) => {
      stages.push(stage);
    }).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.result);
    return { requests, result, stages };
  });

describe('Article image upload', () => {
  it.effect('returns only the verified ready reference from the reserved byte edge', () =>
    Effect.gen(function* verified() {
      const { requests, result, stages } = yield* runUpload(ready);
      expect(requests).toEqual([
        'POST /shell-super-app-api/core/actions/upload-asset',
        `PUT /shell-super-app-api/core/media/assets/${ref.resourceId}/bytes`,
      ]);
      expect(stages).toEqual(['reading', 'reserving', 'uploading', 'ready']);
      expect(Result.getOrThrow(result)).toEqual(ref);
    }),
  );
  it.effect('does not offer a pending, denied or mismatched upload for insertion', () =>
    Effect.gen(function* rejected() {
      for (const upload of [
        runUpload({ ...ready, processingStatus: 'uploaded' }),
        runUpload(ready, 403),
        runUpload({ ...ready, mediaAssetRef: assetRef(89) }),
        runUpload({ ...ready, byteSize: 12 }),
      ]) {
        const { result, stages } = yield* upload;
        expect(Result.isFailure(result)).toBe(true);
        expect(stages).not.toContain('ready');
      }
    }),
  );
});

it.effect('does not render a forbidden download response as image bytes', () =>
  Effect.gen(function* forbiddenDownload() {
    const client = HttpClient.make((request) => {
      expect(new URL(request.url).pathname).toBe(`/shell-super-app-api/core/media/assets/${ref.resourceId}/content`);
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response('denied', { status: 403 })));
    }).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl('https://shell.example')));
    const result = yield* downloadImage(ref).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.result);
    expect(Result.isFailure(result)).toBe(true);
  }),
);
