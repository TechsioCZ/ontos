import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { readStorefrontEndpoints } from '@app/commerce-storefront-api-contracts/annotations';
import { SearchChannelApi } from '@app/commerce-storefront-api-contracts/search';
import { expect, it } from 'effect-rstest';

const appRoot = path.resolve(import.meta.dirname, '../..');
const HANDOFF_PAGE = path.join(appRoot, 'docs/architecture/search/AUTOCOMPLETE_HANDOFF.md');
const REVIEW_PAGE = path.join(appRoot, 'docs/evidence/1648/implementation-review.md');

const DATA = 'Data';
const PUBLIC_SAFE_READ = 'Public safe read';
const D25_UI = 'D25 UI';
const CURRENT_URL = 'Current URL';
const RELOAD_AND_RACE = 'Reload and race';
const ERRORS = 'Errors';
const REBUILD = 'Rebuild';
const E2E = 'E2E';
const AREAS = [DATA, PUBLIC_SAFE_READ, D25_UI, CURRENT_URL, RELOAD_AND_RACE, ERRORS, REBUILD, E2E] as const;

const BUSINESS_GOLD = 'Business GOLD';
const CODE_AND_UNIT_REFERENCE = 'Code and unit reference';
const POSTGRESQL = 'PostgreSQL';
const NATIVE_COMPOSITION_AND_RUNTIME = 'Native composition and runtime';
const BROWSER_E2E = 'Browser E2E';
const CAPACITY_AND_PERFORMANCE = 'Capacity and performance';
const DEMO_PREVIEW = 'Demo preview';
const LEVELS = [
  BUSINESS_GOLD,
  CODE_AND_UNIT_REFERENCE,
  POSTGRESQL,
  NATIVE_COMPOSITION_AND_RUNTIME,
  BROWSER_E2E,
  CAPACITY_AND_PERFORMANCE,
  DEMO_PREVIEW,
] as const;

const D26_COMMERCE_SEARCH = 'D26 Commerce Search';
const D25_STOREFRONT_APPLICATION = 'D25 Storefront Application';

const read = (file: string) => readFileSync(file, 'utf-8');
const flatten = (markdown: string) => markdown.replaceAll(/\s+/gu, ' ');

const SUGGESTION_OPERATION = 'search.suggestions';

/** The error codes the Search contract declares for the suggestion operation. */
const declaredSuggestionCodes = (): ReadonlySet<string> => {
  const { endpoints, gaps } = readStorefrontEndpoints(SearchChannelApi);
  expect(gaps, 'search contract gaps').toStrictEqual([]);
  const suggestion = endpoints.find(({ operationId }) => operationId === SUGGESTION_OPERATION);
  expect(suggestion, SUGGESTION_OPERATION).toBeDefined();
  return new Set(suggestion?.annotations.errorCodes);
};

interface Table {
  readonly header: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

const cells = (line: string) =>
  line
    .split('|')
    .slice(1, -1)
    .map((cell) => cell.trim());

/** The first markdown table after a heading: its header cells and body rows, trimmed. */
const table = (markdown: string, heading: string): Table => {
  const lines = markdown.split('\n');
  const start = lines.indexOf(heading);
  expect(start, `heading ${heading}`).toBeGreaterThanOrEqual(0);
  const afterHeading = lines.slice(start + 1);
  const tableStart = afterHeading.findIndex((line) => line.startsWith('|'));
  expect(tableStart, `table under ${heading}`).toBeGreaterThanOrEqual(0);
  const afterTableStart = afterHeading.slice(tableStart);
  const tableEnd = afterTableStart.findIndex((line) => !line.startsWith('|'));
  const tableLines = tableEnd === -1 ? afterTableStart : afterTableStart.slice(0, tableEnd);
  return {
    header: cells(tableLines[0] ?? ''),
    // The second row is the markdown separator.
    rows: tableLines.slice(2).map(cells),
  };
};

const localLinks = (markdown: string): readonly { readonly anchor: string | undefined; readonly file: string }[] =>
  [...markdown.matchAll(/\]\((?<target>[^)\s]+)\)/gu)].flatMap((match) => {
    const target = match.groups?.['target'];
    if (target === undefined || /^(?:https?:|mailto:|#)/u.test(target)) {
      return [];
    }
    const hash = target.indexOf('#');
    return [
      {
        anchor: hash === -1 ? undefined : target.slice(hash + 1),
        file: hash === -1 ? target : target.slice(0, hash),
      },
    ];
  });

const headingTitle = (line: string): string | undefined => {
  const space = line.indexOf(' ');
  if (space < 1 || space > 6 || !/^#{1,6}$/u.test(line.slice(0, space))) {
    return undefined;
  }
  const title = line.slice(space + 1).trim();
  return title === '' ? undefined : title;
};

/** Heading anchors as GitHub renders them for the simple English headings linked here. */
const headingAnchors = (markdown: string): ReadonlySet<string> =>
  new Set(
    markdown.split('\n').flatMap((line) => {
      const title = headingTitle(line);
      return title === undefined
        ? []
        : [
            title
              .toLowerCase()
              .replaceAll(/[^\p{L}\p{N}\s-]/gu, '')
              .trim()
              .replaceAll(/\s+/gu, '-'),
          ];
    }),
  );

/** Inline code paths that name a repository file relative to the app root. */
const codePaths = (markdown: string): readonly string[] =>
  [...markdown.matchAll(/`(?<token>[^`]+)`/gu)].flatMap((match) => {
    const token = match.groups?.['token'] ?? '';
    return /^(?!https?:)[\w./-]+\.(?:mts|ts|tsx|md)$/u.test(token) ? [token] : [];
  });

const expectAll = (haystack: string, needles: readonly string[], context: string) => {
  for (const needle of needles) {
    expect(haystack, `${context}: ${needle}`).toContain(needle);
  }
};

const entry = (row: readonly string[]) => ({
  owner: row[2] ?? '',
  refs: row[3] ?? '',
  what: row[1] ?? '',
});

it('keeps #1309 as the single autocomplete feature root with the original three points and Meilisearch history', () => {
  const handoff = read(HANDOFF_PAGE);
  const text = flatten(handoff);
  expect(handoff).toContain('## Single feature root');
  expect(text).toContain(
    '[#1309](https://github.com/TechsioCZ/ontos/issues/1309) remains the only feature issue for customer autocomplete with its original three points unchanged:',
  );
  expectAll(
    text,
    [
      '1. Implement our own typeahead in search.',
      '2. Change how suggestions are shown while a search query is typed.',
      '3. Route to the found Products and Variants correctly.',
      'The historical Meilisearch comment in #1309 is a proposal, never an architecture decision or a second engine.',
      'Every child has exactly one delivery owner.',
      'D26/A, D26/B and D26/C contracts are reused, never rebuilt.',
      'D24 has one Storefront API edge route group for all three search questions (`search.list`, `search.full`, `search.suggestions`)',
      'D25 has one browser/BFF owner',
      'Full Search 1C stays one route and one engine with its approved three groups.',
      "A storefront may not add a second suggestion matcher over another owner's data.",
    ],
    'feature root and no-duplicate statements',
  );
  const ownership = table(handoff, '## Ownership');
  expect(ownership.header).toEqual(['Issue', 'Child', 'Single delivery owner', 'Supporting owners and guard']);
  expect(ownership.rows.map(([issue]) => issue)).toEqual(['#1309', '#1644', '#1645', '#1646', '#1647', '#1648']);
  const owners = new Map(ownership.rows.map(([issue, , owner]) => [issue, owner]));
  expect(owners.get('#1309')).toBe('D26/D');
  expect(owners.get('#1644')).toBe(D26_COMMERCE_SEARCH);
  expect(owners.get('#1645')).toBe(D26_COMMERCE_SEARCH);
  expect(owners.get('#1646')).toBe(D25_STOREFRONT_APPLICATION);
  expect(owners.get('#1647')).toBe(D25_STOREFRONT_APPLICATION);
  expect(owners.get('#1648')).toBe('D26/D');
  for (const row of ownership.rows) {
    expect(row).toHaveLength(4);
    expect(row[1]).not.toBe('');
    expect(row[2]).not.toBe('');
    expect(row[3]).not.toBe('');
  }
});

it('carries D-SUGGEST/B 5/2/2 into all five children without changing Full Search 1C', () => {
  const handoff = read(HANDOFF_PAGE);
  const text = flatten(handoff);
  expect(handoff).toContain('## D-SUGGEST/B carry');
  expect(text).toContain(
    'D-SUGGEST/B confirmed in [#1644](https://github.com/TechsioCZ/ontos/issues/1644) is three separate groups in default order Products (max 5), Product Categories (max 2) and published Content (max 2), that is 5/2/2, with no slot spill-over.',
  );
  expect(text).toContain('It is carried into all five children without changing Full Search 1C:');
  const carry = table(handoff, '## D-SUGGEST/B carry');
  expect(carry.header).toEqual(['Child', 'D-SUGGEST/B carried', 'Full Search 1C']);
  expect(carry.rows.map(([child]) => child)).toEqual(['#1644', '#1645', '#1646', '#1647', '#1648']);
  for (const row of carry.rows) {
    expect(row).toHaveLength(3);
    expect(row[1], `${row[0] ?? ''} carries 5/2/2`).toContain('5/2/2');
    expect(row[2], `${row[0] ?? ''} keeps Full Search 1C unchanged`).toBe('unchanged');
  }
});

it('hands off data, safe read, D25 UI, current URL, reload/race, errors, rebuild and E2E', () => {
  const handoff = read(HANDOFF_PAGE);
  const map = table(handoff, '## Handoff map');
  expect(map.header).toEqual(['Area', 'What is handed over', 'Owner', 'Contract, code and named tests']);
  expect(map.rows.map(([area]) => area)).toEqual([...AREAS]);
  const byArea = new Map(map.rows.map((row) => [row[0], entry(row)] as const));
  const owners: ReadonlyMap<string, readonly string[]> = new Map([
    [DATA, [D26_COMMERCE_SEARCH]],
    [PUBLIC_SAFE_READ, ['D24 Commerce Storefront API edge']],
    [D25_UI, [D25_STOREFRONT_APPLICATION, 'storefront-local BFF']],
    [CURRENT_URL, ['D25 URL resolver', 'Storefront Registry', 'Catalog']],
    [
      RELOAD_AND_RACE,
      [D25_STOREFRONT_APPLICATION, 'storefront-local BFF', 'D24 reauthenticates', 'D26 keeps no state across requests'],
    ],
    [ERRORS, ['D24 edge', D26_COMMERCE_SEARCH, 'D25 presents']],
    [REBUILD, [`${D26_COMMERCE_SEARCH} runner`, 'Catalog, Assortment, Content and Storefront Registry']],
    [E2E, ['D26/H', '#1704', '#1705', '#1707', '#1708', 'D25 for browser journeys']],
  ]);
  const contents: ReadonlyMap<string, readonly string[]> = new Map([
    [
      DATA,
      [
        'Products, Categories and Content groups',
        'one Product per ProductRef',
        'optional exact Variant/Package hint',
        'no price, stock or media in suggestions',
        'exactTarget',
        'never a URL or purchase grant',
        'projects suggestions of every group field by field',
        'keeps 5/2/2 autocomplete quotas separate from Full Search settings',
      ],
    ],
    [
      PUBLIC_SAFE_READ,
      [
        'search.suggestions',
        "projects Search's answer field by field",
        'owner disclosure is applied before matching, ranking and limits',
        'hidden title, code, count and link never appear',
        'commerce-search-discovery-hidden-pair.mts',
        'commerce-search-discovery-private-facts.mts',
      ],
    ],
    [
      D25_UI,
      [
        'input, pending, ready suggestions',
        'valid query with no safe suggestion',
        'invalid or limited query, disabled, and unavailable',
        'keyboard, focus, Enter/Escape, selection',
        'no browser sees an OAuth2 client secret',
        'only the storefront-local BFF calls D24',
        'not a silent valid zero-match',
        'no D25 autocomplete UI exists in this tree yet',
        'not customer D25',
      ],
    ],
    [
      CURRENT_URL,
      [
        'typed ProductRef, CategoryRef or ContentRef',
        'request language',
        'optional Catalog current Variant/Package hint',
        'one Current canonical route, alias or retirement',
        'rechecks disclosure',
        'never carry a Search-built slug',
        'DS-1646',
      ],
    ],
    [
      RELOAD_AND_RACE,
      [
        'request identity',
        'query, actual language',
        'Tenant/Storefront/Channel',
        'Counterparty context',
        'analyzer/Lexicon and projection generation',
        'never painted, even after network abort',
        'never falls back to Guest',
        'browser abort is an optimisation only',
        'checks only the query text',
        'not evidence for the customer requirement',
        'late-answer, language, login, Company and effective-configuration changes',
      ],
    ],
    [
      ERRORS,
      [
        'SEARCH_UNAVAILABLE',
        '503',
        'PROFILE_ACCESS_DENIED',
        'never a Guest fallback',
        'REQUEST_INVALID',
        'disabled',
        'empty_query',
        'never an empty result',
        'never an internal Partial or owner reason',
        'search-outcome-mapping.ts',
        'channel-route-table.test.ts',
      ],
    ],
    [
      REBUILD,
      [
        'sealed slices and serving lanes',
        'Catalog, Assortment, Content and Registry changes advance revisions or fences',
        'release drops stale hits, totals and links together',
        'withdrawn or revoked hit never survives as a stale positive',
        'answers safe unavailable until a lane serves',
        'projection-lifecycle.test.ts',
        'storefront-recovery-postgres.test.ts',
      ],
    ],
    [
      E2E,
      [
        'four boundaries',
        '`UNIT_REFERENCE`',
        '`POSTGRESQL`',
        '`NATIVE_COMPOSITION`',
        '`CAPACITY`',
        'D25 browser journeys reported under `NATIVE_COMPOSITION`',
        'hidden pair, private facts, revocation, locale, Company switch, errors and recovery',
        'D25 state and stale-answer matrix',
        'capacity and timing belong to #1708',
        'not a claim that browser E2E has passed',
        'commerce-search-discovery.test.mts',
        'H1–H6',
        'commerce-search-b2b-discovery.test.mts',
        'B1/B2/H2',
        'search-acceptance.test.mts',
        'BLOCKED',
        '#1575',
      ],
    ],
  ]);
  for (const row of map.rows) {
    expect(row).toHaveLength(4);
    expect(row[1]).not.toBe('');
    expect(row[2]).not.toBe('');
    expect(row[3]).not.toBe('');
  }
  for (const area of AREAS) {
    const row = byArea.get(area);
    expect(row, area).toBeDefined();
    if (row !== undefined) {
      expectAll(row.owner, owners.get(area) ?? [], `${area} owner`);
      expectAll(flatten(`${row.what} ${row.refs}`), contents.get(area) ?? [], `${area} handoff`);
    }
  }
});

it('names only problem codes the suggestion operation declares in the Errors handoff row', () => {
  const handoff = read(HANDOFF_PAGE);
  const map = table(handoff, '## Handoff map');
  const errors = map.rows.find(([area]) => area === ERRORS);
  expect(errors, ERRORS).toBeDefined();
  const declared = declaredSuggestionCodes();
  const stated = [...(errors?.[1] ?? '').matchAll(/`(?<code>[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)`/gu)].flatMap((match) => {
    const code = match.groups?.['code'];
    return code === undefined ? [] : [code];
  });
  expect(stated.length, 'Errors row problem codes').toBeGreaterThan(0);
  for (const code of stated) {
    expect(declared.has(code), `${code} is declared for ${SUGGESTION_OPERATION}`).toBe(true);
  }
});

it('separates business GOLD from code, runtime and E2E proof in the implementation review', () => {
  const review = read(REVIEW_PAGE);
  const text = flatten(review);
  expect(review).toContain(`## ${BUSINESS_GOLD} is not implementation proof`);
  expectAll(
    text,
    [
      'GOLD is not code, runtime or E2E proof and is never a production PASS.',
      'The four proof boundaries in [search-evidence schema](../../../scripts/search-evidence/schema.mts) are `UNIT_REFERENCE`, `POSTGRESQL`, `NATIVE_COMPOSITION` and `CAPACITY`; a D25 browser journey is reported inside `NATIVE_COMPOSITION`.',
      'The evidence levels stay separate.',
      'A passing test at one level never stands in for another level',
      'Each acceptance row must name its proof level, the named test or run, the commit and the result.',
      "A GOLD comment, a specification, a screenshot or a demo preview is never a row's runtime or E2E proof.",
      'An unavailable or blocked level is reported as `BLOCKED`, `NOT RUN` or `NOT VERIFIED`, never as `PASS` and never as an empty result.',
      'The demo application is not production PASS.',
      'Demo routes, demo fixtures and a demo preview do not prove Commerce Search wiring, owner disclosure, stale-answer rejection or production deployment.',
      'Implementation sign-off is still open until the code, runtime, browser E2E and capacity levels above have their own named evidence; a demo preview is not production PASS.',
    ],
    'evidence separation statements',
  );
  const levels = table(review, `## ${BUSINESS_GOLD} is not implementation proof`);
  expect(levels.header).toEqual(['Evidence level', 'What it proves', 'Evidence in this tree', 'State']);
  expect(levels.rows.map(([level]) => level)).toEqual([...LEVELS]);
  const states = new Map(
    levels.rows.map((row) => {
      const level = row[0] ?? '';
      return [level, row[3] ?? ''] as const;
    }),
  );
  expect(states.get(BUSINESS_GOLD)).toContain('never runtime proof');
  expect(states.get(CODE_AND_UNIT_REFERENCE)).toContain('Built');
  expect(states.get(POSTGRESQL)).toContain('Written for CI PostgreSQL');
  expect(states.get(NATIVE_COMPOSITION_AND_RUNTIME)).toContain('BLOCKED');
  expect(states.get(BROWSER_E2E)).toContain('Not proven');
  expect(states.get(BROWSER_E2E)).toContain('#1575');
  expect(states.get(CAPACITY_AND_PERFORMANCE)).toContain('Not proven');
  expect(states.get(DEMO_PREVIEW)).toContain('Not production PASS');
  for (const row of levels.rows) {
    expect(row).toHaveLength(4);
    expect(row[1]).not.toBe('');
    expect(row[2]).not.toBe('');
  }
});

it('links only existing documents, headings and code from the handoff and review pages', () => {
  for (const page of [HANDOFF_PAGE, REVIEW_PAGE]) {
    const markdown = read(page);
    const links = localLinks(markdown);
    expect(links.length).toBeGreaterThan(0);
    for (const { anchor, file } of links) {
      const target = path.resolve(path.dirname(page), file);
      expect(existsSync(target), `${page} -> ${file}`).toBe(true);
      if (anchor !== undefined && target.endsWith('.md')) {
        expect(headingAnchors(read(target)).has(anchor), `${page} -> ${file}#${anchor}`).toBe(true);
      }
    }
    const paths = codePaths(markdown);
    expect(paths.length).toBeGreaterThan(0);
    for (const relative of paths) {
      expect(existsSync(path.join(appRoot, relative)), `${page} -> ${relative}`).toBe(true);
    }
  }
  const readme = read(path.join(appRoot, 'README.md'));
  expect(readme).toContain('docs/architecture/search/AUTOCOMPLETE_HANDOFF.md');
  const overview = read(path.join(appRoot, 'docs/architecture/search/OVERVIEW.md'));
  expect(overview).toContain('AUTOCOMPLETE_HANDOFF.md');
});
