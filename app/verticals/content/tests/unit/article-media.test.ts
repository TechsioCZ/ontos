import { Effect, Option, Result } from 'effect';
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';
import { assetRef } from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { downloadImage } from '../../src/cms/media/media-client.ts';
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
