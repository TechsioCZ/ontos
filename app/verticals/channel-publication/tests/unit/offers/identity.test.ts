import { Effect, Result, Schema } from 'effect';
import type { Digest } from 'effect/crypto';
import { describe, expect, it } from 'effect-rstest';

import {
  OfferExternalIdSchema,
  OfferIdentityKeySchema,
  findExternalIdCollisions,
  identityOf,
  offerIdentityKey,
} from '../../../src/offers/external-id.ts';
import { OfferSelectionSchema, selectionPartOfKey } from '../../../src/domain/items.ts';
import { parseXml, childrenNamed, textOf } from '../../support/xml-wellformed.ts';
import {
  ABSENT,
  builtOf,
  configurationOf,
  contextOf,
  digestLayer,
  documentOf,
  exclusionLabel,
  offer,
  runFeed,
  selectionOf,
  uuid,
} from '../../support/feed-world.fixture.ts';
import { otherTarget, target } from '../domain/fixtures.ts';

/*
 * #1729: the stable identity of an exported offer. These tests prove the D27 layer against test-only owner answers
 * (`tests/support/feed-world.fixture.ts`); they are not an integrated PASS.
 */

const provide = <A>(effect: Effect.Effect<A, never, Digest.Digest>) => effect.pipe(Effect.provide(digestLayer));

const idsOf = (xml: string, tag: string): readonly string[] =>
  childrenNamed(parseXml(xml), tag === 'g:id' ? 'channel' : 'SHOPITEM').flatMap((node) =>
    tag === 'g:id' ? childrenNamed(node, 'item').map((item) => textOf(item, 'g:id') ?? '') : [textOf(node, tag) ?? ''],
  );

describe('External offer id (#1729)', () => {
  it.effect('is the pinned one-way function of the identity key and of nothing else', () =>
    Effect.gen(function* pinned() {
      const selection = selectionOf();
      const first = yield* provide(identityOf(selection));
      // sha256 of "ontos-offer-external-id-v1|<percent-encoded key>", first 32 hex digits, computed outside this code base.
      expect(first.externalId).toBe('5b22608dd1c97cd9901f61f254930416');
      expect(first.identityKey).toBe(offerIdentityKey(selection));
      expect(offerIdentityKey(selection)).toBe(`offer|${uuid(1)}|${uuid(11)}||||1|piece`);
    }),
  );

  it.effect('changes with any part of the identity key and with no other input', () =>
    Effect.gen(function* inputs() {
      const base = yield* provide(identityOf(selectionOf()));
      const same = yield* provide(identityOf({ ...selectionOf(), quantity: { amount: '1', unit: 'piece' } }));
      expect(same.externalId).toBe(base.externalId);
      const changed = yield* Effect.forEach(
        [
          selectionOf({ productId: uuid(2) }),
          selectionOf({ variantId: uuid(12) }),
          selectionOf({ quantity: { amount: '1', unit: 'pieces' } }),
          selectionOf({ quantity: { amount: '2', unit: 'piece' } }),
        ],
        (selection) => provide(identityOf(selection)),
      );
      expect(changed.map(({ externalId }) => externalId)).not.toContain(base.externalId);
      expect(new Set(changed.map(({ externalId }) => externalId)).size).toBe(changed.length);
    }),
  );

  it.effect('gives two Variants of one Product, and a pack versus loose pieces, different ids', () =>
    Effect.gen(function* distinct() {
      const base = selectionOf();
      const ids = yield* Effect.forEach(
        [
          base,
          selectionOf({ variantId: uuid(12) }),
          selectionOf({ packageOptionRevisionId: uuid(21), quantity: { amount: '1', unit: 'pack' } }),
          selectionOf({ quantity: { amount: '5', unit: 'piece' } }),
          selectionOf({ setCompositionRevisionId: uuid(31) }),
          selectionOf(configurationOf(41)),
        ],
        (selection) => provide(identityOf(selection)),
      );
      expect(new Set(ids.map(({ externalId }) => externalId)).size).toBe(ids.length);
    }),
  );

  it.effect('fits the id alphabet and length of every recipient', () =>
    Effect.gen(function* fits() {
      const { externalId } = yield* provide(identityOf(selectionOf()));
      // Heureka ITEM_ID allows 36 characters, the Google id 50.
      expect(externalId.length).toBeLessThanOrEqual(36);
      expect(externalId.length).toBeLessThanOrEqual(50);
      // Zbozi ITEM_ID alphabet.
      expect(externalId).toMatch(/^[0-9a-zA-Z_-]+$/u);
    }),
  );
});

describe('Material change of the saleable thing (#1729)', () => {
  const pack10 = selectionOf({ packageOptionRevisionId: uuid(21), quantity: { amount: '1', unit: 'pack' } });
  const pack8 = selectionOf({ packageOptionRevisionId: uuid(22), quantity: { amount: '1', unit: 'pack' } });

  it('treats a successor revision of a package or set, another quantity basis and another variant as new offers', () => {
    const key = offerIdentityKey;
    expect(key(pack10)).toBe(
      key(selectionOf({ packageOptionRevisionId: uuid(21), quantity: { amount: '1', unit: 'pack' } })),
    );
    for (const changed of [
      pack8,
      selectionOf({ setCompositionRevisionId: uuid(31) }),
      selectionOf({ quantity: { amount: '5', unit: 'piece' } }),
      selectionOf({ variantId: uuid(12) }),
    ]) {
      expect(key(changed)).not.toBe(key(selectionOf()));
    }
    expect(key(pack10)).not.toBe(key(pack8));
  });

  it.effect('gives the 8 piece successor of a 10 piece pack a new id and keeps the old one out of the document', () =>
    Effect.gen(function* successor() {
      const context = contextOf('HEUREKA');
      const before = yield* runFeed(context, [offer(pack10)]);
      const after = yield* runFeed(context, [offer(pack8)]);
      const oldId = idsOf(documentOf(before), 'ITEM_ID');
      const newId = idsOf(documentOf(after), 'ITEM_ID');
      expect(oldId).toHaveLength(1);
      expect(newId).toHaveLength(1);
      expect(newId[0]).not.toBe(oldId[0]);
      expect(documentOf(after)).not.toContain(oldId.join(','));
      expect(documentOf(before)).not.toContain(newId.join(','));
    }),
  );

  it.effect('keeps the id when only name, price, address or availability change', () =>
    Effect.gen(function* ordinary() {
      const context = contextOf('HEUREKA');
      const selection = selectionOf();
      const before = yield* runFeed(context, [offer(selection, { price: '120.00' })]);
      const after = yield* runFeed(context, [
        offer(selection, {
          address: 'https://obchod.cz/novy/odkaz',
          description: { brandName: 'Acme', name: 'Renamed thing' },
          price: '110.00',
        }),
      ]);
      expect(idsOf(documentOf(after), 'ITEM_ID')).toEqual(idsOf(documentOf(before), 'ITEM_ID'));
      expect(documentOf(after)).not.toBe(documentOf(before));
    }),
  );
});

const choices = [
  { choiceKey: 'length', unitId: uuid(61), value: '5' },
  { choiceKey: 'colour', value: 'RAL 7016' },
] as const;
/** A configured Selection: the definition revision it was validated against, its choices and their attested meaning. */
const configuredAs = (definition: number, chosen: Parameters<typeof configurationOf>[1], meaning = 41) =>
  selectionOf(configurationOf(definition, chosen, meaning));

describe('Configuration identity: what the choices mean, not which definition validated them (#1729)', () => {
  const base = configuredAs(41, choices);

  it('keeps the identity across a relabelled or reordered definition revision the Catalog attests equivalent', () => {
    expect(offerIdentityKey(configuredAs(42, choices))).toBe(offerIdentityKey(base));
    expect(offerIdentityKey(configuredAs(43, choices.toReversed()))).toBe(offerIdentityKey(base));
  });

  it('is a new identity for another choice, value, Unit or a meaning the Catalog does not attest', () => {
    const [length, colour] = choices;
    const changed = [
      configuredAs(42, [length]),
      configuredAs(42, [{ ...length, value: '6' }, colour]),
      configuredAs(42, [{ ...length, unitId: uuid(62) }, colour]),
      configuredAs(42, [length, { ...colour, choiceKey: 'frame-colour' }]),
      // The same texts, but the Catalog states that they mean something else since this definition.
      configuredAs(42, choices, 42),
      selectionOf(),
    ];
    const keys = changed.map(offerIdentityKey);
    expect(keys).not.toContain(offerIdentityKey(base));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it.effect('publishes one id before and after a label-only revision, under the selection the Tenant made once', () =>
    Effect.gen(function* relabelled() {
      const entries = [
        { kind: 'PRODUCT_CONFIGURATION_SELECTION', subjectKey: offerIdentityKey(base), value: {} },
      ] as const;
      const before = yield* runFeed(contextOf('HEUREKA'), [offer(base)], { entries });
      const after = yield* runFeed(contextOf('HEUREKA'), [offer(configuredAs(42, choices))], { entries });
      expect(idsOf(documentOf(after), 'ITEM_ID')).toEqual(idsOf(documentOf(before), 'ITEM_ID'));
    }),
  );

  it('refuses a configured selection without what it means, and choices that repeat one key', () => {
    const decode = Schema.decodeUnknownResult(OfferSelectionSchema);
    const [length] = choices;
    expect(Result.isFailure(decode({ ...selectionOf(), configurationRevisionId: uuid(41) }))).toBe(true);
    expect(Result.isFailure(decode({ ...selectionOf(), ...configurationOf(41, [length, length]) }))).toBe(true);
    const oversized = Array.from({ length: 8 }, (_, n) => ({ choiceKey: `k${String(n)}`, value: 'v'.repeat(200) }));
    expect(Result.isFailure(decode({ ...selectionOf(), ...configurationOf(41, oversized) }))).toBe(true);
    expect(Result.isSuccess(decode({ ...selectionOf(), ...configurationOf(41, choices) }))).toBe(true);
  });
});

describe('Export coverage and its limits (#1729)', () => {
  it.effect('exports two eligible Variants as two offers with their own ids', () =>
    Effect.gen(function* twoVariants() {
      const result = yield* runFeed(contextOf('GOOGLE_MERCHANT'), [
        offer(selectionOf({ variantId: uuid(11) })),
        offer(selectionOf({ variantId: uuid(12) })),
      ]);
      expect(new Set(idsOf(documentOf(result), 'g:id')).size).toBe(2);
    }),
  );

  it.effect('invents no Package Option for a quantity shorthand and enumerates nothing the Catalog did not list', () =>
    Effect.gen(function* shorthand() {
      // The Catalog lists the Variant with its quantity basis; a carton of 10 is only a way to type 10 pieces.
      const result = yield* runFeed(contextOf('GOOGLE_MERCHANT'), [offer(selectionOf())]);
      expect(builtOf(result).outcome.itemCount).toBe(1);
    }),
  );

  it.effect('exports an owner-valid configuration only when the Tenant selected it, and enumerates no other', () =>
    Effect.gen(function* explicit() {
      const configured = selectionOf(configurationOf(41));
      const identityKey = offerIdentityKey(configured);
      const world = [offer(selectionOf()), offer(configured, { address: 'https://obchod.cz/p/configured' })];
      const unselected = builtOf(yield* runFeed(contextOf('GOOGLE_MERCHANT'), world));
      expect(unselected.outcome.itemCount).toBe(1);
      expect(unselected.report.withheld.map(({ exclusion }) => exclusionLabel(exclusion))).toEqual([
        'CONFIGURATION_NOT_SELECTED',
      ]);
      const selected = builtOf(
        yield* runFeed(contextOf('GOOGLE_MERCHANT'), world, {
          entries: [{ kind: 'PRODUCT_CONFIGURATION_SELECTION', subjectKey: identityKey, value: {} }],
        }),
      );
      expect(selected.outcome.itemCount).toBe(2);
    }),
  );

  it.effect('lists neither of two offers the owner gives one address, and says why', () =>
    Effect.gen(function* oneAddress() {
      const address = 'https://obchod.cz/p/shared';
      const result = yield* runFeed(contextOf('ZBOZI'), [
        offer(selectionOf(), { address }),
        offer(selectionOf({ quantity: { amount: '1', unit: 'pack' } }), { address }),
        offer(selectionOf({ variantId: uuid(12) })),
      ]);
      expect(builtOf(result).report.withheld.map(({ exclusion }) => exclusionLabel(exclusion))).toEqual([
        'FORMAT_REFUSED:FIELD_INVALID',
        'FORMAT_REFUSED:FIELD_INVALID',
      ]);
      expect(documentOf(result)).not.toContain(address);
    }),
  );

  it.effect('does not fabricate a link: an offer without an exact public address is withheld with its reason', () =>
    Effect.gen(function* noLink() {
      const result = yield* runFeed(contextOf('ZBOZI'), [
        offer(selectionOf(), { address: ABSENT }),
        offer(selectionOf({ variantId: uuid(12) })),
      ]);
      expect(builtOf(result).report.withheld.map(({ exclusion }) => exclusionLabel(exclusion))).toEqual([
        'OWNER_ABSENT:ADDRESS',
      ]);
      expect(documentOf(result)).not.toContain(uuid(11));
    }),
  );

  it.effect('retains the identity of an excluded offer without issuing it, and never gives its id to another', () =>
    Effect.gen(function* excluded() {
      const gone = selectionOf();
      const kept = selectionOf({ variantId: uuid(12) });
      const entries = [
        { kind: 'EXCLUSION', subjectKey: selectionPartOfKey(offerIdentityKey(gone)), value: {} },
      ] as const;
      const result = yield* runFeed(contextOf('HEUREKA'), [offer(gone), offer(kept)], { entries });
      const goneIdentity = yield* provide(identityOf(gone));
      const [withheld] = builtOf(result).report.withheld;
      expect(withheld?.identity.externalId).toBe(goneIdentity.externalId);
      expect(withheld === undefined ? '' : exclusionLabel(withheld.exclusion)).toBe('TENANT_EXCLUDED');
      expect(documentOf(result)).not.toContain(goneIdentity.externalId);
    }),
  );

  it.effect('keeps one Google id for one offer in two language targets, each built from its own answers', () =>
    Effect.gen(function* languages() {
      const selection = selectionOf();
      const czech = yield* runFeed(contextOf('GOOGLE_MERCHANT', { language: 'cs' }), [offer(selection)]);
      const slovak = yield* runFeed(contextOf('GOOGLE_MERCHANT', { language: 'sk' }), [
        offer(selection, { description: { brandName: 'Acme', description: 'Pevna vec.', name: 'Vec' } }),
      ]);
      expect(idsOf(documentOf(czech), 'g:id')).toEqual(idsOf(documentOf(slovak), 'g:id'));
      expect(documentOf(czech)).toContain('A sturdy thing.');
      expect(documentOf(slovak)).toContain('Pevna vec.');
    }),
  );
});

const hex = (digit: string) => OfferExternalIdSchema.make(digit.repeat(32));

const identity = (key: string, digit: string) => ({
  externalId: hex(digit),
  identityKey: OfferIdentityKeySchema.make(key),
  selection: selectionOf(),
});

describe('Collisions are refused, never worked around (#1729, #1732)', () => {
  it('finds two offers with one id in one build, a key another target holds and a key held for another item', () => {
    const [sameBuild] = findExternalIdCollisions([identity('a', 'a'), identity('b', 'a')], [], target);
    expect(sameBuild?.kind).toBe('SAME_BUILD');
    const [otherTargetHolds] = findExternalIdCollisions(
      [identity('a', 'a')],
      [{ externalId: hex('a'), identityKey: 'a', targetId: otherTarget }],
      target,
    );
    expect(otherTargetHolds?.kind).toBe('OTHER_TARGET');
    const [otherItem] = findExternalIdCollisions(
      [identity('a', 'a')],
      [{ externalId: hex('a'), identityKey: 'b', targetId: target }],
      target,
    );
    expect(otherItem?.kind).toBe('OTHER_ITEM_OF_THIS_TARGET');
  });

  it('does not take the offer holding its own key for a collision', () => {
    expect(
      findExternalIdCollisions(
        [identity('a', 'a')],
        [{ externalId: hex('a'), identityKey: 'a', targetId: target }],
        target,
      ),
    ).toEqual([]);
  });
});
