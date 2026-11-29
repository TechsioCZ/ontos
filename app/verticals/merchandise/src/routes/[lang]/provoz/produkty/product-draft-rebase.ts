// After a save someone else's change refused: the product is read again, then the draft's own changes go over the
// version they saved. A draft that overlaps nothing they changed is saved again at once; one that does waits behind
// the conflict message until "Načíst aktuální verzi" puts the operator's values over the fresh version.
import type { SaveState } from '@app/admin-ui';
import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import type { DraftMerge } from './product-draft-merge.ts';

/** Rebased saves of one draft that go out by themselves; a catalogue that keeps changing leaves it to the operator. */
const AUTOMATIC_REBASES = 3;

/**
 * A save refused because the product changed since the version it named: the draft version it was based on and that
 * product version (`productVersionOf`). `save` came from a save and is saved again once rebased, unless it overlaps someone else's change;
 * `keep` came from "Načíst aktuální verzi" and is only put back; `held` overlaps and waits for that button.
 */
export interface Refusal<V> {
  readonly base: V;
  readonly from: number;
  readonly mode: 'held' | 'keep' | 'save';
}

/** What a save refused over someone else's change records: the next read rebases the draft and saves it again. */
export const refusedSave = <V>(base: V, from: number): Refusal<V> => ({ base, from, mode: 'save' });

export interface DraftRebaseOptions<V> {
  /** The version the draft is based on and the product version its save names, for a conflict no save recorded. */
  readonly current: () => Omit<Refusal<V>, 'mode'>;
  /** Puts the operator's draft over the newer server version; `base` is the version the draft was based on. */
  readonly merge: (base: V, mine: V, theirs: V) => DraftMerge<V>;
  /** Re-reads the product. */
  readonly onReload: () => void;
  /** The latest refusal published by the form's save (`refusedSave`). Each save publishes a distinct refusal. */
  readonly refusal: Readonly<RefObject<Refusal<V> | undefined>>;
  /** The product version the page read (`productVersionOf`); a refused save waits for a newer one. */
  readonly revision: number;
  /** The Save button of this draft generation. `take` replaces it with the new generation's button. */
  readonly save: () => void;
  /** The product as the page has it now, in the draft's shape. */
  readonly server: V;
  /** The page still shows a read older than this form's last save: nothing is rebased until the newer read lands. */
  readonly stale: boolean;
  readonly status: SaveState;
  /** Continues from `server` (the conflict ends) with `merged` as the unsaved draft, based on the page's revision. */
  readonly take: (server: V, merged: V) => void;
  /** The form's draft. */
  readonly value: V;
}

/**
 * Rebases a draft after a refused save and returns "Načíst aktuální verzi". Call it after the form's draft hook: a
 * rebased draft is saved in an effect that has to run after the draft controller took the new draft in its own.
 */
export const useDraftRebase = <V>(options: DraftRebaseOptions<V>): (() => void) => {
  const { current, merge, onReload, refusal, revision, save, server, stale, status, take, value } = options;
  const rebases = useRef(0);
  const seen = useRef<Refusal<V> | null>(null);
  const pending = useRef<Refusal<V> | null>(null);
  const retryFrom = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (status === 'saved') {
      rebases.current = 0;
    }
    if (retryFrom.current !== null && retryFrom.current !== save) {
      // The successor form has committed and taken the merged draft. Never submit the refused generation.
      retryFrom.current = null;
      save();
      return;
    }
    const latest = refusal.current;
    if (latest !== undefined && latest !== seen.current) {
      seen.current = latest;
      pending.current = latest;
    }
    const conflict = pending.current;
    if (conflict === null || stale || revision <= conflict.from || status === 'saving') {
      return;
    }
    if (status !== 'conflict') {
      // Discarded, or typed back to the confirmed version.
      pending.current = null;
      return;
    }
    if (conflict.mode === 'held') {
      return;
    }
    const { merged, overlap } = merge(conflict.base, value, server);
    if (conflict.mode === 'save') {
      if (overlap || rebases.current >= AUTOMATIC_REBASES) {
        pending.current = { ...conflict, mode: 'held' };
        return;
      }
      rebases.current += 1;
      retryFrom.current = save;
    }
    pending.current = null;
    take(server, merged);
  }, [merge, refusal, revision, save, server, stale, status, take, value]);

  return () => {
    rebases.current = 0;
    retryFrom.current = null;
    const latest = refusal.current ?? null;
    const conflict = (latest === seen.current ? pending.current : latest) ?? current();
    seen.current = latest;
    if (!stale && revision > conflict.from) {
      pending.current = null;
      take(server, merge(conflict.base, value, server).merged);
    } else {
      pending.current = { ...conflict, mode: 'keep' };
      onReload();
    }
  };
};
