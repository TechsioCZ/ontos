import { describe, expect, it } from 'effect-rstest';
import { Effect } from 'effect';

import { offerVariantKey, selectionPartOfKey } from '../../../src/domain/items.ts';
import { droppedFrom } from '../../../src/lifecycle/item-records.ts';
import { offerIdentityKey } from '../../../src/offers/external-id.ts';
import { REPORT_MAX_ENTRIES } from '../../../src/ports/output-builder.ts';
import {
  ABSENT,
  builtOf,
  contextOf,
  offer,
  runFeed,
  selectionOf,
  stoppedOf,
  uuid,
} from '../../support/feed-world.fixture.ts';
import { target } from '../domain/fixtures.ts';

/*
 * What a feed build hands the lifecycle item by item (#1734, #1742): every offer it lists and every offer it keeps out,
 * also the ones its bounded report only counts.
 */

const heureka = contextOf('HEUREKA');
const offers = (count: number, patch: Parameters<typeof offer>[1] = {}) =>
  Array.from({ length: count }, (_unused, index) => offer(selectionOf({ variantId: uuid(index + 1000) }), patch));

describe('The per-item record of a feed build', () => {
  it.effect('names every withheld offer past the report bound, and every listed one', () =>
    Effect.gen(function* everyOffer() {
      const withheld = REPORT_MAX_ENTRIES + 10;
      const stopped = stoppedOf(yield* runFeed(heureka, offers(withheld, { price: ABSENT })));
      expect(stopped.report?.withheld).toHaveLength(REPORT_MAX_ENTRIES);
      expect(new Set(stopped.items?.findings.map(({ key }) => key)).size).toBe(withheld);
      expect(stopped.items?.listed).toEqual([]);

      const built = builtOf(yield* runFeed(heureka, offers(3)));
      expect(built.outcome.items?.listed).toHaveLength(3);
      expect(new Set(built.outcome.items?.listed.map(({ digest }) => digest)).size).toBe(3);
    }),
  );

  it.effect('leaves a held offer of a Variant the Catalog cannot judge in doubt, unless the Tenant excludes it', () =>
    Effect.gen(function* unestablished() {
      const lost = selectionOf({ variantId: uuid(9) });
      const key = offerIdentityKey(lost);
      const variantKey = offerVariantKey(lost.productId, lost.variantId);
      const options = {
        held: [{ externalId: 'a'.repeat(32), identityKey: key, targetId: target }],
        world: { notEstablished: [{ productId: lost.productId, variantId: lost.variantId }] },
      };

      const built = builtOf(yield* runFeed(heureka, offers(1), options));
      expect(built.report.changes.ended).toEqual([]);
      expect(built.outcome.items?.findings).toEqual([
        { key: variantKey, list: 'missing', reason: 'CATALOG_NOT_ESTABLISHED' },
      ]);
      expect(droppedFrom([key], built.outcome.items ?? { findings: [], listed: [] })).toEqual({
        unverified: [key],
        withdrawn: false,
      });

      const excluded = builtOf(
        yield* runFeed(heureka, offers(1), {
          ...options,
          entries: [{ kind: 'EXCLUSION', subjectKey: selectionPartOfKey(key), value: {} }],
        }),
      );
      expect(excluded.report.changes.ended.map(({ cause }) => cause)).toEqual(['TENANT_EXCLUSION']);
      expect(droppedFrom([key], excluded.outcome.items ?? { findings: [], listed: [] })).toEqual({
        unverified: [],
        withdrawn: true,
      });
    }),
  );

  it.effect('ends a held offer of a deselected configuration although the Catalog cannot judge its Variant', () =>
    Effect.gen(function* deselected() {
      const lost = selectionOf({
        configuration: { choices: [{ choiceKey: 'colour', value: 'red' }], meaningRevisionId: uuid(31) },
        configurationRevisionId: uuid(31),
        variantId: uuid(9),
      });
      const key = offerIdentityKey(lost);
      const built = builtOf(
        yield* runFeed(heureka, offers(1), {
          held: [{ externalId: 'a'.repeat(32), identityKey: key, targetId: target }],
          world: { notEstablished: [{ productId: lost.productId, variantId: lost.variantId }] },
        }),
      );
      expect(built.report.changes.ended.map(({ cause }) => cause)).toEqual(['TENANT_EXCLUSION']);
      expect(droppedFrom([key], built.outcome.items ?? { findings: [], listed: [] })).toEqual({
        unverified: [],
        withdrawn: true,
      });
    }),
  );
});
