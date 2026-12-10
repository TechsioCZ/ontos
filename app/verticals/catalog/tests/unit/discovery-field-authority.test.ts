import { DateTime, Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';

import type {
  DiscoveryAuthoritySnapshot,
  DiscoveryFieldGrant,
  DiscoveryFieldTarget,
  DiscoveryLocalizedLabel,
} from '../../shared/domain/discovery-field-use.ts';
import {
  DiscoveryAuthorityInvalid,
  DiscoveryFieldTargetSchema,
  DiscoveryFieldUseSchema,
  DiscoveryLocalizedFactSchema,
} from '../../shared/domain/discovery-field-use.ts';
import {
  DiscoveryAuthorityStale,
  SetDiscoveryLocalizedLabelSchema,
  DiscoveryFieldDeniedSchema,
  DiscoveryFieldGrantedSchema,
  readDiscoveryPublicProfile,
  resolveDiscoveryFieldUse,
  reviseDiscoveryFieldGrant,
  setDiscoveryLocalizedLabel,
} from '../../src/persistence/discovery-field-authority.ts';

const tenantId = 'c0ffee00-0000-4000-8000-000000000001';
const resourceId = 'c0ffee00-0000-4000-8000-000000000002';
const anotherId = 'c0ffee00-0000-4000-8000-000000000003';
const grantId = 'c0ffee00-0000-4000-8000-000000000004';
const labelId = 'c0ffee00-0000-4000-8000-000000000005';
const at = DateTime.makeUnsafe('2026-12-04T12:00:00Z');
const before = DateTime.subtract(at, { hours: 1 });
const after = DateTime.add(at, { hours: 1 });
const pin: CatalogSearchBasis = {
  incarnation: 'c0ffee00-0000-4000-8000-000000000007',
  inventoryEpoch: '9',
  locale: 'cs',
  schemaVersion: '1',
  sourceEpoch: '41',
  tenantId,
};
const nextPin: CatalogSearchBasis = { ...pin, sourceEpoch: '42' };
const empty: DiscoveryAuthoritySnapshot = { grants: [], labels: [], tenantId };
const codeTarget: DiscoveryFieldTarget = {
  field: 'SKU',
  memberVariantId: resourceId,
  resourceId,
  resourceType: 'commerce.catalog.variant',
  scope: 'B2C_GUEST_DISCOVERY',
  tenantId,
};
const codeGrant: DiscoveryFieldGrant = {
  effectiveFrom: before,
  effectiveTo: after,
  grantId,
  revision: 1,
  state: 'GRANTED',
  target: codeTarget,
  use: 'LOOKUP',
};
const brandTarget: DiscoveryFieldTarget = {
  field: 'BRAND_LABEL',
  language: 'cs',
  resourceId,
  resourceType: 'commerce.catalog.brand',
  scope: 'B2C_GUEST_DISCOVERY',
  tenantId,
};
const label: DiscoveryLocalizedLabel = {
  label: 'Česká značka',
  labelId,
  locale: 'cs',
  resourceId,
  resourceType: 'commerce.catalog.brand',
  revision: 1,
  state: 'APPROVED',
  tenantId,
};
const labelGrant: DiscoveryFieldGrant = {
  ...codeGrant,
  grantId: 'c0ffee00-0000-4000-8000-000000000006',
  target: brandTarget,
  use: 'DISPLAY',
};
const titleTarget: DiscoveryFieldTarget = {
  field: 'PRODUCT_TITLE',
  language: 'cs',
  resourceId,
  resourceType: 'commerce.catalog.product',
  scope: 'B2C_GUEST_DISCOVERY',
  tenantId,
};
const title = { locale: 'cs', revision: 7, state: 'SET', target: titleTarget, text: 'Dubový stůl' } as const;

const isDenied = Schema.is(DiscoveryFieldDeniedSchema);
const isGranted = Schema.is(DiscoveryFieldGrantedSchema);

// Fixtures contain current immutable owner decisions, never a staff read treated as a public grant.
describe('Catalog discovery field authority', () => {
  it.effect('denies absent grants and isolates lookup-only code use from display and matching', () =>
    Effect.gen(function* lookupOnly() {
      const none = yield* readDiscoveryPublicProfile(empty, pin, at);
      expect(isDenied(yield* resolveDiscoveryFieldUse(none, { target: codeTarget, use: 'LOOKUP' }))).toBe(true);
      const profile = yield* readDiscoveryPublicProfile({ ...empty, grants: [codeGrant] }, pin, at);
      expect(isGranted(yield* resolveDiscoveryFieldUse(profile, { target: codeTarget, use: 'LOOKUP' }))).toBe(true);
      yield* Effect.forEach(
        ['DISPLAY', 'MATCH', 'FACET'] as const,
        (use) =>
          resolveDiscoveryFieldUse(profile, { target: codeTarget, use }).pipe(
            Effect.tap((result) => Effect.sync(() => expect(isDenied(result)).toBe(true))),
          ),
        { concurrency: 1 },
      );
    }),
  );

  it.effect('distinguishes malformed tuples from well-formed targets without an exact grant', () =>
    Effect.gen(function* exactTuple() {
      const target = { ...codeTarget, attributeDefinitionId: anotherId, field: 'ATTRIBUTE_VALUE' } as const;
      const profile = yield* readDiscoveryPublicProfile(
        { ...empty, grants: [{ ...codeGrant, target, use: 'FACET' }] },
        pin,
        at,
      );
      const request = { target, use: 'FACET', valueLanguage: 'NONLINGUISTIC' } as const;
      expect(isGranted(yield* resolveDiscoveryFieldUse(profile, request))).toBe(true);
      yield* Effect.forEach(
        [
          { ...target, attributeDefinitionId: resourceId },
          { ...target, memberVariantId: anotherId, resourceId: anotherId },
          { ...target, tenantId: anotherId },
          { ...target, field: 'VARIANT_AXIS_VALUE' as const },
        ],
        (changed) =>
          resolveDiscoveryFieldUse(profile, { ...request, target: changed }).pipe(
            Effect.tap((result) => Effect.sync(() => expect(isDenied(result)).toBe(true))),
          ),
        { concurrency: 1 },
      );
      const { memberVariantId: _member, ...withoutMember } = target;
      const invalid = yield* resolveDiscoveryFieldUse(profile, { ...request, target: withoutMember }).pipe(Effect.flip);
      expect(Schema.is(DiscoveryAuthorityInvalid)(invalid)).toBe(true);
    }),
  );

  it.effect('requires a separate exact-language grant for an approved label and retires it immediately', () =>
    Effect.gen(function* retiredLabel() {
      const labelOnly = yield* readDiscoveryPublicProfile({ ...empty, labels: [label] }, pin, at);
      expect(isDenied(yield* resolveDiscoveryFieldUse(labelOnly, { target: brandTarget, use: 'DISPLAY' }))).toBe(true);
      const snapshot = { ...empty, grants: [labelGrant], labels: [label] };
      const publicProfile = yield* readDiscoveryPublicProfile(snapshot, pin, at);
      const result = yield* resolveDiscoveryFieldUse(publicProfile, { target: brandTarget, use: 'DISPLAY' });
      expect(isGranted(result)).toBe(true);
      if (isGranted(result)) {
        expect(result.text?.text).toBe(label.label);
        expect(result.text?.locale).toBe('cs');
      }
      expect(isDenied(yield* resolveDiscoveryFieldUse(publicProfile, { target: brandTarget, use: 'MATCH' }))).toBe(
        true,
      );
      const retired = yield* setDiscoveryLocalizedLabel(snapshot, {
        ...label,
        expectedRevision: 1,
        revision: 2,
        state: 'RETIRED',
      });
      const retiredProfile = yield* readDiscoveryPublicProfile(retired, nextPin, at);
      expect(retiredProfile.revision).not.toBe(publicProfile.revision);
      expect(isDenied(yield* resolveDiscoveryFieldUse(retiredProfile, { target: brandTarget, use: 'DISPLAY' }))).toBe(
        true,
      );
      const otherLocale = yield* readDiscoveryPublicProfile(
        { ...snapshot, labels: [{ ...label, locale: 'en' }] },
        pin,
        at,
      );
      expect(isDenied(yield* resolveDiscoveryFieldUse(otherLocale, { target: brandTarget, use: 'DISPLAY' }))).toBe(
        true,
      );
    }),
  );

  it.effect('untagged brand and category names authorize nothing, even with a display grant', () =>
    Effect.gen(function* untaggedNames() {
      yield* Effect.forEach(
        [
          brandTarget,
          {
            ...brandTarget,
            field: 'CATEGORY_LABEL' as const,
            resourceType: 'commerce.catalog.product-category' as const,
          },
        ],
        (target) =>
          Effect.gen(function* checkLegacyLabel() {
            const profile = yield* readDiscoveryPublicProfile(
              { ...empty, grants: [{ ...labelGrant, target }] },
              pin,
              at,
            );
            expect(isDenied(yield* resolveDiscoveryFieldUse(profile, { target, use: 'DISPLAY' }))).toBe(true);
            const legacy = {
              name: 'Legacy name',
              target,
              use: 'DISPLAY' as const,
            };
            const failure = yield* resolveDiscoveryFieldUse(profile, legacy).pipe(Effect.flip);
            expect(Schema.is(DiscoveryAuthorityInvalid)(failure)).toBe(true);
          }),
        { concurrency: 1 },
      );
    }),
  );

  it.effect(
    'grants only current Product title/description in their exact stored locale through the static profile',
    () =>
      Effect.gen(function* staticFacts() {
        const profile = yield* readDiscoveryPublicProfile(empty, pin, at);
        expect(
          isGranted(yield* resolveDiscoveryFieldUse(profile, { fact: title, target: titleTarget, use: 'MATCH' })),
        ).toBe(true);
        const descriptionTarget = { ...titleTarget, field: 'PRODUCT_DESCRIPTION' } as const;
        const description = { ...title, target: descriptionTarget, text: 'Masivní dubové dřevo' };
        expect(
          isGranted(
            yield* resolveDiscoveryFieldUse(profile, { fact: description, target: descriptionTarget, use: 'DISPLAY' }),
          ),
        ).toBe(true);
        const deniedRequests = [
          { target: titleTarget, use: 'DISPLAY' },
          {
            fact: { locale: title.locale, revision: title.revision, state: 'REMOVED', target: titleTarget },
            target: titleTarget,
            use: 'DISPLAY',
          },
          { fact: { ...title, locale: 'en' }, target: titleTarget, use: 'DISPLAY' },
          { fact: title, target: { ...titleTarget, language: 'de' }, use: 'DISPLAY' },
          { fact: title, target: { ...titleTarget, resourceId: anotherId }, use: 'DISPLAY' },
          { fact: title, target: descriptionTarget, use: 'DISPLAY' },
          { fact: title, target: titleTarget, use: 'LOOKUP' },
        ] as const;
        yield* Effect.forEach(
          deniedRequests,
          (request) =>
            resolveDiscoveryFieldUse(profile, request).pipe(
              Effect.tap((result) => Effect.sync(() => expect(isDenied(result)).toBe(true))),
            ),
          { concurrency: 1 },
        );
        const { text: _text, ...missingText } = title;
        expect(Schema.is(DiscoveryLocalizedFactSchema)(missingText)).toBe(false);
      }),
  );

  it.effect('denies revoked, future and expired decisions with an exclusive end instant', () =>
    Effect.gen(function* effectiveWindow() {
      yield* Effect.forEach(
        [
          { ...codeGrant, state: 'REVOKED' as const },
          { ...codeGrant, effectiveFrom: after, effectiveTo: DateTime.add(after, { hours: 1 }) },
          { ...codeGrant, effectiveTo: at },
        ],
        (grant) =>
          Effect.gen(function* checkInactiveGrant() {
            const profile = yield* readDiscoveryPublicProfile({ ...empty, grants: [grant] }, pin, at);
            expect(isDenied(yield* resolveDiscoveryFieldUse(profile, { target: codeTarget, use: 'LOOKUP' }))).toBe(
              true,
            );
          }),
        { concurrency: 1 },
      );
      const profile = yield* readDiscoveryPublicProfile({ ...empty, grants: [codeGrant] }, pin, before);
      const result = yield* resolveDiscoveryFieldUse(profile, { target: codeTarget, use: 'LOOKUP' });
      expect(isGranted(result)).toBe(true);
      if (isGranted(result)) {
        expect(result.validUntil).toEqual(after);
      }
    }),
  );

  it.effect('creates at revision one, uses CAS and forbids retargeting', () =>
    Effect.gen(function* revisionCas() {
      const created = yield* reviseDiscoveryFieldGrant(empty, { ...codeGrant, expectedRevision: 0 });
      const changed = yield* reviseDiscoveryFieldGrant(created, {
        ...codeGrant,
        expectedRevision: 1,
        revision: 2,
        state: 'REVOKED',
      });
      expect(created.grants[0]?.revision).toBe(1);
      const stale = yield* reviseDiscoveryFieldGrant(changed, {
        ...codeGrant,
        expectedRevision: 1,
        revision: 2,
      }).pipe(Effect.flip);
      expect(Schema.is(DiscoveryAuthorityStale)(stale)).toBe(true);
      yield* Effect.forEach(
        [
          { ...codeGrant, expectedRevision: 1, revision: 3 },
          { ...codeGrant, expectedRevision: 1, revision: 2, use: 'DISPLAY' as const },
          {
            ...codeGrant,
            expectedRevision: 1,
            revision: 2,
            target: { ...codeTarget, memberVariantId: anotherId, resourceId: anotherId },
          },
        ],
        (change) =>
          reviseDiscoveryFieldGrant(created, change).pipe(
            Effect.flip,
            Effect.tap((failure) =>
              Effect.sync(() => expect(Schema.is(DiscoveryAuthorityInvalid)(failure)).toBe(true)),
            ),
          ),
        { concurrency: 1 },
      );
      const labeled = yield* setDiscoveryLocalizedLabel(empty, { ...label, expectedRevision: 0 });
      const renamed = yield* setDiscoveryLocalizedLabel(labeled, {
        ...label,
        expectedRevision: 1,
        label: 'Nový název',
        revision: 2,
      });
      expect(renamed.labels[0]?.revision).toBe(2);
    }),
  );

  it.effect(
    'rejects duplicate heads, foreign tenants, excess properties, uppercase UUIDs and malformed stored text',
    () =>
      Effect.gen(function* malformedDecisions() {
        yield* Effect.forEach(
          [
            { ...empty, grants: [codeGrant, { ...codeGrant, grantId: anotherId }] },
            { ...empty, grants: [{ ...codeGrant, effectiveTo: before }] },
            { ...empty, labels: [{ ...label, tenantId: anotherId }] },
            { ...empty, labels: [{ ...label, label: 'a\u0000b' }] },
            { ...empty, labels: [{ ...label, label: 'a\uD800b' }] },
            { ...empty, labels: [{ ...label, name: 'Unexpected legacy name' }] },
            { ...empty, tenantId: tenantId.toUpperCase() },
          ],
          (snapshot) =>
            readDiscoveryPublicProfile(snapshot, pin, at).pipe(
              Effect.flip,
              Effect.tap((failure) =>
                Effect.sync(() => expect(Schema.is(DiscoveryAuthorityInvalid)(failure)).toBe(true)),
              ),
            ),
          { concurrency: 1 },
        );
        const noLocale = {
          label: label.label,
          labelId,
          resourceId,
          resourceType: label.resourceType,
          revision: 1,
          state: label.state,
          tenantId,
        };
        expect(Schema.is(SetDiscoveryLocalizedLabelSchema)({ ...noLocale, expectedRevision: 0 })).toBe(false);
        expect(
          Schema.is(SetDiscoveryLocalizedLabelSchema)({ ...label, expectedRevision: 0, locale: 'not a locale' }),
        ).toBe(false);
        expect(Schema.is(DiscoveryFieldUseSchema)('STAFF_READ')).toBe(false);
      }),
  );

  it.effect('authorizes and retires a label on the canonical ProductCategoryRef only', () =>
    Effect.gen(function* canonicalCategoryLabel() {
      const ref = yield* Schema.decodeUnknownEffect(ProductCategoryRefSchema)(
        { moduleId: 'commerce.catalog', resourceId, resourceType: 'commerce.catalog.product-category', tenantId },
        { onExcessProperty: 'error' },
      );
      const target = {
        ...brandTarget,
        field: 'CATEGORY_LABEL',
        resourceId: ref.resourceId,
        resourceType: ref.resourceType,
        tenantId: ref.tenantId,
      } as const;
      const categoryLabel = {
        ...label,
        resourceId: ref.resourceId,
        resourceType: ref.resourceType,
        tenantId: ref.tenantId,
      };
      const snapshot = yield* setDiscoveryLocalizedLabel(
        yield* reviseDiscoveryFieldGrant(empty, { ...labelGrant, expectedRevision: 0, target }),
        { ...categoryLabel, expectedRevision: 0 },
      );
      const request = { target, use: 'DISPLAY' } as const;
      const result = yield* resolveDiscoveryFieldUse(yield* readDiscoveryPublicProfile(snapshot, pin, at), request);
      expect(isGranted(result) && result.text?.text).toBe(categoryLabel.label);
      const retired = yield* setDiscoveryLocalizedLabel(snapshot, {
        ...categoryLabel,
        expectedRevision: 1,
        revision: 2,
        state: 'RETIRED',
      });
      expect(
        isDenied(yield* resolveDiscoveryFieldUse(yield* readDiscoveryPublicProfile(retired, nextPin, at), request)),
      ).toBe(true);
      expect(Schema.is(DiscoveryFieldTargetSchema)({ ...target, resourceType: 'commerce.catalog.category' })).toBe(
        false,
      );
    }),
  );

  it.effect('uses static authority only when the exact authored head does not exist', () =>
    Effect.gen(function* authoredRestriction() {
      const display = { fact: title, target: titleTarget, use: 'DISPLAY' } as const;
      const decision = { ...codeGrant, expectedRevision: 0, target: titleTarget, use: display.use } as const;
      const initial = yield* readDiscoveryPublicProfile(empty, pin, at);
      expect(yield* resolveDiscoveryFieldUse(initial, display)).toMatchObject({ authority: 'STATIC_PRODUCT_FACT' });
      const revoked = yield* reviseDiscoveryFieldGrant(empty, { ...decision, state: 'REVOKED' });
      const restricted = yield* readDiscoveryPublicProfile(revoked, nextPin, at);
      expect(isDenied(yield* resolveDiscoveryFieldUse(restricted, display))).toBe(true);
      expect(yield* resolveDiscoveryFieldUse(restricted, { ...display, use: 'MATCH' })).toMatchObject({
        authority: 'STATIC_PRODUCT_FACT',
      });
      const limited = yield* reviseDiscoveryFieldGrant(revoked, { ...decision, expectedRevision: 1, revision: 2 });
      expect(
        yield* resolveDiscoveryFieldUse(
          yield* readDiscoveryPublicProfile(limited, { ...pin, sourceEpoch: '43' }, at),
          display,
        ),
      ).toMatchObject({ authority: 'AUTHORED', validUntil: after });
      expect(
        isDenied(
          yield* resolveDiscoveryFieldUse(
            yield* readDiscoveryPublicProfile(limited, { ...pin, sourceEpoch: '43' }, after),
            display,
          ),
        ),
      ).toBe(true);
    }),
  );

  it.effect('rejects malformed target tuples at write, snapshot and request boundaries', () =>
    Effect.gen(function* malformedTuples() {
      const labeled = { ...empty, labels: [label] };
      const profile = yield* readDiscoveryPublicProfile(labeled, pin, at);
      yield* Effect.forEach(
        [
          { ...codeGrant, target: { ...codeTarget, field: 'ATTRIBUTE_VALUE' }, use: 'FACET' },
          { ...labelGrant, target: { ...brandTarget, field: 'CATEGORY_LABEL' } },
          { ...codeGrant, target: { ...codeTarget, memberVariantId: anotherId } },
          { ...codeGrant, target: { ...codeTarget, resourceType: 'commerce.catalog.product' } },
          { ...codeGrant, target: { ...codeTarget, language: 'cs' } },
        ] as const,
        (grant) =>
          Effect.gen(function* rejectAtBoundaries() {
            expect(
              Schema.is(DiscoveryAuthorityInvalid)(
                yield* reviseDiscoveryFieldGrant(labeled, { ...grant, expectedRevision: 0 }).pipe(Effect.flip),
              ),
            ).toBe(true);
            expect(
              Schema.is(DiscoveryAuthorityInvalid)(
                yield* readDiscoveryPublicProfile({ ...labeled, grants: [grant] }, pin, at).pipe(Effect.flip),
              ),
            ).toBe(true);
            expect(
              Schema.is(DiscoveryAuthorityInvalid)(
                yield* resolveDiscoveryFieldUse(profile, { target: grant.target, use: grant.use }).pipe(Effect.flip),
              ),
            ).toBe(true);
          }),
        { concurrency: 1 },
      );
      const target = {
        ...codeTarget,
        resourceId: anotherId,
        resourceType: 'commerce.catalog.package-definition',
      } as const;
      const codes = yield* reviseDiscoveryFieldGrant(
        { ...empty, grants: [codeGrant] },
        { ...codeGrant, expectedRevision: 0, grantId: anotherId, target },
      );
      const codeProfile = yield* readDiscoveryPublicProfile(codes, pin, at);
      expect(isGranted(yield* resolveDiscoveryFieldUse(codeProfile, { target, use: 'LOOKUP' }))).toBe(true);
      expect(isGranted(yield* resolveDiscoveryFieldUse(codeProfile, { target: codeTarget, use: 'LOOKUP' }))).toBe(true);
      expect(
        Schema.is(DiscoveryAuthorityInvalid)(
          yield* resolveDiscoveryFieldUse(codeProfile, { fact: title, target: codeTarget, use: 'LOOKUP' }).pipe(
            Effect.flip,
          ),
        ),
      ).toBe(true);
    }),
  );

  it.effect('uses the source epoch of the pinned basis as revision, independently of the bounded heads', () =>
    Effect.gen(function* pinnedRevision() {
      const pageA = { ...empty, grants: [codeGrant] };
      const pageB = { ...empty, grants: [labelGrant], labels: [label] };
      const first = yield* readDiscoveryPublicProfile(pageA, pin, at);
      expect(first.revision).toBe(pin.sourceEpoch);
      expect((yield* readDiscoveryPublicProfile(pageB, pin, at)).revision).toBe(first.revision);
      expect((yield* readDiscoveryPublicProfile(empty, pin, at)).revision).toBe(first.revision);
      const otherInventory = { ...pin, inventoryEpoch: '10', nextBoundary: '2026-12-05T00:00:00.000000Z' };
      expect((yield* readDiscoveryPublicProfile(pageA, otherInventory, at)).revision).toBe(pin.sourceEpoch);
      const changedPageB = yield* setDiscoveryLocalizedLabel(pageB, {
        ...label,
        expectedRevision: 1,
        revision: 2,
        state: 'RETIRED',
      });
      // The next pin is supplied by the owner; this does not exercise database advancement.
      const next = yield* readDiscoveryPublicProfile(pageA, nextPin, at);
      expect((yield* readDiscoveryPublicProfile(changedPageB, nextPin, at)).revision).toBe(next.revision);
      expect(next.revision).toBe(nextPin.sourceEpoch);
      expect(yield* resolveDiscoveryFieldUse(next, { target: codeTarget, use: 'LOOKUP' })).toMatchObject({
        revision: nextPin.sourceEpoch,
      });
      yield* Effect.forEach(
        [
          { ...pin, tenantId: anotherId },
          { ...pin, sourceEpoch: '01' },
          { ...pin, publicProfile: pin.sourceEpoch },
        ],
        (invalidPin) =>
          readDiscoveryPublicProfile(pageA, invalidPin, at).pipe(
            Effect.flip,
            Effect.tap((failure) =>
              Effect.sync(() => expect(Schema.is(DiscoveryAuthorityInvalid)(failure)).toBe(true)),
            ),
          ),
      );
    }),
  );

  it.effect('rejects special-purpose locale tags as evidence of actual language', () =>
    Effect.gen(function* actualLanguage() {
      const profile = yield* readDiscoveryPublicProfile(empty, pin, at);
      expect(
        isGranted(yield* resolveDiscoveryFieldUse(profile, { fact: title, target: titleTarget, use: 'DISPLAY' })),
      ).toBe(true);
      yield* Effect.forEach(
        ['mis', 'mis-CZ', 'MiS-CZ', 'mul', 'mul-CZ', 'MUL-CZ', 'und', 'und-CZ', 'zxx', 'zxx-Latn'],
        (locale) =>
          Effect.gen(function* rejectNonLanguage() {
            const target = { ...titleTarget, language: locale };
            expect(
              Schema.is(DiscoveryAuthorityInvalid)(
                yield* resolveDiscoveryFieldUse(profile, {
                  fact: { ...title, locale, target },
                  target,
                  use: 'DISPLAY',
                }).pipe(Effect.flip),
              ),
            ).toBe(true);
            const invalidLabel = { ...label, locale };
            const invalidGrant = { ...labelGrant, target: { ...brandTarget, language: locale } };
            expect(
              Schema.is(DiscoveryAuthorityInvalid)(
                yield* setDiscoveryLocalizedLabel(empty, { ...invalidLabel, expectedRevision: 0 }).pipe(Effect.flip),
              ),
            ).toBe(true);
            expect(
              Schema.is(DiscoveryAuthorityInvalid)(
                yield* reviseDiscoveryFieldGrant(empty, { ...invalidGrant, expectedRevision: 0 }).pipe(Effect.flip),
              ),
            ).toBe(true);
            expect(
              Schema.is(DiscoveryAuthorityInvalid)(
                yield* readDiscoveryPublicProfile({ ...empty, labels: [invalidLabel] }, pin, at).pipe(Effect.flip),
              ),
            ).toBe(true);
            expect(
              Schema.is(DiscoveryAuthorityInvalid)(
                yield* readDiscoveryPublicProfile({ ...empty, grants: [invalidGrant] }, pin, at).pipe(Effect.flip),
              ),
            ).toBe(true);
            expect(
              Schema.is(DiscoveryAuthorityInvalid)(
                yield* resolveDiscoveryFieldUse(profile, {
                  fact: { ...title, locale },
                  target: titleTarget,
                  use: 'DISPLAY',
                }).pipe(Effect.flip),
              ),
            ).toBe(true);
          }),
      );
    }),
  );

  it.effect('requires positive language evidence for definition values without adding a grant dimension', () =>
    Effect.gen(function* definitionValues() {
      const target = { ...codeTarget, attributeDefinitionId: anotherId, field: 'ATTRIBUTE_VALUE' } as const;
      const localized = { ...target, language: 'cs' };
      const grant = { ...codeGrant, target, use: 'FACET' } as const;
      const profile = yield* readDiscoveryPublicProfile(
        { ...empty, grants: [grant, { ...grant, grantId: anotherId, target: localized }] },
        pin,
        at,
      );
      expect(isDenied(yield* resolveDiscoveryFieldUse(profile, { target, use: 'FACET' }))).toBe(true);
      expect(isDenied(yield* resolveDiscoveryFieldUse(profile, { target: localized, use: 'FACET' }))).toBe(true);
      expect(
        yield* resolveDiscoveryFieldUse(profile, {
          fact: { ...title, target: localized },
          target: localized,
          use: 'FACET',
        }),
      ).toMatchObject({ text: { text: title.text } });
      expect(
        isGranted(yield* resolveDiscoveryFieldUse(profile, { target, use: 'FACET', valueLanguage: 'NONLINGUISTIC' })),
      ).toBe(true);
    }),
  );

  it.effect('matches grant language even when the changed Variant request has its own exact SET text', () =>
    Effect.gen(function* exactGrantLanguage() {
      const target = { ...codeTarget, field: 'VARIANT_TITLE', language: 'cs' } as const;
      const profile = yield* readDiscoveryPublicProfile({ ...empty, grants: [{ ...labelGrant, target }] }, pin, at);
      expect(
        isGranted(yield* resolveDiscoveryFieldUse(profile, { fact: { ...title, target }, target, use: 'DISPLAY' })),
      ).toBe(true);
      const english = { ...target, language: 'en' };
      expect(
        isDenied(
          yield* resolveDiscoveryFieldUse(profile, {
            fact: { ...title, locale: 'en', target: english, text: 'Oak table' },
            target: english,
            use: 'DISPLAY',
          }),
        ),
      ).toBe(true);
    }),
  );
});
