import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Effect, Predicate, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { coreSearchStructuredUnitColumns } from '../../src/search/persistence.ts';
import { resolveCoreSearchStructuredProfile } from '../../src/search/projection.ts';
import type { CoreSearchProjectionRegistration, CoreSearchProjectionUnit } from '../../src/search/projection.ts';
import { LexicalScopeSchema } from '../../src/search/lexical/contracts.ts';
import {
  CORE_SEARCH_TIER_MECHANISMS,
  CoreSearchProjectionUnitSchema,
  coreSearchStructuredGroupPageRequest,
  CoreSearchStructuredGroupPageRequestSchema,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '../../src/search/structured/contracts.ts';
import { readGroupPages } from '../../src/search/structured/persistence-read.ts';
import type { StructuredGroupRead } from '../../src/search/structured/persistence-read.ts';
import type { StructuredSqlScope } from '../../src/search/structured/sql/candidates.ts';

/*
 * The group read of the Postgres store (`readGroupPages`), statement by statement, over a transaction that records
 * what it is asked to execute and answers as PostgreSQL would: at most three statements in the caller's snapshot,
 * the typo lookup only when a token probes, no details statement, and a unit that does not serve fails the read
 * before its page is read.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const dialect = new PgDialect();
const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'better-auth-session:group-pages-test',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'group-pages-test',
};
const lexicalScopeInput = {
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'store-one',
  tenantId,
} as const;
const lexicalScope = Schema.decodeSync(LexicalScopeSchema)(lexicalScopeInput);
const profileInput = {
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: [],
  roles: [{ key: 'c', typo: true, weightClass: 'A' }],
} as const;
const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)(profileInput);
/** A unit whose documents may require entries of the page beside which it is read. */
const requiringProfile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  ...profileInput,
  requiresPageEntries: true,
});
const unitOf = (projectionKey: string): CoreSearchProjectionUnit =>
  Schema.decodeSync(CoreSearchProjectionUnitSchema)({
    moduleId: 'test.catalog',
    projection: { projectionKey, sliceKey: 'store-one/cs', writerModuleKey: 'test.discovery' },
    resourceType: 'test.catalog.category',
    tenantId,
  });
const registrationOf = (
  projectionKey: string,
  unitProfile: typeof profile = profile,
): CoreSearchProjectionRegistration => ({
  projectionKey,
  sources: [{ moduleId: 'test.catalog', resourceType: 'test.catalog.category' }],
  structured: { lexicalScope: () => lexicalScope, profile: () => unitProfile },
  validateCoverage: () => Effect.void,
  workers: [
    { producerModuleKey: 'test.catalog', topic: 'test.catalog.changed.v1', workerKey: 'test.discovery.groups' },
  ],
  writerModuleKey: 'test.discovery',
});

const groupRead = (
  projectionKey: string,
  query: string,
  typo: boolean,
  unitProfile: typeof profile = profile,
): StructuredGroupRead => {
  const unit = unitOf(projectionKey);
  const binding = Result.getOrThrow(
    resolveCoreSearchStructuredProfile(registrationOf(projectionKey, unitProfile), unit),
  );
  if (binding === undefined) {
    throw new Error('The test registration is structured');
  }
  const group = Schema.decodeSync(CoreSearchStructuredGroupPageRequestSchema)({
    binding: 'configuration-1',
    lexical: {
      query,
      request: {
        policy: {
          morphology: { kind: 'disabled' },
          prefix: true,
          synonyms: false,
          typo: typo ? { exceptions: [], kind: 'enabled', long: 2, medium: 1 } : { kind: 'disabled' },
        },
        rules: [],
        scope: lexicalScopeInput,
        slots: [{ alternatives: [{ kind: 'token', text: query }], id: 'slot-0' }],
      },
    },
    order: {
      adjustments: [],
      classWeights: { A: 1000, B: 300, C: 100, D: 10 },
      kind: 'relevance',
      priorities: CORE_SEARCH_TIER_MECHANISMS,
    },
    pageSize: 2,
    profileFingerprint: coreSearchStructuredProfileFingerprint(unitProfile),
    unit,
  });
  return {
    binding,
    request: coreSearchStructuredGroupPageRequest(group),
    unit: coreSearchStructuredUnitColumns(unit),
  };
};

interface FenceSettings {
  /** Units whose coverage is not verified. */
  readonly closed?: readonly number[];
  /** Units, by index among the read's groups, that have no rebuild row. */
  readonly missing?: readonly number[];
}

const kindOf = (text: string): string => {
  if (text.includes('search_projection_rebuilds')) {
    return 'fence';
  }
  if (text.includes('search_structured_typo_lookup')) {
    return 'typo';
  }
  return text.includes(' as hits') ? 'pages' : 'other';
};

/** The snapshot's answers by statement kind; every statement the read runs is recorded. */
const recordingTransaction = (reads: readonly StructuredGroupRead[], settings: FenceSettings = {}) => {
  const statements: string[] = [];
  const answer = (text: string): readonly object[] => {
    const kind = kindOf(text);
    if (kind === 'fence') {
      return reads.flatMap((read, ordinal) =>
        settings.missing?.includes(ordinal) === true
          ? []
          : [
              {
                active_revision: '3',
                coverage_verified: settings.closed?.includes(ordinal) !== true,
                covered_invalidation_revision: '1',
                invalidation_revision: '1',
                lexical_scope: read.binding.slicePin,
                ordinal,
                profile_fingerprint: read.binding.fingerprint,
                scope_id: String(40 + ordinal),
              },
            ],
      );
    }
    if (kind === 'pages') {
      return reads.map((_, ordinal) => ({ hits: [], ordinal }));
    }
    return [];
  };
  const run = (statement: SQL) =>
    Effect.sync(() => {
      const { sql } = dialect.sqlToQuery(statement);
      statements.push(sql);
      return answer(sql);
    });
  return { run, statements };
};

const decodeDocument = () => Effect.die('No hit is decoded here');
/** The Product page's scope the group read runs beside. */
const page: StructuredSqlScope = { scopeId: '7', tenantId };

const run = (reads: readonly StructuredGroupRead[], settings: FenceSettings = {}, beside = page) =>
  Effect.gen(function* readGroups() {
    const { run: runStatement, statements } = recordingTransaction(reads, settings);
    const result = yield* Effect.result(readGroupPages(runStatement, { decodeDocument, page: beside, reads, scope }));
    return { kinds: statements.map(kindOf), result, statements };
  });

const REQUIREMENT = 'unnest(e.required_resource_ids)';
const WITHHELD = 'e.required_resource_ids is null or not (e.required_resource_ids && ';
/** The page statement among a read's statements. */
const pagesOf = (statements: readonly string[]) => statements.find((text) => kindOf(text) === 'pages') ?? '';
/** A statement's text with its placeholders unnumbered, so statements with different parameters compare. */
const placeholders = (text: string) => text.replaceAll(/\$\d+/gu, '$?');
const occurrences = (text: string, part: string) => text.split(part).length - 1;

describe('group pages of the Postgres store', () => {
  it.effect('reads two group units in at most three statements, the typo lookup only when a token probes', () =>
    Effect.gen(function* statementCount() {
      const typo = yield* run([
        groupRead('test.categories', 'telefony', true),
        groupRead('test.content', 'telefony', true),
      ]);
      expect(typo.kinds).toEqual(['fence', 'typo', 'pages']);
      expect(Result.isSuccess(typo.result)).toBe(true);
      // Each statement serves both units: their fences, their typo lookups, their pages with their own limits.
      expect(typo.statements.filter((text) => text.includes(' union all ')).length).toBe(3);
      expect(typo.statements.some((text) => text.includes(' as details'))).toBe(false);

      const exact = yield* run([
        groupRead('test.categories', 'telefony', false),
        groupRead('test.content', 'telefony', false),
      ]);
      expect(exact.kinds).toEqual(['fence', 'pages']);

      const one = yield* run([groupRead('test.categories', 'telefony', true)]);
      expect(one.kinds).toEqual(['fence', 'typo', 'pages']);
    }),
  );

  it.effect('reads a unit that requires page entries only among entries whose requirements the page holds', () =>
    Effect.gen(function* requiredEntries() {
      const reads = [
        groupRead('test.categories', 'telefony', false),
        groupRead('test.content', 'telefony', false, requiringProfile),
      ];
      const whole = yield* run(reads);
      const pages = whole.statements.find((text) => kindOf(text) === 'pages') ?? '';
      // Only the requiring unit's population checks requirements, against the page's own scope, before its limit.
      expect(occurrences(pages, REQUIREMENT)).toBe(1);
      expect(pages).toContain('pe.unit_id is null and pe.resource_id = r.resource_id)');
      expect(pages.indexOf(REQUIREMENT)).toBeLessThan(pages.lastIndexOf(' limit '));
      expect(pages).not.toContain('pe.entry_id = any(');
      // Under a read constraint the page holds only its approved entries.
      const approved = yield* run(reads, {}, { ...page, approvedEntryIds: ['50000000-0000-4000-8000-000000000001'] });
      const constrained = approved.statements.find((text) => kindOf(text) === 'pages') ?? '';
      expect(occurrences(constrained, REQUIREMENT)).toBe(1);
      expect(constrained).toContain('pe.entry_id = any(');
      const plain = yield* run([groupRead('test.categories', 'telefony', false)]);
      expect(plain.statements.some((text) => text.includes(REQUIREMENT))).toBe(false);
    }),
  );

  it.effect('withholds named resource ids of a requiring unit before its limit, and only when a read names them', () =>
    Effect.gen(function* withheldEntries() {
      const content = groupRead('test.content', 'telefony', false, requiringProfile);
      const categories = groupRead('test.categories', 'telefony', false);
      const plain = pagesOf((yield* run([categories, content])).statements);
      const withheld = pagesOf((yield* run([categories, { ...content, withheld: ['p-1', 'p-2'] }])).statements);
      // A read that names none runs the statement it ran before the request could name any: the one that names some,
      // without the exclusion (placeholders renumbered).
      expect(occurrences(plain, WITHHELD)).toBe(0);
      expect(placeholders(withheld).replace(` and (${WITHHELD}$?::text[]))`, '')).toBe(placeholders(plain));
      // Named, only the requiring unit's population excludes them, beside its requirements and before its limit.
      expect(occurrences(withheld, WITHHELD)).toBe(1);
      expect(occurrences(withheld, REQUIREMENT)).toBe(1);
      expect(withheld.indexOf(WITHHELD)).toBeGreaterThan(withheld.indexOf(REQUIREMENT));
      expect(withheld.indexOf(WITHHELD)).toBeLessThan(withheld.lastIndexOf(' limit '));
    }),
  );

  it.effect('fails before reading any page when a unit has no rebuild row or a closed fence', () =>
    Effect.gen(function* closedUnits() {
      const reads = [groupRead('test.categories', 'telefony', true), groupRead('test.content', 'telefony', true)];
      for (const settings of [{ missing: [1] }, { closed: [0] }] satisfies FenceSettings[]) {
        const { kinds, result } = yield* run(reads, settings);
        expect(kinds).toEqual(['fence']);
        expect(Result.isFailure(result) && Predicate.isTagged(result.failure, 'CoreSearchProjectionUnavailable')).toBe(
          true,
        );
      }
    }),
  );
});
