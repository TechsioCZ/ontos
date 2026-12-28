import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { assessCatalogPreparation } from '../../src/services/cart-candidate.ts';
import type { ProjectedOccurrence } from '../../src/services/cart-candidate.ts';
import { occurrenceId, readyAnswer, selectionOf, tenantId, unitRef } from '../support/cart-owner-fixtures.ts';

/*
 * E29 #1949 H5: the Cart adds no normalization engine of its own. Quantity Normalization is the Catalog's explicit rule;
 * the Cart keeps the requested amount, the Catalog result and the rule it was made under, and never computes an amount.
 */
const sourceRoot = new URL('../../src/', import.meta.url);
const sourceFiles = (directory: URL): URL[] => {
  const found: URL[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      found.push(...sourceFiles(new URL(`${entry.name}/`, directory)));
    } else if (entry.name.endsWith('.ts')) {
      found.push(new URL(entry.name, directory));
    }
  }
  return found;
};

const occurrenceOf = (requested: string): ProjectedOccurrence => ({
  material: true,
  occurrenceId: occurrenceId(1),
  requested: { amount: requested, unitRef },
  selection: selectionOf(1),
});

it.effect('contains no rounding, step or decimal arithmetic on a quantity in its own source (#1949 H5)', () =>
  Effect.sync(() => {
    // The only arithmetic the Cart's source may hold: a sweep slot in time, revision numbers, and exact decimal totals of
    // owner-published amounts. A rounding call or a step computation would be a second normalization engine.
    const forbidden =
      /Math\.(?:round|ceil|floor|trunc)\(|\.toFixed\(|\.toPrecision\(|Number\.parseFloat\(|parseFloat\(/u;
    const allowedTime = fileURLToPath(new URL('sweep/sweep-scheduler.ts', sourceRoot));
    const offenders = sourceFiles(sourceRoot)
      .map((file) => fileURLToPath(file))
      .filter((path) => path !== allowedTime && !path.includes('/src/database/'))
      .filter((path) => forbidden.test(readFileSync(path, 'utf-8')))
      .map((path) => path.slice(path.indexOf('/src/')));
    expect(offenders).toEqual([]);
    expect(forbidden.test(readFileSync(allowedTime, 'utf-8'))).toBe(true);
    expect(readFileSync(allowedTime, 'utf-8')).toContain('SWEEP_TICK_MS');
  }),
);

it.effect(
  'takes the resulting quantity from the Catalog answer verbatim, whatever rule would give another one (#1949 H5)',
  () =>
    Effect.sync(() => {
      const subject = occurrenceOf('2.537');
      // Catalog states 9.00 for 2.537 with step 0.01: no rounding rule of the Cart could produce it, so it is not computed.
      const prepared = assessCatalogPreparation(subject, readyAnswer(subject.selection, '2.537', '9.00'), tenantId);
      expect(prepared).toMatchObject({
        kind: 'PREPARED',
        preparation: { requestedAmount: '2.537', resultingAmount: '9.00', rounding: 'UP', step: '0.01' },
      });
    }),
);

it.effect(
  'invents no resulting quantity when Catalog gives none: nothing is prepared, nothing is rounded (#1949 H5)',
  () =>
    Effect.sync(() => {
      const subject = occurrenceOf('2.537');
      for (const status of ['INVALID', 'STALE', 'UNAVAILABLE', 'UNVERIFIABLE'] as const) {
        const assessed = assessCatalogPreparation(subject, { status }, tenantId);
        expect(assessed.kind).toBe('VERDICT');
        expect(assessed).not.toHaveProperty('preparation');
      }
      const zero = assessCatalogPreparation(subject, readyAnswer(subject.selection, '2.537', '0'), tenantId);
      expect(zero).toMatchObject({ kind: 'VERDICT', verdict: { outcome: 'REJECTED', reason: 'QUANTITY_INVALID' } });
    }),
);
