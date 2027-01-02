import {
  documentFromDraft,
  draftFromDocument,
  emptyArticleDraft,
  sharingImage,
  withArticleImage,
} from '../../src/cms/article-model.ts';
import { Effect, Option, Result } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { assetRef } from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { describePlacement, placementNode, placementOf } from '../../src/cms/media/placement.ts';
import { prepareImage, uploadImage } from '../../src/cms/media/upload.ts';
import { Base64 } from 'effect/encoding';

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
    expect(edited).toMatchObject({ purpose: placement.purpose });
    expect(Option.isNone(describePlacement(edited, { alt: ' ', caption: '', decorative: false }))).toBe(true);
    const replaced = Option.getOrThrow(describePlacement(edited, { alt: 'Dílna', caption: '', decorative: false }));
    expect(replaced).not.toHaveProperty('decorative');
    expect(replaced).not.toHaveProperty('caption');
    expect(replaced.alt).toBe('Dílna');
  });
});

const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
const measure = () => Effect.succeed({ height: 120, width: 320 });
const sizedPhoto = (length: number) =>
  new File([bytes, new Uint8Array(length - bytes.length)], 'foto.jpg', { type: 'image/jpeg' });
const photo = new File([bytes], 'foto.jpg', { type: 'image/jpeg' });
describe('Article image upload', () => {
  it.effect('hands the exact bytes to Content and waits for the committed link', () =>
    Effect.gen(function* successful() {
      const stages: string[] = [];
      const result = yield* uploadImage(
        photo,
        (image) => {
          expect(image.full.width).toBe(320);
          expect(image.full.contentBase64).toBe(Base64.encode(bytes));
          expect(stages).toEqual(['reading', 'uploading']);
          return Effect.succeed(ref);
        },
        (stage) => {
          stages.push(stage);
        },
        measure,
      );
      expect(result).toEqual(ref);
      expect(stages).toEqual(['reading', 'uploading', 'ready']);
    }),
  );
  it.effect('accepts a 5 MB image and rejects a single byte more before decoding', () =>
    Effect.gen(function* sizeLimit() {
      const limit = 5 * 1024 * 1024;
      expect((yield* prepareImage(sizedPhoto(limit), measure)).image.filename).toBe('foto.jpg');
      expect(yield* Effect.flip(prepareImage(sizedPhoto(limit + 1), measure))).toBe('too-large');
    }),
  );
  it.effect('rejects disguised files before storage and never marks a refused link ready', () =>
    Effect.gen(function* rejected() {
      const stages: string[] = [];
      const record = (stage: string) => {
        stages.push(stage);
      };
      const disguised = new File(['not an image'], 'foto.jpg', { type: 'image/jpeg' });
      const invalid = yield* uploadImage(disguised, () => Effect.succeed(ref), record).pipe(Effect.result);
      expect(Result.isFailure(invalid)).toBe(true);
      expect(stages).toEqual(['reading']);
      const denied = yield* uploadImage(photo, () => Effect.fail('forbidden'), record, measure).pipe(Effect.result);
      expect(Result.isFailure(denied)).toBe(true);
      expect(stages).not.toContain('ready');
    }),
  );
});

describe('Article metadata images', () => {
  const first = { alt: 'Stroj', assetRef: assetRef(1) };
  const second = { alt: 'Dílna', assetRef: assetRef(2) };
  it('keeps sharing tied to the cover across save, replacement and removal', () => {
    const saved = documentFromDraft(withArticleImage(emptyArticleDraft(), 'coverImage', first));
    expect(saved.coverImage).toEqual(first);
    expect(saved).not.toHaveProperty('ogImage');
    const replaced = withArticleImage(draftFromDocument(saved), 'coverImage', second);
    expect(documentFromDraft(replaced).coverImage).toEqual(second);
    expect(sharingImage(replaced)).toEqual(second);
    const cleared = withArticleImage(replaced, 'coverImage', null);
    expect(documentFromDraft(cleared)).not.toHaveProperty('coverImage');
    expect(sharingImage(cleared)).toBeUndefined();
  });
  it('preserves an independent sharing image until reset', () => {
    const custom = withArticleImage(emptyArticleDraft(), 'ogImage', first);
    const covered = withArticleImage(custom, 'coverImage', second);
    expect(documentFromDraft(covered).ogImage).toEqual(first);
    expect(sharingImage(covered)).toEqual(first);
    expect(sharingImage(withArticleImage(covered, 'ogImage', null))).toEqual(second);
  });
});
