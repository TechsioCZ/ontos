import { Effect, Option } from 'effect';
import type { Duration } from 'effect';

import { driveWork, recordProbes, snapshot } from './drill.mts';
import type { DrillProbe, DrillProduct } from './drill.mts';
import type { GuestRead } from './outcomes.mts';
import type { ProjectionOperator, ProjectionTuple } from './projection.mts';
import { check, record } from './report.mts';

/*
 * G1 #1697: fill Search from empty without knowing item IDs, on DEV. The storefront's slices are built again by a
 * REBUILD: a new generation that starts empty and is filled by traversing Catalog from ROOT, never from a list of IDs,
 * while the previous generation keeps serving until the new one is sealed. RETIRE cannot empty a live slice (Customer
 * Context keeps an eligible storefront serving), so the drill does not use it. Before the REBUILD the Guest finds the
 * run Product, the run Category and each Demo article it is given; after it, the rebuilt slices serve and the same
 * questions find the same Product, Category and articles. The drill ends with the storefront serving again, or FAILs.
 */

export const COLD_FILL = 'G1 fill from empty';

export interface ColdFillInput {
  /** Words that find a Demo article in the full search Content group (`--article-query`). */
  readonly articles: readonly DrillProbe[];
  readonly category: Option.Option<DrillProbe>;
  readonly operator: ProjectionOperator;
  readonly product: DrillProduct;
  readonly read: GuestRead;
  readonly timeout: Duration.Duration;
  readonly tuple: ProjectionTuple;
}

export const runColdFill = (input: ColdFillInput) =>
  Effect.gen(function* coldFill() {
    const productProbe: DrillProbe = {
      label: `run Product ${input.product.query}`,
      query: input.product.query,
      target: { id: input.product.productId, kind: 'product' },
    };
    const probes = [productProbe, ...Option.toArray(input.category), ...input.articles];
    const before = yield* snapshot(input.read, probes, input.timeout);
    const driven = yield* driveWork({
      kind: 'REBUILD',
      label: COLD_FILL,
      operator: input.operator,
      product: input.product,
      read: input.read,
      scope: { kind: 'tuple', tuple: input.tuple },
      settles: 'every slice of the storefront is built again from an empty generation and serves',
      timeout: input.timeout,
    });
    if (Option.isNone(driven)) {
      return;
    }
    const after = yield* snapshot(input.read, probes, input.timeout);
    yield* recordProbes(COLD_FILL, probes, before, after);
    if (Option.isNone(input.category)) {
      yield* record(
        check('storefront', `${COLD_FILL}: the run Category is found again`, 'BLOCKED', {
          expected: 'the run Category assigned to the run Product and its current word',
        }),
      );
    }
    if (input.articles.length === 0) {
      yield* record(
        check('storefront', `${COLD_FILL}: a Demo article is found again`, 'BLOCKED', {
          expected: '--article-query: a word that finds a published Demo article in full search',
        }),
      );
    }
  });
