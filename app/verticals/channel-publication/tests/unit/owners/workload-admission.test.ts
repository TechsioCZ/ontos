import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'effect-rstest';

import { OWNER_CONTRACT_MATRIX } from '../../../src/owners/contract-matrix.ts';
import { ownerReadDestinations } from '../../../src/owners/requirements.ts';
import { ownerReadsWorkload } from '../../../src/owners/workload.ts';

/*
 * Which owners admit Channel Publication (#1722). A read is open to the callers and workloads its owner declares; those
 * declarations are read here, so "admitted" and "refused" are facts of the code and not a belief. The scan is a drift
 * guard: a declaration of another owner that starts to name Channel Publication has to be a Read under the one
 * owner-reads workload, and every call Channel Publication declares has to be received by one.
 */

const verticalRoot = fileURLToPath(new URL('../../../', import.meta.url));
const appRoot = path.join(verticalRoot, '../../');
const verticalsRoot = path.join(appRoot, 'verticals');

const SKIPPED = new Set(['dist', 'drizzle', 'locales', 'node_modules', 'ontos-analysis', 'tests']);
/** Files where an owner declares who may call it, as every entrypoint, manifest and registration is named. */
const DECLARATION_FILE =
  /(?:\.read|\.action|\.outbox-message|\.registration)\.m?ts$|(?:^|\/)vertical\.(?:manifest|registration)\.ts$|workload/u;

const declarationFiles = (directory: string): readonly string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return SKIPPED.has(entry.name) ? [] : declarationFiles(full);
    }
    return DECLARATION_FILE.test(full) ? [full] : [];
  });

const otherOwners = readdirSync(verticalsRoot).filter((name) => name !== 'channel-publication');
const ownerFiles = otherOwners.flatMap((name) =>
  ['api', 'shared', 'src'].flatMap((directory) => {
    try {
      return declarationFiles(path.join(verticalsRoot, name, directory));
    } catch {
      return [];
    }
  }),
);
const manifestFiles = otherOwners.flatMap((name) =>
  ['vertical.manifest.ts', 'vertical.registration.ts', 'vertical.runtime-declaration.ts'].map((file) =>
    path.join(verticalsRoot, name, file),
  ),
);
const declared = [...ownerFiles, ...manifestFiles].flatMap((file) => {
  try {
    return [[file, readFileSync(file, 'utf-8')] as const];
  } catch {
    return [];
  }
});

/** Kebab, snake, dotted, spaced and camel or Pascal case: `channel-publication`, `channelPublication`, `ChannelPublication`. */
const NAMES_CHANNEL_PUBLICATION = /channel[-_. ]?publication/iu;

/** The entrypoint keys a matrix row names, such as `commerce.content.api.published-content`. */
const ENTRYPOINT = /(?:commerce\.[a-z-]+|core\.[a-z-]+)\.api\.[a-z-]+/gu;
const entrypointKeys = [...new Set(OWNER_CONTRACT_MATRIX.flatMap((row) => row.operation.match(ENTRYPOINT) ?? []))];

/**
 * The entries of every `callers: [...]` and `workloads: [...]` list of a declaration: a quoted literal as its text, and an
 * identifier (`workloads: [assortmentFixtureWorkloadKey]`) as its name, so a workload given by a constant is not invisible.
 */
const arrays = (source: string, field: 'callers' | 'workloads'): readonly string[] =>
  [...source.matchAll(new RegExp(`${field}:\\s*\\[(?<items>[^\\]]*)\\]`, 'gu'))].flatMap((match) =>
    [...(match.groups?.['items'] ?? '').matchAll(/'(?<quoted>[^']+)'|(?<name>[A-Za-z_$][\w$.]*)/gu)].map(
      (item) => item.groups?.['quoted'] ?? item.groups?.['name'] ?? '',
    ),
  );

/** Content spells the workload through its own constant, which is checked here against the workload it names. */
const CONTENT_CONSTANT = 'PUBLICATION_WORKLOAD';
const contentConstantNamesIt = readFileSync(
  path.join(verticalsRoot, 'content/src/services/published-content-query.service.ts'),
  'utf-8',
).includes(`${CONTENT_CONSTANT} = '${ownerReadsWorkload}'`);

/** A destination may be asked under its own workload, where the receiving module's namespace owns the key (O73). */
const destinations = Object.values(ownerReadDestinations).map((destination) => ({
  ...destination,
  workload: 'workloadKey' in destination ? destination.workloadKey : ownerReadsWorkload,
}));
const askedWorkloads = [...new Set(destinations.map(({ workload }) => workload))];

const admitted = declared.filter(
  ([file, source]) =>
    file.endsWith('.read.ts') &&
    (askedWorkloads.some((workload) => source.includes(`'${workload}'`)) ||
      (contentConstantNamesIt && arrays(source, 'workloads').includes(CONTENT_CONSTANT))),
);

describe('Owner admission of Channel Publication (#1722)', () => {
  it('admits every declared call by a Read that names the caller, its workload and its declaration', () => {
    for (const { declarationKey, provider, workload } of destinations) {
      const reads = admitted.filter(([, source]) => source.includes(`'${declarationKey}'`));
      expect(reads.map(([file]) => path.relative(appRoot, file))).toHaveLength(1);
      const [[, source] = ['', '']] = reads;
      expect(source).toMatch(/accessWorkload:\s*\{/u);
      expect(source.includes(`'${workload}'`) || source.includes(CONTENT_CONSTANT)).toBe(true);
      // A verified worker assertion names no gateway actor, so only an owner that also lets a person relay through
      // Channel Publication lists it as a caller; Content admits the build by the publication it names instead.
      expect(source).toMatch(/'channel-publication'|publication: input\.publication/u);
      // The entrypoint key is stated by the owner's contract, so the call and the Read cannot name different operations.
      expect(provider.schemaVersion).toBe('1');
    }
  });

  it('names Channel Publication in no other declaration than a Read under a workload it asks with', () => {
    expect(declared.length).toBeGreaterThan(300);
    const named = declared
      .filter(([file]) => file.endsWith('.read.ts') || /\.(?:action|registration)\.m?ts$|vertical\./u.test(file))
      .filter(([, source]) => /'(?:commerce\.)?channel-publication(?:\.[a-z-]+)?'/u.test(source));
    const reads = new Set(admitted.map(([file]) => path.relative(appRoot, file)));
    // Content's runtime manifest names the builder's job for the one call it makes to Storefront Registry on its behalf.
    const others = named.map(([file]) => path.relative(appRoot, file)).filter((file) => !reads.has(file));
    expect(others).toEqual(['verticals/content/vertical.runtime-declaration.ts']);
  });

  it('declares its calls, and each is a reviewed caller of the owner-reads workload', () => {
    const callers = readFileSync(path.join(appRoot, 'scripts/registered-workload-callers.mts'), 'utf-8');
    const [, reviewed = ''] =
      new RegExp(`\\['${ownerReadsWorkload}', \\[(?<callers>[^\\]]*)\\]`, 'u').exec(callers) ?? [];
    // The builder asks, and Content asks Storefront Registry about the publication on its behalf.
    expect(reviewed).toContain('channelPublication');
    expect(callers).toContain("const channelPublication = 'channel-publication'");
    expect(reviewed).toContain("'content'");
    for (const { declarationKey, workload } of destinations) {
      expect(callers).toContain(declarationKey);
      expect(callers).toContain(`['${workload}', [`);
    }
  });

  it('keeps every other owner operation of the matrix closed to Channel Publication', () => {
    const open = new Set(admitted.map(([file]) => file));
    const declarations = entrypointKeys.map((key) => {
      const owners = declared.filter(([file, source]) => file.endsWith('.read.ts') && source.includes(`'${key}'`));
      const closed = owners.filter(([file]) => !open.has(file));
      return {
        callers: closed.flatMap(([, source]) => arrays(source, 'callers')),
        found: owners.length > 0,
        workloads: closed.flatMap(([, source]) => arrays(source, 'workloads')),
      };
    });
    // Operations whose declaration lives outside the owner deployments (Core Media) are not found by this scan.
    expect(declarations.filter(({ found }) => found).length).toBeGreaterThanOrEqual(10);
    // A workload given as a constant is read by its name, so at least one such list is seen (the scan is not blind to it).
    const listed = admitted.flatMap(([, source]) => arrays(source, 'workloads'));
    expect(listed.some((name) => /Workload|Key/u.test(name))).toBe(true);
    for (const { callers, workloads } of declarations) {
      expect([...callers, ...workloads].filter((name) => NAMES_CHANNEL_PUBLICATION.test(name))).toEqual([]);
    }
  });

  it('shows Content admits the storefront client relay and the publication build, and nobody else', () => {
    for (const key of [
      'commerce.content.api.published-content',
      'commerce.content.api.published-content-set',
      'commerce.content.api.content-changes',
    ]) {
      const [file, source] =
        declared.find(([, text]) => text.includes(`entrypointKey: '${key}'`) && text.includes('defineRead')) ?? [];
      expect(file).toBeDefined();
      expect(arrays(source ?? '', 'callers')).toEqual(['commerce-storefront-api']);
      expect(arrays(source ?? '', 'workloads')).toEqual([CONTENT_CONSTANT]);
    }
  });
});
