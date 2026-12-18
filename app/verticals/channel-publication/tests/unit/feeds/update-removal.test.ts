import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { selectionPartOfKey } from '../../../src/domain/items.ts';
import { RECEIVER_CLAIM, RECEIVER_SEMANTICS, reconcileOffers } from '../../../src/feeds/update-removal.ts';
import type { OfferExclusion } from '../../../src/offers/exclusion.ts';
import { OfferExternalIdSchema, OfferIdentityKeySchema, identityOf } from '../../../src/offers/external-id.ts';
import type { OfferIdentity } from '../../../src/offers/external-id.ts';
import { otherTarget, target } from '../domain/fixtures.ts';
import {
  ABSENT,
  builtOf,
  contextOf,
  digestLayer,
  documentOf,
  offer,
  registrationOf,
  runFeed,
  selectionOf,
  stoppedOf,
  uuid,
} from '../../support/feed-world.fixture.ts';
import { feedItemsOf, textOf } from '../../support/xml-wellformed.ts';

/*
 * #1733: what an update and a removal mean for a full feed that a recipient pulls. D27 issues complete documents and
 * states its own issuance only; nothing here claims that a recipient imported a document or removed an offer. Owners are
 * test-only answers: a D27-layer proof, not an integrated PASS.
 */

const sel = (n: number, patch: Partial<Parameters<typeof selectionOf>[0]> = {}) =>
  selectionOf({ variantId: uuid(200 + n), ...patch });
const identity = (selection: ReturnType<typeof sel>) => identityOf(selection).pipe(Effect.provide(digestLayer));
const held = (id: OfferIdentity, targetId: string = target) => ({
  externalId: id.externalId,
  identityKey: id.identityKey,
  targetId,
});
const heureka = contextOf('HEUREKA');
const ids = (document: string) => feedItemsOf(document).map((item) => textOf(item, 'ITEM_ID'));

const pack = (n: number) => sel(1, { packageOptionRevisionId: uuid(n) });

describe('Receiver semantics are recorded as documented or not (#1733)', () => {
  it('states removal by absence as documented for Google only and an empty document as documented for nobody', () => {
    expect(RECEIVER_SEMANTICS.GOOGLE_MERCHANT.absenceRemovesOffer).toBe('DOCUMENTED');
    expect(RECEIVER_SEMANTICS.HEUREKA.absenceRemovesOffer).toBe('NOT_DOCUMENTED');
    expect(RECEIVER_SEMANTICS.ZBOZI.absenceRemovesOffer).toBe('NOT_DOCUMENTED');
    for (const semantics of Object.values(RECEIVER_SEMANTICS)) {
      expect(semantics.emptyDocument).toBe('NOT_DOCUMENTED');
      expect(semantics.evidence).toMatch(/https:\/\//u);
    }
    expect(RECEIVER_CLAIM).toBe('OWN_ISSUANCE_ONLY');
  });
});

describe('Which offers a new document adds, keeps and ends (#1733)', () => {
  it.effect('keeps the id of an offer whose price, name or stock changed and ends nothing', () =>
    Effect.gen(function* update() {
      const before = yield* identity(sel(1));
      const first = yield* runFeed(heureka, [offer(sel(1))]);
      const updated = yield* runFeed(heureka, [offer(sel(1), { price: '199.00' })], { held: [held(before)] });
      expect(ids(documentOf(updated))).toEqual(ids(documentOf(first)));
      expect(builtOf(updated).report.changes).toEqual({ added: [], ended: [], retained: [before.identityKey] });
      expect(documentOf(updated)).toContain('199.00');
    }),
  );

  it.effect('ends an offer that is gone from a proven-complete inventory, with its cause, and lists it no more', () =>
    Effect.gen(function* removal() {
      const gone = yield* identity(sel(1));
      const stays = yield* identity(sel(2));
      const result = yield* runFeed(heureka, [offer(sel(2))], { held: [held(gone), held(stays)] });
      expect(builtOf(result).report.changes.ended).toEqual([
        { cause: 'NOT_IN_COMPLETE_INVENTORY', externalId: gone.externalId, identityKey: gone.identityKey },
      ]);
      expect(ids(documentOf(result))).toEqual([stays.externalId]);
    }),
  );

  it.effect('gives the cause when an owner or the Tenant ends an offer, and when the format cannot carry it', () =>
    Effect.gen(function* causes() {
      const [owner, tenant, format] = yield* Effect.all([identity(sel(1)), identity(sel(2)), identity(sel(3))], {
        concurrency: 3,
      });
      const result = yield* runFeed(
        heureka,
        [
          offer(sel(1), { price: ABSENT }),
          offer(sel(2)),
          offer(sel(3), { availability: 'UNAVAILABLE' }),
          offer(sel(4)),
        ],
        {
          entries: [{ kind: 'EXCLUSION', subjectKey: selectionPartOfKey(tenant.identityKey), value: {} }],
          held: [held(owner), held(tenant), held(format)],
        },
      );
      expect(
        Object.fromEntries(builtOf(result).report.changes.ended.map(({ cause, identityKey }) => [identityKey, cause])),
      ).toEqual({
        [format.identityKey]: 'FORMAT_REFUSAL',
        [owner.identityKey]: 'OWNER_ABSENCE',
        [tenant.identityKey]: 'TENANT_EXCLUSION',
      });
    }),
  );

  it.effect('treats a pack that changed from 10 to 8 as a new offer, ends the old one and names its successor', () =>
    Effect.gen(function* material() {
      const old = yield* identity(pack(10));
      const next = yield* identity(pack(8));
      expect(next.externalId).not.toBe(old.externalId);
      const result = yield* runFeed(heureka, [offer(pack(8))], { held: [held(old)] });
      expect(builtOf(result).report.changes).toEqual({
        added: [next.identityKey],
        ended: [
          {
            cause: 'MATERIAL_SUCCESSOR',
            externalId: old.externalId,
            identityKey: old.identityKey,
            successor: next.identityKey,
          },
        ],
        retained: [],
      });
      expect(ids(documentOf(result))).toEqual([next.externalId]);
      expect(documentOf(result)).not.toContain(old.externalId);
    }),
  );

  it.effect("does not end an offer of another target and keeps a target out of another target's changes", () =>
    Effect.gen(function* targets() {
      const mine = yield* identity(sel(1));
      const theirs = yield* identity(sel(2));
      const result = yield* runFeed(heureka, [offer(sel(1))], { held: [held(mine), held(theirs, otherTarget)] });
      expect(builtOf(result).report.changes.ended).toEqual([]);
      expect(builtOf(result).report.changes.retained).toEqual([mine.identityKey]);
    }),
  );

  it.effect('excludes an offer from one target only: another target of the Tenant keeps listing it', () =>
    Effect.gen(function* oneTarget() {
      const excluded = yield* identity(sel(1));
      const offers = [offer(sel(1)), offer(sel(2))];
      const withExclusion = yield* runFeed(heureka, offers, {
        entries: [{ kind: 'EXCLUSION', subjectKey: selectionPartOfKey(excluded.identityKey), value: {} }],
      });
      const other = yield* runFeed(heureka, offers, {
        registration: registrationOf('HEUREKA', { sourceKey: 'second' }),
      });
      expect(builtOf(withExclusion).outcome.itemCount).toBe(1);
      expect(builtOf(other).outcome.itemCount).toBe(2);
    }),
  );
});

describe('No document means no change (#1733)', () => {
  it.effect('ends nothing when the inventory dropped from 100 to 30 because the traversal was incomplete', () =>
    Effect.gen(function* incomplete() {
      const many = Array.from({ length: 30 }, (_unused, index) => offer(sel(index)));
      for (const world of [
        { traversal: 'incomplete' },
        { completeness: 'not-established' },
        { traversal: 'down' },
      ] as const) {
        const result = yield* runFeed(heureka, many, { world });
        expect(stoppedOf(result).reason).toBeDefined();
      }
    }),
  );

  it.effect('never issues an empty full document, so no recipient can read one as "remove everything"', () =>
    Effect.gen(function* empty() {
      const previous = yield* identity(sel(1));
      const result = yield* runFeed(heureka, [], { held: [held(previous)] });
      const stopped = stoppedOf(result);
      expect(stopped.reason).toBe('NO_ELIGIBLE_ITEMS');
      // The operator is told that the held offer ended and why, though no document is issued.
      expect(stopped.report?.ended?.map(({ cause, key }) => [cause, key])).toEqual([
        ['NOT_IN_COMPLETE_INVENTORY', previous.identityKey],
      ]);
    }),
  );
});

const identityOfKey = (key: string): OfferIdentity => ({
  externalId: OfferExternalIdSchema.make(key.repeat(32)),
  identityKey: OfferIdentityKeySchema.make(key),
  selection: sel(1),
});

describe('reconcileOffers on identities alone (#1733)', () => {
  it('classifies added, retained and ended offers', () => {
    const changes = reconcileOffers({
      held: [
        { externalId: 'id-a', identityKey: 'a', targetId: target },
        { externalId: 'id-b', identityKey: 'b', targetId: target },
      ],
      listed: [identityOfKey('b'), identityOfKey('c')],
      withheld: new Map<string, OfferExclusion>(),
    });
    expect(changes.added).toEqual(['c']);
    expect(changes.retained).toEqual(['b']);
    expect(changes.ended.map(({ identityKey }) => identityKey)).toEqual(['a']);
  });
});

const heldKeys = (...keys: readonly string[]) =>
  keys.map((key) => ({ externalId: `id-${key}`, identityKey: key, targetId: target }));
const listedIdentities = (...keys: readonly string[]): OfferIdentity[] =>
  keys.map((key) => ({
    externalId: OfferExternalIdSchema.make('a'.repeat(32)),
    identityKey: OfferIdentityKeySchema.make(key),
    selection: sel(1),
  }));

const reconcile = (keysHeld: readonly string[], keysListed: readonly string[]) =>
  reconcileOffers({
    held: heldKeys(...keysHeld),
    listed: listedIdentities(...keysListed),
    withheld: new Map<string, OfferExclusion>(),
  }).ended;

describe('A successor is named only when it is unique (#1733)', () => {
  it('names the successor when one form of a Variant ended and exactly one new form appeared', () => {
    expect(reconcile(['offer|p|v|pack10'], ['offer|p|v|pack8'])).toEqual([
      {
        cause: 'MATERIAL_SUCCESSOR',
        externalId: 'id-offer|p|v|pack10',
        identityKey: 'offer|p|v|pack10',
        successor: 'offer|p|v|pack8',
      },
    ]);
  });

  it('claims no successor when two new forms of the Variant appeared', () => {
    const ended = reconcile(['offer|p|v|pack10'], ['offer|p|v|pack8', 'offer|p|v|pack6']);
    expect(ended.map(({ cause }) => cause)).toEqual(['SUCCESSOR_UNKNOWN']);
    expect(ended.map((item) => 'successor' in item)).toEqual([false]);
  });

  it('claims no successor when two held forms of the Variant ended and one new form appeared', () => {
    const ended = reconcile(['offer|p|v|pack10', 'offer|p|v|pack12'], ['offer|p|v|pack8']);
    expect(ended.map(({ cause }) => cause)).toEqual(['SUCCESSOR_UNKNOWN', 'SUCCESSOR_UNKNOWN']);
    expect(ended.some((item) => 'successor' in item)).toBe(false);
  });

  it('keeps the held form that is still listed out of the candidates and names the other one', () => {
    const ended = reconcile(['offer|p|v|pack10', 'offer|p|v|pack12'], ['offer|p|v|pack12', 'offer|p|v|pack8']);
    expect(ended).toEqual([
      {
        cause: 'MATERIAL_SUCCESSOR',
        externalId: 'id-offer|p|v|pack10',
        identityKey: 'offer|p|v|pack10',
        successor: 'offer|p|v|pack8',
      },
    ]);
  });

  it('does not take a new offer of another Variant for a successor', () => {
    expect(reconcile(['offer|p|v|pack10'], ['offer|p|w|pack8']).map(({ cause }) => cause)).toEqual([
      'NOT_IN_COMPLETE_INVENTORY',
    ]);
  });
});
