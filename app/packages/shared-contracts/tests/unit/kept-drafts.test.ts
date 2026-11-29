// @rstest-environment happy-dom
import { Deferred, Effect, Fiber, Option, Predicate } from 'effect';
import { afterEach, beforeEach, describe, expect, it, rstest } from 'effect-rstest';

import type { KeptDraftRef } from '../../src/kept-drafts.ts';
import {
  claimKeptDraft,
  hasKeptDraft,
  keepDraftOnReload,
  keptDraft,
  persistKeptDraft,
  reloadKeepingDrafts,
} from '../../src/kept-drafts.ts';

const entries = new Map<string, string>();
const blocked = { read: false, write: false };
const storage: Storage = {
  clear: () => entries.clear(),
  getItem: (key) => {
    if (blocked.read) {
      throw new Error('Storage is blocked');
    }
    return entries.get(key) ?? null;
  },
  key: (index) => [...entries.keys()][index] ?? null,
  get length() {
    return entries.size;
  },
  removeItem: (key) => {
    if (blocked.write) {
      throw new Error('Storage is blocked');
    }
    entries.delete(key);
  },
  setItem: (key, value) => {
    if (blocked.write) {
      throw new Error('Storage is blocked');
    }
    entries.set(key, value);
  },
};

const stockAddress = { key: 'stock', pathname: '/products' };
const variantAddress = { key: 'variant', pathname: '/products' };
let stockRef: KeptDraftRef;
let variantRef: KeptDraftRef;

// Discard only the real document's page cache, as F5 does. The new document claims new submission owners.
const discardDocumentCache = () => {
  const registry = Object.getOwnPropertyDescriptor(document, 'ontosKeptDrafts');
  if (Predicate.isMap(registry?.value)) {
    registry.value.clear();
  }
  stockRef = claimKeptDraft(stockAddress);
  variantRef = claimKeptDraft(variantAddress);
};
const movement = {
  command: { delta: 3, reason: 'RECEIPT' },
  effectId: 'effect-1',
  expectedRevision: 7,
  idempotencyKey: 'projection-1',
};
const stockSnapshot = () => movement;
interface CyclicSnapshot {
  self?: CyclicSnapshot;
}

beforeEach(() => {
  entries.clear();
  blocked.read = false;
  blocked.write = false;
  rstest.stubGlobal('sessionStorage', storage);
  rstest.stubGlobal('location', { pathname: '/products', reload: rstest.fn() });
  discardDocumentCache();
});
afterEach(() => {
  rstest.unstubAllGlobals();
  rstest.useRealTimers();
});

describe('pending owner-write checkpoints', () => {
  it('survives ordinary F5, restoration before mount, registration, another F5 and the draft timeout', () => {
    rstest.useFakeTimers();
    rstest.setSystemTime(new Date('2026-11-29T01:00:00Z'));
    expect(persistKeptDraft(stockRef, stockSnapshot)).toBe(true);
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual(movement);
    expect(hasKeptDraft('stock')).toBe(true);
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual(movement);
    keepDraftOnReload('stock', () => {});
    expect(hasKeptDraft('stock')).toBe(false);
    rstest.setSystemTime(new Date('2026-11-29T02:00:00Z'));
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual(movement);
  });

  it('updates only the named intent and clears it only on explicit confirmed closure', () => {
    expect(persistKeptDraft(stockRef, stockSnapshot)).toBe(true);
    expect(persistKeptDraft(variantRef, () => ({ effectId: 'effect-2' }))).toBe(true);
    const advanced = { ...movement, expectedRevision: 8, idempotencyKey: 'projection-2' };
    expect(persistKeptDraft(stockRef, () => advanced)).toBe(true);
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual(advanced);
    expect(persistKeptDraft(stockRef)).toBe(true);
    expect(hasKeptDraft('stock')).toBe(false);
    discardDocumentCache();
    expect(keptDraft('stock')).toBeUndefined();
    expect(keptDraft('variant')).toEqual({ effectId: 'effect-2' });
  });

  it('does not let release-reload snapshots overwrite a newer durable intent', () => {
    expect(persistKeptDraft(stockRef, stockSnapshot)).toBe(true);
    keepDraftOnReload('stock', () => ({ effectId: 'stale-render' }));
    keepDraftOnReload('description', () => ({ text: 'Unsaved text' }));
    reloadKeepingDrafts();
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual(movement);
    expect(keptDraft('description')).toEqual({ text: 'Unsaved text' });
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual(movement);
    expect(keptDraft('description')).toBeUndefined();
  });

  it('normalizes optional fields through JSON before preserving the checkpoint', () => {
    const next = Option.getOrUndefined(Option.none<string>());
    expect(persistKeptDraft(stockRef, () => ({ ...movement, next }))).toBe(true);
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual(movement);
  });

  it('fails closed if storage cannot be read, without replacing another pending entry', () => {
    expect(persistKeptDraft(stockRef, stockSnapshot)).toBe(true);
    const before = [...entries];
    blocked.read = true;
    discardDocumentCache();
    expect(persistKeptDraft(variantRef, () => ({ effectId: 'effect-2' }))).toBe(false);
    expect([...entries]).toEqual(before);
    blocked.read = false;
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual(movement);
  });

  it('retains the original checkpoint after a failed update or failed clear', () => {
    expect(persistKeptDraft(stockRef, stockSnapshot)).toBe(true);
    blocked.write = true;
    expect(persistKeptDraft(stockRef, () => ({ ...movement, effectId: 'effect-2' }))).toBe(false);
    expect(persistKeptDraft(stockRef)).toBe(false);
    blocked.write = false;
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual(movement);
    expect(persistKeptDraft(stockRef)).toBe(true);
    discardDocumentCache();
    expect(keptDraft('stock')).toBeUndefined();
  });

  it('does not replace unreadable pending data with an empty page', () => {
    const checkpointKey = 'ontos:kept-drafts:pending:/products';
    entries.set(checkpointKey, '{unreadable');
    discardDocumentCache();
    expect(persistKeptDraft(stockRef, stockSnapshot)).toBe(false);
    expect(entries.get(checkpointKey)).toBe('{unreadable');
  });

  it('rejects a non-serializable intent before replacing a valid checkpoint', () => {
    expect(persistKeptDraft(stockRef, stockSnapshot)).toBe(true);
    const cyclic: CyclicSnapshot = {};
    cyclic.self = cyclic;
    expect(persistKeptDraft(stockRef, () => cyclic)).toBe(false);
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual(movement);
  });

  it('restores a pending intent after unmount without requiring a document reload', () => {
    expect(persistKeptDraft(stockRef, stockSnapshot)).toBe(true);
    const unregister = keepDraftOnReload('stock', () => {});
    expect(hasKeptDraft('stock')).toBe(false);
    unregister();
    expect(keptDraft('stock')).toEqual(movement);
    const unregisterAgain = keepDraftOnReload('stock', () => {});
    unregisterAgain();
    expect(keptDraft('stock')).toEqual(movement);
  });

  it('keeps checkpoints page-local across SPA navigation in the same document', () => {
    expect(persistKeptDraft(stockRef, stockSnapshot)).toBe(true);
    rstest.stubGlobal('location', { pathname: '/other', reload: rstest.fn() });
    expect(hasKeptDraft('stock')).toBe(false);
    expect(
      persistKeptDraft(claimKeptDraft({ key: 'stock', pathname: '/other' }), () => ({ effectId: 'other-page' })),
    ).toBe(true);
    rstest.stubGlobal('location', { pathname: '/products', reload: rstest.fn() });
    expect(keptDraft('stock')).toEqual(movement);
    expect(persistKeptDraft(stockRef)).toBe(true);
    rstest.stubGlobal('location', { pathname: '/other', reload: rstest.fn() });
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual({ effectId: 'other-page' });
  });

  it.effect('keeps a late owner reply and completion bound to the originating page after navigation', () =>
    Effect.gen(function* lateOwnerReply() {
      const origin = claimKeptDraft({ key: 'stock', pathname: globalThis.location.pathname });
      expect(persistKeptDraft(origin, stockSnapshot)).toBe(true);
      const unregister = keepDraftOnReload('stock', stockSnapshot);
      const reply = yield* Deferred.make<boolean>();
      const completed = yield* Deferred.await(reply).pipe(
        Effect.andThen(
          Effect.sync(() => {
            expect(persistKeptDraft(origin, () => ({ ...movement, expectedRevision: 8 }))).toBe(true);
            expect(hasKeptDraft('stock')).toBe(true);
            expect(keptDraft('stock')).toEqual({ effectId: 'destination-effect' });
            expect(persistKeptDraft(origin)).toBe(true);
          }),
        ),
        Effect.forkChild,
      );
      rstest.stubGlobal('location', { pathname: '/other', reload: rstest.fn() });
      unregister();
      expect(
        persistKeptDraft(claimKeptDraft({ key: 'stock', pathname: '/other' }), () => ({
          effectId: 'destination-effect',
        })),
      ).toBe(true);
      yield* Deferred.succeed(reply, true);
      yield* Fiber.join(completed);
      discardDocumentCache();
      expect(keptDraft('stock')).toEqual({ effectId: 'destination-effect' });
      rstest.stubGlobal('location', { pathname: '/products', reload: rstest.fn() });
      expect(hasKeptDraft('stock')).toBe(false);
      discardDocumentCache();
      expect(hasKeptDraft('stock')).toBe(false);
    }),
  );

  it('does not let an original late reply update or clear a newer submission on the same form', () => {
    const original = stockRef;
    expect(persistKeptDraft(original, stockSnapshot)).toBe(true);
    const replay = claimKeptDraft(stockAddress);
    expect(persistKeptDraft(replay, stockSnapshot)).toBe(true);
    expect(persistKeptDraft(replay)).toBe(true);
    const newer = claimKeptDraft(stockAddress);
    expect(persistKeptDraft(newer, () => ({ ...movement, effectId: 'effect-2' }))).toBe(true);
    const before = [...entries];
    expect(persistKeptDraft(original)).toBe(false);
    expect(persistKeptDraft(original, stockSnapshot)).toBe(false);
    expect(persistKeptDraft(replay)).toBe(false);
    expect([...entries]).toEqual(before);
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual({ ...movement, effectId: 'effect-2' });
  });

  it('does not let a completed submission resurrect its own closed checkpoint', () => {
    expect(persistKeptDraft(stockRef, stockSnapshot)).toBe(true);
    expect(persistKeptDraft(stockRef)).toBe(true);
    expect(persistKeptDraft(stockRef, stockSnapshot)).toBe(false);
    expect(persistKeptDraft(stockRef)).toBe(false);
    discardDocumentCache();
    expect(hasKeptDraft('stock')).toBe(false);
  });

  it('refuses to promise persistence when session storage is unavailable', () => {
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      get: () => {
        throw new Error('Session storage is unavailable');
      },
    });
    discardDocumentCache();
    expect(persistKeptDraft(stockRef, stockSnapshot)).toBe(false);
  });
});
