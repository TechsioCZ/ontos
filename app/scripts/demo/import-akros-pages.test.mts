import { Effect } from 'effect';
import { expect, it, rs } from 'effect-rstest';

import { resolveImportTarget } from './import-akros-blog.mts';

const slug = 'obchodni-podminky';
const byName = new Map([[`AKROS page: ${slug}`, 'named']]);
const variant = { language: 'cs', scope: { kind: 'TENANT' }, variantId: 'czech' };
const callWith = (...answers: readonly unknown[]) => {
  const call = rs.fn<Parameters<typeof resolveImportTarget>[0]>();
  for (const answer of answers) {
    call.mockReturnValueOnce(Effect.succeed(answer));
  }
  return call;
};

it.effect('keeps the selected page as a link target without scheduling a replacement or publishing its draft', () =>
  Effect.gen(function* selectedPage() {
    const call = callWith(
      { selections: [{ choice: 'VARIANT', contentId: 'selected', language: 'cs', variantId: 'czech' }] },
      {
        kind: 'LEGAL_PAGE',
        variants: [
          { ...variant, headRevisionId: 'draft', publication: { publishedRevisionId: 'staff', state: 'PUBLISHED' } },
        ],
      },
    );
    expect(yield* resolveImportTarget(call, slug, true, byName)).toMatchObject({ contentId: 'selected', keep: true });
    expect(call.mock.calls.map(([route]) => route)).toEqual([
      '/reads/content-selection-list',
      '/reads/content-management-detail',
    ]);
  }),
);

it.effect('does not reselect an explicitly emptied or removed page', () =>
  Effect.gen(function* emptySelection() {
    for (const choice of ['NONE', 'UNSET']) {
      const call = callWith({ selections: [{ choice, language: 'cs' }] });
      expect((yield* Effect.flip(resolveImportTarget(call, slug, true, new Map()))).reason).toContain(choice);
      expect(call).toHaveBeenCalledTimes(1);
    }
  }),
);

it.effect('resumes a named empty variant but never adopts a saved page revision by name', () =>
  Effect.gen(function* namedPage() {
    const saved = callWith(
      { selections: [] },
      { kind: 'LEGAL_PAGE', variants: [{ ...variant, headRevisionId: 'staff' }] },
    );
    expect((yield* Effect.flip(resolveImportTarget(saved, slug, true, byName))).reason).toContain(slug);
    const empty = callWith({ selections: [] }, { kind: 'LEGAL_PAGE', variants: [variant] });
    expect(yield* resolveImportTarget(empty, slug, true, byName)).toMatchObject({
      contentId: 'named',
      keep: false,
      variant,
    });
  }),
);
