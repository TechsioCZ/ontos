import { describe, expect, it } from 'effect-rstest';
import {
  referenceStatusOf,
  resolveReference,
} from '../../src/routes/[lang]/prodej/prilezitosti/pipeline-reference-labels.ts';
import type { LoadState } from '../../src/routes/[lang]/prodej/prilezitosti/pipeline-references.ts';

interface Person {
  readonly fullName: string;
}

const ownerId = '0196a8a0-0000-7000-8000-0000000000b1';
const otherId = '0196a8a0-0000-7000-8000-0000000000b2';
const people = new Map<string, Person>([[ownerId, { fullName: 'Vedení Nájempark' }]]);
const reference = (state: LoadState<readonly Person[]>, id: string) =>
  resolveReference(state.status === 'ready' ? people : new Map<string, Person>(), referenceStatusOf(state), id);

// A module the person may not open answers the reference read with a refusal (the shell's gateway fails a denied
// audience before any request), so the read settles as an error.
const refused: LoadState<readonly Person[]> = { cause: { status: 403 }, status: 'error' };

describe('opportunity reference labels', () => {
  it('settles a refused or failed reference read as unavailable instead of a loading dash', () => {
    expect(referenceStatusOf(refused)).toBe('unavailable');
    expect(reference(refused, ownerId).kind).toBe('unavailable');
    expect(reference(refused, otherId).kind).toBe('unavailable');
  });

  it('keeps the dash only while the read is still running', () => {
    expect(referenceStatusOf({ status: 'loading' })).toBe('loading');
    expect(reference({ status: 'loading' }, ownerId).kind).toBe('loading');
  });

  it('names a readable reference and calls a missing one unknown only after the list loaded', () => {
    const ready: LoadState<readonly Person[]> = { items: [...people.values()], status: 'ready' };
    expect(referenceStatusOf(ready)).toBe('ready');
    expect(reference(ready, ownerId)).toEqual({ item: people.get(ownerId), kind: 'found' });
    expect(reference(ready, otherId).kind).toBe('unknown');
  });
});
