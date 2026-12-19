import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ConfigProvider, DateTime, Effect, Layer, Predicate } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import type { FeedContext, SitemapContext } from '../../../src/domain/context.ts';
import { GenerationAttemptIdSchema, PublicationTenantIdSchema } from '../../../src/domain/identifiers.ts';
import { contentScopeOfCategory, RECORD_CATEGORIES, RECORD_CLASSIFICATION } from '../../../src/lifecycle/evidence.ts';
import type { RecordCategory } from '../../../src/lifecycle/evidence.ts';
import { OutputBuilders } from '../../../src/ports/output-builder.ts';
import type { BuildOutcome } from '../../../src/ports/output-builder.ts';
import { RetentionRulesPort, RetentionRulesPortUnavailable } from '../../../src/ports/retention-rules.ts';
import type { RetentionRulesAnswer } from '../../../src/ports/retention-rules.ts';
import { RECORD_CONTROLLERS_VARIABLE } from '../../../src/refresh/record-controller.ts';
import { RetentionEvaluatedBuildersLive } from '../../../src/refresh/retention-evaluation.ts';
import { expectTagged } from '../../support/tagged.ts';
import { epoch, feedContext, invalidations, legalEntity, sitemapContext, target, version } from '../domain/fixtures.ts';

/*
 * Every build report says which approved rule covers this module's records, and what is owed where none does (#1734,
 * #1737). An output is built only while every category that may refer to a person has one; a stop is never held back.
 */

const uuid = '99999999-9999-4999-8999-999999999999';

const request = (context: FeedContext | SitemapContext) => ({
  activationEpoch: epoch(1),
  attemptId: GenerationAttemptIdSchema.make(uuid),
  configurationVersion: version(1),
  context,
  invalidationSequenceSeen: invalidations(0),
  targetId: target,
  tenantId: PublicationTenantIdSchema.make(uuid),
});

const unreported: Extract<BuildOutcome, { readonly _tag: 'NotBuilt' }> = {
  _tag: 'NotBuilt',
  code: 'TEST',
  detail: 'A test build that stops',
  evidence: [],
  reason: 'BUILDER_NOT_AVAILABLE',
};
const reported: BuildOutcome = { ...unreported, report: { ineligible: [], missing: [], withoutLastmod: [] } };

const artifactsBuilt: Extract<BuildOutcome, { readonly _tag: 'Built' }> = {
  _tag: 'Built',
  artifacts: [
    {
      bytes: new Uint8Array(),
      contentType: 'application/xml; charset=utf-8',
      kind: 'SITEMAP_INDEX',
      name: 'sitemap.xml',
      sha256: '0'.repeat(64),
    },
  ],
  completeness: { _tag: 'SetNotEstablished' },
  evidence: [],
  itemCount: 0,
  items: { findings: [], listed: [] },
  listedAddresses: [],
};

/** A rule of these tests only; no period or rule ships with the release. */
const TEST_APPROVED_RULE = {
  dispositionOutcome: 'RETAIN' as const,
  effectiveFrom: DateTime.makeUnsafe('2026-01-01T00:00:00Z'),
  ruleRef: 'test-only-rule',
  ruleVersion: 1,
};

const personalCategories = RECORD_CATEGORIES.filter(
  (category) => RECORD_CLASSIFICATION[category].personalData === 'POSSIBLE_REFERENCE',
);
const sitemapController = '88888888-8888-4888-8888-888888888888';
const stated = [{ legalEntityId: sitemapController, tenantId: uuid }];

type RuleAnswer = (controller: string, scopes: readonly string[]) => RetentionRulesAnswer;

const evaluated = (
  outcome: BuildOutcome,
  context: FeedContext | SitemapContext,
  {
    answer,
    approved = [],
    controllers = [],
  }: {
    readonly answer?: RuleAnswer;
    readonly approved?: readonly RecordCategory[];
    readonly controllers?: readonly (typeof stated)[number][];
  } = {},
) => {
  const asked: { readonly controller: string; readonly scopes: readonly string[] }[] = [];
  const ruled = new Set(approved.map(contentScopeOfCategory));
  const decorated = RetentionEvaluatedBuildersLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(OutputBuilders, { build: () => Effect.succeed(outcome) }),
        Layer.succeed(RetentionRulesPort, {
          statuses: (controller, scopes) =>
            Effect.sync(() => {
              asked.push({ controller, scopes });
              return (
                answer?.(controller, scopes) ?? {
                  _tag: 'Answered' as const,
                  scopes: scopes.map((contentScopeRef) =>
                    ruled.has(contentScopeRef)
                      ? { contentScopeRef, rule: TEST_APPROVED_RULE, status: 'RULE_APPROVED' as const }
                      : { contentScopeRef, status: 'NO_APPROVED_RULE' as const },
                  ),
                }
              );
            }),
        }),
      ),
    ),
  );
  const variables = { [RECORD_CONTROLLERS_VARIABLE]: JSON.stringify(controllers) };
  return {
    asked,
    result: OutputBuilders.pipe(
      Effect.flatMap((builders) => builders.build(request(context))),
      Effect.provide(decorated),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(variables))),
    ),
  };
};

describe('Retention evaluation of a build (#1734, #1737)', () => {
  it.effect('asks the selling Legal Entity of a feed about every record category and states what is owed', () =>
    Effect.gen(function* feed() {
      const build = evaluated(reported, feedContext(), { controllers: stated });
      const outcome = yield* build.result;
      expect(build.asked).toEqual([{ controller: legalEntity, scopes: RECORD_CATEGORIES.map(contentScopeOfCategory) }]);
      expect(outcome.report?.retention?.covered).toEqual([]);
      expect(outcome.report?.retention?.unresolved).toEqual(
        RECORD_CATEGORIES.map((category) => ({ category, obligation: 'APPLICABLE_RULE_NOT_APPROVED' })),
      );
      // A stop the builder states itself keeps its own reason.
      expectTagged(outcome, 'NotBuilt', { code: 'TEST', reason: 'BUILDER_NOT_AVAILABLE' });
    }),
  );

  it.effect('asks the stated record Controller of the Tenant about what a sitemap leaves behind', () =>
    Effect.gen(function* sitemap() {
      const build = evaluated(artifactsBuilt, sitemapContext(), { approved: personalCategories, controllers: stated });
      const outcome = yield* build.result;
      expect(build.asked.map(({ controller }) => controller)).toEqual([sitemapController]);
      expectTagged(outcome, 'Built');
      expect(outcome.report?.retention?.covered).toEqual(
        personalCategories.map((category) => ({ category, ...TEST_APPROVED_RULE })),
      );
    }),
  );

  it.effect('builds no output while a category that may refer to a person has no approved rule', () =>
    Effect.gen(function* gated() {
      const [first, ...others] = personalCategories;
      const outcome = yield* evaluated(artifactsBuilt, feedContext(), { approved: others }).result;
      expectTagged(outcome, 'NotBuilt', {
        code: 'retention_rule_not_approved',
        detail: `No approved Retention Rule covers these records: ${String(first)}`,
        evidence: [],
        reason: 'MANDATORY_FACT_UNVERIFIABLE',
      });
      expect(outcome).toMatchObject({ items: artifactsBuilt.items });
      expect(outcome.report?.retention?.covered.map(({ category }) => category)).toEqual(others);
    }),
  );

  it.effect('owes a sitemap record to a Controller nobody has named, asks nobody and builds nothing', () =>
    Effect.gen(function* unnamed() {
      for (const controllers of [[], [...stated, ...stated]]) {
        const build = evaluated(artifactsBuilt, sitemapContext(), { approved: personalCategories, controllers });
        const outcome = yield* build.result;
        expect(build.asked).toEqual([]);
        expectTagged(outcome, 'NotBuilt', { code: 'retention_rule_not_approved' });
        expect(new Set(outcome.report?.retention?.unresolved.map(({ obligation }) => obligation))).toEqual(
          new Set(['CONTROLLER_NOT_DETERMINED']),
        );
      }
    }),
  );

  it.effect('holds back no proven empty set, so what left is withdrawn without a rule', () =>
    Effect.gen(function* emptySet() {
      const empty: BuildOutcome = {
        ...unreported,
        code: 'NO_ELIGIBLE_ITEMS',
        reason: 'NO_ELIGIBLE_ITEMS',
        report: { ineligible: [], missing: [], withoutLastmod: [] },
      };
      const outcome = yield* evaluated(empty, feedContext()).result;
      expect(outcome).toMatchObject({ code: 'NO_ELIGIBLE_ITEMS', reason: 'NO_ELIGIBLE_ITEMS' });
    }),
  );

  it.effect('leaves a stop without a report as it is', () =>
    Effect.gen(function* withoutReport() {
      const build = evaluated(unreported, feedContext());
      expect(yield* build.result).toBe(unreported);
      expect(build.asked).toEqual([]);
    }),
  );
});

/*
 * #2244: the mandatory approved retention rules. None is approved in this release (an operator approves them in Privacy), so
 * no output may issue yet; and what is missing blocks that one issuing alone, never a withdrawal, and never turns into a
 * wider public view.
 */
const isNoOutput = (outcome: BuildOutcome) => {
  expectTagged(outcome, 'NotBuilt', { code: 'retention_rule_not_approved', reason: 'MANDATORY_FACT_UNVERIFIABLE' });
  expect(outcome).not.toHaveProperty('artifacts');
  expect(outcome).not.toHaveProperty('listedAddresses');
  // What was found stays with the stop, so staging still sees a published item the build confirms gone.
  expect(outcome).toMatchObject({ items: artifactsBuilt.items });
};

const obligationsOf = (outcome: BuildOutcome) =>
  new Set(outcome.report?.retention?.unresolved.map(({ obligation }) => obligation));

const otherSeller = '77777777-7777-4777-8777-777777777777';
const approvedFor =
  (ruled: string) =>
  (controller: string, scopes: readonly string[]): RetentionRulesAnswer => ({
    _tag: 'Answered',
    scopes: scopes.map((contentScopeRef) =>
      controller === ruled
        ? { contentScopeRef, rule: TEST_APPROVED_RULE, status: 'RULE_APPROVED' as const }
        : { contentScopeRef, status: 'NO_APPROVED_RULE' as const },
    ),
  });
const commercial = (sellingLegalEntityId: string) =>
  feedContext({ commercial: { currency: 'CZK', marketId: uuid, sellingLegalEntityId } });

describe('A missing retention rule blocks only the issuing it affects (#2244)', () => {
  const answers: readonly [string, RuleAnswer, string][] = [
    [
      'two approved rules that conflict',
      (_controller, scopes) => ({
        _tag: 'Answered',
        scopes: scopes.map((contentScopeRef) => ({ contentScopeRef, status: 'CONFLICTING_RULES' as const })),
      }),
      'APPLICABLE_RULES_CONFLICT',
    ],
    [
      'Privacy that cannot be asked',
      () => ({ _tag: 'Unverifiable', detail: 'Privacy did not answer', reason: 'OWNER_UNAVAILABLE' }),
      'RULE_SOURCE_UNAVAILABLE',
    ],
    [
      'an answer that names none of the asked records',
      () => ({ _tag: 'Answered', scopes: [] }),
      'RULE_SOURCE_UNAVAILABLE',
    ],
    [
      'no rule at all',
      (_controller, scopes) => ({
        _tag: 'Answered',
        scopes: scopes.map((contentScopeRef) => ({ contentScopeRef, status: 'NO_APPROVED_RULE' as const })),
      }),
      'APPLICABLE_RULE_NOT_APPROVED',
    ],
  ];

  for (const [name, answer, obligation] of answers) {
    it.effect(`issues no output for ${name}, and states which obligation is owed`, () =>
      Effect.gen(function* blocked() {
        for (const [context, controllers] of [
          [feedContext(), []],
          [sitemapContext(), stated],
        ] as const) {
          const outcome = yield* evaluated(artifactsBuilt, context, { answer, controllers }).result;
          isNoOutput(outcome);
          expect(obligationsOf(outcome)).toEqual(new Set([obligation]));
        }
      }),
    );
  }

  it.effect('issues no output while Privacy is not bound at all, and never reads that as no rule needed', () =>
    Effect.gen(function* unbound() {
      const decorated = RetentionEvaluatedBuildersLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(OutputBuilders, { build: () => Effect.succeed(artifactsBuilt) }),
            RetentionRulesPortUnavailable,
          ),
        ),
      );
      const outcome = yield* OutputBuilders.pipe(
        Effect.flatMap((builders) => builders.build(request(feedContext()))),
        Effect.provide(decorated),
      );
      isNoOutput(outcome);
      expect(obligationsOf(outcome)).toEqual(new Set(['RULE_SOURCE_UNAVAILABLE']));
    }),
  );

  it.effect('blocks the issuing of the Controller without rules and no other', () =>
    Effect.gen(function* perController() {
      const ruled = yield* evaluated(artifactsBuilt, commercial(legalEntity), { answer: approvedFor(legalEntity) })
        .result;
      const unruled = yield* evaluated(artifactsBuilt, commercial(otherSeller), { answer: approvedFor(legalEntity) })
        .result;
      expectTagged(ruled, 'Built');
      isNoOutput(unruled);
    }),
  );

  it.effect('adds a statement to a build with every rule approved and widens nothing it lists', () =>
    Effect.gen(function* approved() {
      for (const context of [feedContext(), sitemapContext()]) {
        const outcome = yield* evaluated(artifactsBuilt, context, {
          approved: RECORD_CATEGORIES,
          controllers: stated,
        }).result;
        expectTagged(outcome, 'Built');
        // The statement of the rules is the only difference: no address, item, artifact or bound is added or dropped.
        if (!Predicate.isTagged(outcome, 'Built')) {
          throw new Error('expected a built output');
        }
        const listed = ({
          artifacts,
          completeness,
          evidence,
          itemCount,
          items,
          listedAddresses,
        }: typeof artifactsBuilt) => ({
          artifacts,
          completeness,
          evidence,
          itemCount,
          items,
          listedAddresses,
        });
        expect(listed(outcome)).toEqual(listed(artifactsBuilt));
        expect(Object.keys(outcome).toSorted()).toEqual([...Object.keys(artifactsBuilt), 'report'].toSorted());
        expect(outcome.report?.retention?.unresolved).toEqual([]);
      }
    }),
  );

  it.effect('does not ask for a rule to withdraw: withdrawal imports no builder and no Retention Rule', () =>
    Effect.sync(() => {
      const root = fileURLToPath(new URL('../../../src/', import.meta.url));
      const importsOf = (file: string): readonly string[] =>
        [...readFileSync(path.join(root, file), 'utf-8').matchAll(/\bfrom\s+'(?<specifier>\.{1,2}\/[^']+)'/gu)].flatMap(
          ({ groups }) =>
            groups?.['specifier'] === undefined
              ? []
              : [path.relative(root, path.resolve(path.dirname(path.join(root, file)), groups['specifier']))],
        );
      // The request, the Action that records it and the worker that proves it: none of them builds an output.
      const withdrawing = [
        'actions/withdraw-target.action.ts',
        'lifecycle/withdrawal.ts',
        'operations/withdrawal-paths.ts',
        'workers/confirm-withdrawal.worker.ts',
      ];
      for (const file of withdrawing) {
        expect(importsOf(file).length, file).toBeGreaterThan(1);
        expect(
          importsOf(file).filter((imported) =>
            /(?:ports\/output-builder|ports\/retention-rules|refresh\/retention-evaluation|owners\/privacy\/|refresh\/batch)/u.test(
              imported,
            ),
          ),
          file,
        ).toEqual([]);
      }
    }),
  );
});
