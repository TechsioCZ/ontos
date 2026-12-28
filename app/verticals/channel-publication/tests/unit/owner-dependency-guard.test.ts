import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'effect-rstest';

const ownerRoot = fileURLToPath(new URL('../../', import.meta.url));

/**
 * Every package delivered code may import: the language and its runtime libraries, the platform's shared runtime, and
 * this vertical's own contracts. It is an allow-list on purpose: an owner package that is added later, or one a deny-list
 * forgot, is refused until someone decides it belongs here, and Channel Publication reaches owners through its ports only.
 */
const ALLOWED_PACKAGE =
  /^(?:effect|@effect\/[a-z-]+|drizzle-orm|@modern-js\/[a-z-]+|@app\/(?:core-runtime|shared-contracts|gateway-principal-verifier|channel-publication(?:-contracts)?))(?:\/|$)/u;
/**
 * The one owner package a delivered file may import: Content's published wire contract, and only inside the Content
 * translation (#1722), which is a pure translation of those responses to port outcomes. Only the four schema and type
 * subpaths the translation reads are named; a `/client` runtime client, or any other subpath, is refused until someone
 * decides it belongs here. Every other owner stays reached through its fail-closed port.
 */
const CONTENT_CONTRACTS =
  /^@app\/content-contracts\/(?:content-changes|published-content|published-content-set|scope)$/u;
const CONTENT_TRANSLATION = /(?:^|\/)src\/owners\/content\//u;
/**
 * The published contracts and generated clients of the owners that admit Channel Publication, and only where the
 * governed calls are declared and made (#1722). No other subpath of those packages is admitted.
 */
const GOVERNED_CONTRACTS = [
  /^@app\/storefront-url-contracts(?:\/storefront-addresses(?:\/client)?)?$/u,
  /^@app\/storefront-registry-contracts\/(?:current-storefront-application|storefront-dispatch-time)(?:\/client)?$/u,
  /^@app\/commerce-market-catalog-contracts\/resolve-commerce-market(?:\/client)?$/u,
  /^@app\/catalog-selection-contracts\/catalog-publication-source(?:\/client)?$/u,
  /^@app\/assortment-contracts\/publication-disclosure(?:\/client)?$/u,
  /^@app\/availability-contracts\/publication-availability(?:\/client)?$/u,
  /^@app\/commerce-customer-context-contracts\/public-minimum-quantity(?:\/client)?$/u,
  /^@app\/content-contracts\/(?:published-content|published-content-set|content-changes)(?:\/client)?$/u,
  /^@app\/catalog-selection-contracts\/catalog-tax-category(?:\/client)?$/u,
  /^@app\/pricing-contracts\/public-offer-price(?:\/client)?$/u,
  /^@app\/tax-contracts\/public-gross-price(?:\/client)?$/u,
  /^@app\/privacy-contracts\/retention-classification(?:\/client)?$/u,
] as const;
const GOVERNED_CALLS =
  /(?:^|\/)src\/owners\/(?:clients\.ts$|requirements\.ts$|assortment\/|availability\/|customer-context\/|pricing\/|privacy\/|storefront\/)/u;
/**
 * The Catalog's published publication-source contract and its search locale, and only inside the Catalog translation
 * (#1722). The composition supplies the call, so no client of the package is admitted there.
 */
const CATALOG_CONTRACTS = /^@app\/catalog-selection-contracts\/(?:catalog-publication-source|catalog-search-basis)$/u;
const CATALOG_TRANSLATION = /(?:^|\/)src\/owners\/catalog\//u;
/**
 * The two Registry operations of the sitemap lookup (#2374) and the identity they share. Codesmith verifies a declared
 * call only when the Read file itself imports its operation, so this one file is admitted and no `/client` is.
 */
const SITEMAP_LOOKUP_CONTRACTS =
  /^@app\/(?:storefront-url-contracts(?:\/storefront-addresses)?|storefront-registry-contracts\/current-storefront-application)$/u;
const SITEMAP_LOOKUP = /(?:^|\/)src\/api\/current-sitemap-targets\.read\.ts$/u;
const RELATIVE_OR_BUILTIN = /^(?:\.{1,2}\/|node:)/u;

const sourceFiles = (directory: string) =>
  readdirSync(path.join(ownerRoot, directory), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.m?ts$/u.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name));

/** Static imports and re-exports, side-effect imports, dynamic `import()` and `require()`. */
const IMPORT_FORM = /\b(?:from|import(?:\s*\()?|require\s*\()\s*['"](?<specifier>[^'"]+)['"]/gu;

const importsOf = (file: string): readonly string[] =>
  [...readFileSync(file, 'utf-8').matchAll(IMPORT_FORM)].map((match) => match.groups?.['specifier'] ?? '');

const deliveredFiles = ['api', 'scripts', 'shared', 'src'].flatMap(sourceFiles);

/**
 * Every owner input is a Channel Publication port that fails closed (#1722). The delivered code therefore imports no
 * owner package, and nothing it runs may reach the test owners, which only the tests may use.
 */
describe('Channel Publication owner dependency guard', () => {
  it('imports nothing from delivered code (api, shared, src and scripts) beyond the allowed packages', () => {
    expect(deliveredFiles.length).toBeGreaterThan(0);
    const unlisted = deliveredFiles.flatMap((file) =>
      importsOf(file)
        .filter(
          (specifier) =>
            !RELATIVE_OR_BUILTIN.test(specifier) &&
            !ALLOWED_PACKAGE.test(specifier) &&
            !(CONTENT_CONTRACTS.test(specifier) && CONTENT_TRANSLATION.test(file)) &&
            !(SITEMAP_LOOKUP_CONTRACTS.test(specifier) && SITEMAP_LOOKUP.test(file)) &&
            !(CATALOG_CONTRACTS.test(specifier) && CATALOG_TRANSLATION.test(file)) &&
            !(GOVERNED_CONTRACTS.some((contract) => contract.test(specifier)) && GOVERNED_CALLS.test(file)),
        )
        .map((specifier) => `${path.relative(ownerRoot, file)} imports ${specifier}`),
    );
    expect(unlisted).toEqual([]);
  });

  it('never imports a test file, a test support file or a fixture from delivered code', () => {
    const reached = deliveredFiles.flatMap((file) =>
      importsOf(file).filter((specifier) => /(?:(?:^|\/)tests?(?:\/|$))|(?:\.fixture(?:\.ts)?$)/u.test(specifier)),
    );
    expect(reached).toEqual([]);
  });
});
