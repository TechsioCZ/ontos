import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CoreSearchProjectionDocumentSchema } from '../../packages/core-runtime/src/search/projection.ts';
import { CoreSearchStructuredPageRequestSchema } from '../../packages/core-runtime/src/search/structured/contracts.ts';
import {
  LAUNCH_ADJECTIVES,
  LAUNCH_NOUNS,
  LAUNCH_PROFILE,
  judgeLaunchAnswer,
  launchPage,
  launchPopulation,
  launchProduct,
  launchQuestions,
  launchSchedule,
} from '../bench/search-foundation/launch-corpus.mts';
import { documentOf, launchRequest, launchSetup } from '../bench/search-foundation/launch.mts';
import { launchFigures, launchMarkdown, launchVerdict } from '../bench/search-foundation/launch-report.mts';
import type { LaunchAttempt, LaunchGenerationCheck } from '../bench/search-foundation/launch-report.mts';

const small = { products: 1000, variantsPerProduct: 5 };
const tenantId = '00000000-0000-4000-8000-000000000001';
const FIRST_BUILD = 'first build';
const titleWords = (title: string) => title.toLowerCase().split(' ');
const answered = (window: number, elapsedMs: number): LaunchAttempt => ({
  elapsedMs,
  operation: 'full',
  outcome: { kind: 'answered' },
  questionId: 'full-lampa',
  window,
});

describe('search launch benchmark corpus', () => {
  it('keeps every title word apart from every other word by its first three letters', () => {
    const words = [...LAUNCH_NOUNS, ...LAUNCH_ADJECTIVES];
    expect(new Set(words.map((word) => word.slice(0, 3))).size).toBe(words.length);
    expect(words.every((word) => /^[a-z]{3,}$/u.test(word) && !word.startsWith('x'))).toBe(true);
  });

  it('holds the H-PERFORMANCE B population with unique Product, Variant and code identities', () => {
    expect(launchPopulation(LAUNCH_PROFILE)).toEqual({ codes: 1_000_000, products: 100_000, variants: 500_000 });
    const products = launchPage(small, 0, small.products);
    const codes = products.flatMap(({ variants }) => variants.flatMap(({ gtin, sku }) => [gtin, sku]));
    expect(new Set(products.map(({ id }) => id)).size).toBe(small.products);
    expect(new Set(codes).size).toBe(launchPopulation(small).codes);
    expect(launchPage(small, 3, 300)).toHaveLength(100);
  });

  it('derives every oracle the way a brute-force scan of the corpus counts it', () => {
    const products = Array.from({ length: small.products }, (_, ordinal) => launchProduct(ordinal, small));
    for (const question of launchQuestions(small)) {
      const inStock = (product: (typeof products)[number]) =>
        !question.availableOnly || product.variants.some(({ available }) => available);
      const matching = products.filter(
        (product) =>
          inStock(product) &&
          (question.category === undefined || product.categories.includes(question.category)) &&
          (question.text === undefined ||
            question.text.split(' ').every((word) => titleWords(product.title).some((own) => own.startsWith(word)))) &&
          (question.code === undefined ||
            product.variants.some(({ gtin, sku }) => gtin === question.code || sku === question.code)),
      ).length;
      const { expect: expected } = question;
      if (expected.kind === 'hits') {
        expect(expected.hits, question.id).toBe(Math.min(5, matching));
      } else {
        expect(expected.total, question.id).toBe(matching);
      }
      expect(matching, question.id).toBeGreaterThan(0);
    }
  });

  it('judges a short page, a lower total and a missing total as wrong answers', () => {
    const exact = { expect: { kind: 'exact', total: 30 } } as const;
    expect(judgeLaunchAnswer(exact, { hits: 24, total: 30 })).toBeNull();
    expect(judgeLaunchAnswer(exact, { hits: 24, total: 29 })).toContain('expected total 30');
    expect(judgeLaunchAnswer(exact, { hits: 20, total: 30 })).toContain('page of 20');
    expect(judgeLaunchAnswer(exact, { hits: 24, total: null })).toBe('no total');
    const atLeast = { expect: { kind: 'atLeast', total: 30 } } as const;
    expect(judgeLaunchAnswer(atLeast, { hits: 24, total: 31 })).toBeNull();
    expect(judgeLaunchAnswer(atLeast, { hits: 24, total: 29 })).toContain('at least 30');
    expect(judgeLaunchAnswer({ expect: { hits: 5, kind: 'hits' } }, { hits: 4, total: null })).not.toBeNull();
  });

  it('interleaves the three operations and asks the same order in every window', () => {
    const schedule = launchSchedule(launchQuestions(small), 4);
    expect(schedule.map(({ operation }) => operation).slice(0, 6)).toEqual([
      'suggestions',
      'full',
      'listing',
      'suggestions',
      'full',
      'listing',
    ]);
    expect(launchSchedule(launchQuestions(small), 4)).toEqual(schedule);
  });

  it.effect('stages documents and asks reads that Core accepts', () =>
    Effect.gen(function* coreReads() {
      const setup = yield* launchSetup(tenantId);
      for (const product of launchPage(small, 0, 3)) {
        yield* Schema.decodeUnknownEffect(CoreSearchProjectionDocumentSchema)(documentOf(setup.unit, product));
      }
      const operations = new Set<string>();
      for (const question of launchQuestions(small)) {
        operations.add(
          `${question.operation}:${String(question.code !== undefined)}:${String(question.text !== undefined)}`,
        );
        yield* Schema.decodeUnknownEffect(CoreSearchStructuredPageRequestSchema)(launchRequest(setup, question));
      }
      expect([...operations].toSorted()).toEqual([
        'full:false:true',
        'full:true:false',
        'listing:false:false',
        'listing:false:true',
        'suggestions:false:true',
      ]);
    }),
  );
});

describe('search launch benchmark report', () => {
  const expected = launchPopulation(LAUNCH_PROFILE);
  const check = (label: string, override: Partial<LaunchGenerationCheck> = {}): LaunchGenerationCheck => ({
    ...expected,
    durationMs: 600_000,
    engineTotal: expected.products,
    label,
    pages: 400,
    ...override,
  });
  const attempts = [answered(0, 900), answered(0, 700), answered(1, 100), answered(1, 120)];
  const windows = [
    { elapsedMs: 1000, window: 0 },
    { elapsedMs: 500, window: 1 },
  ];
  const environment = {
    cpuModel: 'test CPU',
    cpus: 4,
    inFlight: 50,
    memoryGiB: 16,
    pool: { maxConnections: 40, name: 'search-request' },
    postgres: 'PostgreSQL 18',
    sha: 'abc',
  };

  it('fails on a truncated rebuild or a failed attempt, never on latency alone', () => {
    expect(launchVerdict(expected, [check(FIRST_BUILD), check('replace rebuild')], attempts)).toBe('PASS');
    expect(launchVerdict(expected, [check(FIRST_BUILD, { variants: 499_999 })], attempts)).toBe('FAIL');
    expect(launchVerdict(expected, [check(FIRST_BUILD, { engineTotal: 10_000 })], attempts)).toBe('FAIL');
    expect(
      launchVerdict(expected, [check(FIRST_BUILD)], [...attempts, { ...answered(1, 5), outcome: { kind: 'timeout' } }]),
    ).toBe('FAIL');
  });

  it('separates cold from warm figures and states that a runner is not production', () => {
    const figures = launchFigures(attempts, windows);
    expect(figures.map(({ phase, summary }) => [phase, summary.p50, summary.p99])).toEqual([
      ['cold', 700, 900],
      ['warm', 100, 120],
    ]);
    expect(figures.map(({ throughput }) => throughput)).toEqual([2, 4]);
    const markdown = launchMarkdown({ attempts, checks: [check(FIRST_BUILD)], environment, expected, windows });
    expect(markdown).toContain('not the production environment');
    expect(markdown).toContain('H5 stays NOT RUN');
    expect(markdown).toContain('| full | cold | 2 | 0 | 0.00 % | 700 | 900 | 900 | 900 | 2.0 | 800 (over) |');
    expect(markdown).toContain('| first build | 400 | 10.0 min | 100,000 | 500,000 | 1,000,000 | 100,000 | match |');
  });
});
