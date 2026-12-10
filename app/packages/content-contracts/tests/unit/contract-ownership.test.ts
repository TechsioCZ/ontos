import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'effect-rstest';

import packageJson from '../../package.json' with { type: 'json' };

/** The reads Content publishes. Each is claimed by the change that generates it. */
const PLANNED_READS = [
  'content-management-list',
  'content-management-detail',
  'content-history',
  'content-revision-preview',
  'content-selection-list',
  'content-external-domains',
  'published-content',
  'published-content-set',
  'content-changes',
  'published-wording',
  'content-media-current',
  'published-content-search',
];
const exportTargets: Readonly<Record<string, string>> = packageJson.exports;

/**
 * `scaffold:module-api` publishes a Read into this package only when its name is claimed here, and the entrypoint
 * check refuses a claim without a contract. So a read's name, its two exports and the `@app/shared-contracts`
 * dependency are added right before generating it; an unclaimed name would silently be written into the deployment's
 * private `shared/`.
 */
describe('Content contract ownership', () => {
  it('belongs to the commerce.content deployment', () => {
    expect(packageJson.ontosContractOwner).toMatchObject({
      appId: 'content',
      moduleId: 'commerce.content',
      packageName: '@app/content',
    });
  });

  it('claims only planned reads, each with its contract and client export', () => {
    const claimed: readonly string[] = packageJson.ontosContractOwner.moduleApis;
    const dependencies: Readonly<Record<string, string>> = packageJson.dependencies;
    expect(claimed.length === 0 || dependencies['@app/shared-contracts'] === 'workspace:*').toBe(true);
    for (const name of claimed) {
      expect(PLANNED_READS).toContain(name);
      expect(exportTargets[`./${name}`]).toBe(`./src/apis/${name}.ts`);
      expect(exportTargets[`./${name}/client`]).toBe(`./src/api/${name}-client.ts`);
    }
  });

  it.each(PLANNED_READS)('keeps the %s read out of the private deployment', (name) => {
    const owned = new URL(`../../../../verticals/content/shared/apis/${name}.ts`, import.meta.url);
    expect(existsSync(fileURLToPath(owned))).toBe(false);
  });

  it('exports only files that exist', () => {
    for (const target of Object.values(exportTargets)) {
      expect(existsSync(fileURLToPath(new URL(`../../${target}`, import.meta.url))), target).toBe(true);
    }
  });
});
