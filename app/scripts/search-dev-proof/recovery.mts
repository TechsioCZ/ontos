import { Effect, Option } from 'effect';
import type { Duration } from 'effect';

import { askProbe, driveWork, recordProbes, snapshot } from './drill.mts';
import type { DrillProbe, DrillProduct, ProbeAnswer } from './drill.mts';
import type { GuestRead } from './outcomes.mts';
import type { ProjectionOperator } from './projection.mts';
import { check, record } from './report.mts';
import type { ProofVerdict } from './report.mts';

/*
 * G6 #1702 and H4 #1707 on DEV: lose the storefront index and recover it, with recorded verdicts. A RECOVER fences the
 * Demo seller: Search closes every serving lane of the seller (the index is lost to every Guest of it) and rebuilds
 * every slice from the owners' Current inventory and its own stored configuration, never from a list of IDs. Before
 * the loss each probe question is answered once: the run Product, the run Category, each Demo article, the run's own
 * synonym (activated just before by lexicon.mts) and the run's no-results word. While Search recovers,
 * every Guest answer must be honest (H4 lost index): the Product, a lane catching up or a declared 503, never a
 * complete answer without the published Product, never an undeclared 5xx, never a problem with results. Afterwards
 * every slice of the seller serves again from a run begun after the loss, and every probe answers as before: the
 * synonyms come back from Search's own Lexicon, a retired synonym does not come back, and nothing withdrawn returns.
 * Independent operator windows in owner-drill.mts cover the H4 owner outages.
 */

export const RECOVERY = 'G6 recovery after a lost index';
export const LOST_INDEX = 'H4 lost index';

/** A complete HTTP 200 answer with no Product, Category or Content. */
const completeEmpty = (answer: Option.Option<ProbeAnswer>) =>
  Option.exists(
    answer,
    (found) => found.complete && found.productIds.length + found.categoryIds.length + found.contentIds.length === 0,
  );

/** Nothing before and nothing after; BLOCKED when the word was not answered empty before the loss. */
const emptyVerdict = (before: Option.Option<ProbeAnswer>, after: Option.Option<ProbeAnswer>): ProofVerdict => {
  if (!completeEmpty(before)) {
    return 'BLOCKED';
  }
  return completeEmpty(after) ? 'PASS' : 'FAIL';
};

export interface RetiredWords {
  readonly alias: string | undefined;
  readonly word: string | undefined;
}
export interface RecoveryInput {
  readonly articles: readonly DrillProbe[];
  readonly category: Option.Option<DrillProbe>;
  /** The run's no-results word: a complete empty answer before, a complete empty answer after. */
  readonly noResults: string;
  readonly operator: ProjectionOperator;
  readonly product: DrillProduct;
  readonly read: GuestRead;
  readonly retired: RetiredWords;
  readonly synonyms: readonly DrillProbe[];
  readonly timeout: Duration.Duration;
  readonly wordForm: DrillProbe;
}

export const runRecoveryDrill = (input: RecoveryInput) =>
  Effect.gen(function* recovery() {
    const productProbe: DrillProbe = {
      label: `run Product ${input.product.query}`,
      query: input.product.query,
      target: { id: input.product.productId, kind: 'product' },
    };
    const probes = [
      productProbe,
      input.wordForm,
      ...Option.toArray(input.category),
      ...input.articles,
      ...input.synonyms,
    ];
    const before = yield* snapshot(input.read, probes, input.timeout);
    const emptyBefore = yield* askProbe(input.read, input.noResults, input.timeout);
    const retired = [
      { label: 'retired synonym', query: input.retired.alias },
      { label: 'retired text Product', query: input.retired.word },
    ];
    const observe = (query: string | undefined) =>
      query === undefined ? Effect.succeed(Option.none<ProbeAnswer>()) : askProbe(input.read, query, input.timeout);
    const originals = yield* Effect.forEach(retired, ({ query }) => observe(query), { concurrency: 1 });
    const driven = yield* driveWork({
      kind: 'RECOVER',
      label: LOST_INDEX,
      operator: input.operator,
      product: input.product,
      read: input.read,
      scope: { kind: 'seller' },
      settles: 'every slice of the Demo seller serves again from a generation built after the loss',
      timeout: input.timeout,
    });
    for (const [index, { label, query }] of retired.entries()) {
      const answer = Option.isSome(driven) ? yield* observe(query) : Option.none<ProbeAnswer>();
      yield* record(
        check(
          'storefront',
          `${RECOVERY}: ${label} stays absent`,
          Option.isSome(driven) ? emptyVerdict(originals[index] ?? Option.none(), answer) : 'BLOCKED',
          { expected: `Successful ${label} retirement, complete empty answers before and after a RECOVER request` },
        ),
      );
    }
    if (Option.isSome(driven)) {
      const after = yield* snapshot(input.read, probes, input.timeout);
      yield* recordProbes(RECOVERY, probes, before, after);
      const emptyAfter = yield* askProbe(input.read, input.noResults, input.timeout);
      yield* record(
        check(
          'storefront',
          `${RECOVERY}: the no-results word still finds nothing`,
          emptyVerdict(emptyBefore, emptyAfter),
          {
            expected: 'a complete HTTP 200 answer with no hit before and after the recovery',
            fields: { after: completeEmpty(emptyAfter), before: completeEmpty(emptyBefore) },
          },
        ),
      );
      if (input.synonyms.length === 0) {
        yield* record(
          check('storefront', `${RECOVERY}: Lexicon synonyms answer as before`, 'BLOCKED', {
            expected: 'the run synonym active and naming the run Product with a SYNONYM match before the loss',
          }),
        );
      }
    }
  });
