// @rstest-environment happy-dom
import { Option, Predicate } from 'effect';
import { afterEach, beforeEach, describe, expect, it, rstest } from 'effect-rstest';

import {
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

// Discard only the real document's page cache, as F5 does. Never replace the DOM or the durable storage.
const discardDocumentCache = () => {
  const registry = Object.getOwnPropertyDescriptor(document, 'ontosKeptDrafts');
  if (Predicate.isMap(registry?.value)) {
    registry.value.clear();
  }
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
    expect(persistKeptDraft('stock', stockSnapshot)).toBe(true);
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
    expect(persistKeptDraft('stock', stockSnapshot)).toBe(true);
    expect(persistKeptDraft('variant', () => ({ effectId: 'effect-2' }))).toBe(true);
    const advanced = { ...movement, expectedRevision: 8, idempotencyKey: 'projection-2' };
    expect(persistKeptDraft('stock', () => advanced)).toBe(true);
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual(advanced);
    expect(persistKeptDraft('stock')).toBe(true);
    expect(hasKeptDraft('stock')).toBe(false);
    discardDocumentCache();
    expect(keptDraft('stock')).toBeUndefined();
    expect(keptDraft('variant')).toEqual({ effectId: 'effect-2' });
  });

  it('does not let release-reload snapshots overwrite a newer durable intent', () => {
    expect(persistKeptDraft('stock', stockSnapshot)).toBe(true);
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
    expect(persistKeptDraft('stock', () => ({ ...movement, next }))).toBe(true);
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual(movement);
  });

  it('fails closed if storage cannot be read, without replacing another pending entry', () => {
    expect(persistKeptDraft('stock', stockSnapshot)).toBe(true);
    const before = [...entries];
    blocked.read = true;
    discardDocumentCache();
    expect(persistKeptDraft('variant', () => ({ effectId: 'effect-2' }))).toBe(false);
    expect([...entries]).toEqual(before);
    blocked.read = false;
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual(movement);
  });

  it('retains the original checkpoint after a failed update or failed clear', () => {
    expect(persistKeptDraft('stock', stockSnapshot)).toBe(true);
    blocked.write = true;
    expect(persistKeptDraft('stock', () => ({ ...movement, effectId: 'effect-2' }))).toBe(false);
    expect(persistKeptDraft('stock')).toBe(false);
    blocked.write = false;
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual(movement);
    expect(persistKeptDraft('stock')).toBe(true);
    discardDocumentCache();
    expect(keptDraft('stock')).toBeUndefined();
  });

  it('does not replace unreadable pending data with an empty page', () => {
    const checkpointKey = 'ontos:kept-drafts:pending:/products';
    entries.set(checkpointKey, '{unreadable');
    discardDocumentCache();
    expect(persistKeptDraft('stock', stockSnapshot)).toBe(false);
    expect(entries.get(checkpointKey)).toBe('{unreadable');
  });

  it('rejects a non-serializable intent before replacing a valid checkpoint', () => {
    expect(persistKeptDraft('stock', stockSnapshot)).toBe(true);
    const cyclic: CyclicSnapshot = {};
    cyclic.self = cyclic;
    expect(persistKeptDraft('stock', () => cyclic)).toBe(false);
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual(movement);
  });

  it('restores a pending intent after unmount without requiring a document reload', () => {
    expect(persistKeptDraft('stock', stockSnapshot)).toBe(true);
    const unregister = keepDraftOnReload('stock', () => {});
    expect(hasKeptDraft('stock')).toBe(false);
    unregister();
    expect(keptDraft('stock')).toEqual(movement);
    const unregisterAgain = keepDraftOnReload('stock', () => {});
    unregisterAgain();
    expect(keptDraft('stock')).toEqual(movement);
  });

  it('keeps checkpoints page-local across SPA navigation in the same document', () => {
    expect(persistKeptDraft('stock', stockSnapshot)).toBe(true);
    rstest.stubGlobal('location', { pathname: '/other', reload: rstest.fn() });
    expect(hasKeptDraft('stock')).toBe(false);
    expect(persistKeptDraft('stock', () => ({ effectId: 'other-page' }))).toBe(true);
    rstest.stubGlobal('location', { pathname: '/products', reload: rstest.fn() });
    expect(keptDraft('stock')).toEqual(movement);
    expect(persistKeptDraft('stock')).toBe(true);
    rstest.stubGlobal('location', { pathname: '/other', reload: rstest.fn() });
    discardDocumentCache();
    expect(keptDraft('stock')).toEqual({ effectId: 'other-page' });
  });

  it('refuses to promise persistence when session storage is unavailable', () => {
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      get: () => {
        throw new Error('Session storage is unavailable');
      },
    });
    discardDocumentCache();
    expect(persistKeptDraft('stock', stockSnapshot)).toBe(false);
  });
});
