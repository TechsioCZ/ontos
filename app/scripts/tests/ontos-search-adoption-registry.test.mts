import { readdirSync } from 'node:fs';

import { NodeServices } from '@effect/platform-node';
import { Console, Effect, FileSystem, Path, Result, Schema } from 'effect';
import { ChildProcess } from 'effect/process';
import { describe, expect, it } from 'effect-rstest';

import { admitCoreSearchStaffUnit } from '../../packages/core-runtime/src/search/foundation/contracts.ts';
import type { CoreSearchStaffAdoption } from '../../packages/core-runtime/src/search/foundation/contracts.ts';
import { OntosStaffSearchRegistrationSchema } from '../../packages/core-runtime/src/modules/manifest.ts';
import { collectToolingProcess } from './tooling-process-fixture.mts';

/*
 * The OntOS Search adoption registry over the real module manifests (F-4): every MicroVertical
 * declares how it takes part in staff search in its own manifest (`publicSurface.staffSearch`), so
 * no vertical is adopted, or left out, by omission. A declaration names only the module's own
 * resource types, written by the module itself, each once; Core admits every unit from its
 * declaration. A module that declares no resource type declares an empty registration: nothing a
 * staff hit could name. The verticals Core does not index declare every resource type they own.
 */

/** Public metadata from the same owner projection used to publish the deployment contract. */
interface ManifestUnderTest {
  readonly module: { readonly id: string };
  readonly publicSurface: {
    readonly resourceTypes: readonly { readonly key: string }[];
    readonly staffSearch?: unknown;
  };
}

const topologyVerticals = Effect.gen(function* readTopologyVerticals() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const topology = yield* fs.readFileString(
    path.resolve(import.meta.dirname, '../../topology/reference-topology.json'),
  );
  return (yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({
        verticals: Schema.Array(Schema.Struct({ id: Schema.String })),
      }),
    ),
  )(topology)).verticals.map(({ id }) => id);
});

// Keep native owner Read identities in their producer realm and consume the deployment tooling's public JSON.
const registryProbe = String.raw`
import assert from 'node:assert/strict';
import { NodeServices } from '@effect/platform-node';
import { Console, Effect, ManagedRuntime } from 'effect';
import { deriveOntosModuleRecordPages, deriveOntosModuleStaffSearch } from './scripts/generate-ontos-module-contract.mts';
const runtime = ManagedRuntime.make(NodeServices.layer);
try {
  await runtime.runPromise(Effect.gen(function* readPublishedRegistry() {
    const records = yield* Effect.forEach(process.argv.slice(1), vertical => Effect.gen(function* readOwner() {
      const { manifest } = yield* deriveOntosModuleStaffSearch({ vertical });
      const { moduleId, resourceTypes } = yield* deriveOntosModuleRecordPages({ vertical });
      assert.equal(manifest.module.id, moduleId);
      return { manifest: { module: { id: moduleId }, publicSurface: {
        resourceTypes: resourceTypes.map(({ key }) => ({ key })), staffSearch: manifest.publicSurface.staffSearch,
      } }, vertical };
    }), { concurrency: 2 });
    yield* Console.log(JSON.stringify(records));
  }));
} finally {
  await runtime.dispose();
}
`;

const RegistryRecordsSchema = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      manifest: Schema.Struct({
        module: Schema.Struct({ id: Schema.String }),
        publicSurface: Schema.Struct({
          resourceTypes: Schema.Array(Schema.Struct({ key: Schema.String })),
          staffSearch: Schema.optionalKey(Schema.Unknown),
        }),
      }),
      vertical: Schema.String,
    }),
  ),
);

const readManifests = (verticals: readonly string[]) =>
  Effect.gen(function* readPublishedManifests() {
    const path = yield* Path.Path;
    const result = yield* collectToolingProcess(
      ChildProcess.make(process.execPath, ['--input-type=module', '--eval', registryProbe, ...verticals], {
        cwd: path.resolve(import.meta.dirname, '../..'),
        extendEnv: true,
        stderr: 'pipe',
        stdin: 'ignore',
        stdout: 'pipe',
      }),
    );
    if (result.stderr.length > 0) {
      yield* Console.error(result.stderr);
    }
    expect(result.status, result.stderr).toBe(0);
    const records = yield* Schema.decodeUnknownEffect(RegistryRecordsSchema)(result.stdout);
    expect(records.map(({ vertical }) => vertical)).toEqual(verticals);
    return records;
  });

/** The registration itself is read exactly as OntOS Search reads it: an unknown key is unreadable. */
const decodeRegistrations = Schema.decodeUnknownResult(Schema.Array(OntosStaffSearchRegistrationSchema), {
  onExcessProperty: 'error',
});

type Registration = typeof OntosStaffSearchRegistrationSchema.Type;

type Declaration =
  | {
      readonly kind: 'declared';
      readonly registrations: readonly Registration[];
      readonly resourceTypes: readonly string[];
    }
  | { readonly kind: 'undeclared'; readonly problem: string };

/**
 * The declaration of one vertical, or why it has none: its registrations as the deployment contract
 * publishes them (each list read resolved against its registered descriptor), read as OntOS Search reads them.
 */
const declarationOf = (manifest: ManifestUnderTest): Declaration => {
  if (manifest.publicSurface.staffSearch === undefined) {
    return { kind: 'undeclared', problem: 'no staff search declaration' };
  }
  const registrations = decodeRegistrations(manifest.publicSurface.staffSearch);
  return Result.isFailure(registrations)
    ? { kind: 'undeclared', problem: 'the staff search declaration is not readable' }
    : {
        kind: 'declared',
        registrations: registrations.success,
        resourceTypes: manifest.publicSurface.resourceTypes.map(({ key }) => key),
      };
};

/** Every reason a vertical's declaration is not a complete, own declaration; empty when it is. */
const declarationProblems = (manifest: ManifestUnderTest): readonly string[] => {
  const declaration = declarationOf(manifest);
  if (declaration.kind === 'undeclared') {
    return [declaration.problem];
  }
  const moduleId = manifest.module.id;
  const units = declaration.registrations.map(({ unit }) => unit);
  const declared = new Set(declaration.resourceTypes);
  const registered = units.map(({ resourceType }) => resourceType);
  return [
    ...units.flatMap(({ moduleId: owner, resourceType, writerModuleKey }) =>
      owner === moduleId && writerModuleKey === moduleId ? [] : [`${resourceType} is not the module's own unit`],
    ),
    ...registered.flatMap((resourceType) =>
      declared.has(resourceType) ? [] : [`${resourceType} is not a resource type of the module`],
    ),
    ...(new Set(registered).size === registered.length ? [] : ['a unit is registered more than once']),
    ...(declaration.resourceTypes.length === 0 || registered.length > 0
      ? []
      : ['the module declares resource types but registers none of them']),
  ];
};

/** The adoption Core admits for each registered unit of a vertical, by resource type. */
const adoptionOf = (manifest: ManifestUnderTest): Readonly<Record<string, CoreSearchStaffAdoption>> => {
  const declaration = declarationOf(manifest);
  return declaration.kind === 'undeclared'
    ? {}
    : Object.fromEntries(
        declaration.registrations.map(({ declaration: unitDeclaration, unit }) => [
          unit.resourceType,
          admitCoreSearchStaffUnit(unitDeclaration),
        ]),
      );
};

const resourceTypesOf = (manifest: ManifestUnderTest): readonly string[] => {
  const declaration = declarationOf(manifest);
  return declaration.kind === 'undeclared' ? [] : declaration.resourceTypes;
};

const nothingToSearch: CoreSearchStaffAdoption = { kind: 'nothing-to-search' };

/** The verticals Core does not index, with the adoption of every resource type they own. */
const notIndexed = {
  availability: {},
  'commerce-cart': {
    'commerce.cart.cart': nothingToSearch,
    'commerce.cart.final-cart-candidate': nothingToSearch,
  },
  'commerce-search': {},
  'commerce-storefront-api': {},
  communications: {},
  pricing: {
    'commerce.pricing.commercial-fee': nothingToSearch,
    'commerce.pricing.price': nothingToSearch,
  },
} satisfies Readonly<Record<string, Readonly<Record<string, CoreSearchStaffAdoption>>>>;

describe('OntOS Search adoption registry', () => {
  it.effect('lists every MicroVertical under app/verticals', () =>
    Effect.gen(function* completeInventory() {
      const declared = yield* topologyVerticals;
      const verticals = readdirSync(new URL('../../verticals', import.meta.url), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map(({ name }) => name)
        .toSorted();
      expect(new Set(declared).size).toBe(declared.length);
      expect(declared.toSorted()).toStrictEqual(verticals);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect('reads an own, complete staff search declaration from every vertical', () =>
    Effect.gen(function* completeDeclarations() {
      const verticals = yield* topologyVerticals;
      const manifests = yield* readManifests(verticals);
      const problems = Object.fromEntries(
        manifests.flatMap(({ manifest, vertical }) => {
          const found = declarationProblems(manifest);
          return found.length === 0 ? [] : [[vertical, found]];
        }),
      );
      expect(problems).toStrictEqual({});
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect('declares every resource type of a vertical Core does not index, with its adoption', () =>
    Effect.gen(function* completeNonIndexedDeclarations() {
      const manifests = yield* readManifests(Object.keys(notIndexed));
      for (const [vertical, expected] of Object.entries(notIndexed)) {
        const { manifest } = yield* Effect.fromNullishOr(manifests.find((entry) => entry.vertical === vertical));
        expect(declarationProblems(manifest), vertical).toStrictEqual([]);
        expect(adoptionOf(manifest), vertical).toStrictEqual(expected);
        expect(resourceTypesOf(manifest).toSorted(), vertical).toStrictEqual(Object.keys(expected).toSorted());
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect('rejects missing, unknown, foreign, duplicate and undeclared registration metadata', () =>
    Effect.gen(function* invalidDeclarations() {
      const { manifest } = yield* Effect.fromNullishOr((yield* readManifests(['catalog']))[0]);
      const registrations = yield* Schema.decodeUnknownEffect(Schema.Array(OntosStaffSearchRegistrationSchema))(
        manifest.publicSurface.staffSearch,
      );
      expect(registrations.length).toBeGreaterThan(0);
      expect(declarationProblems(manifest)).toEqual([]);
      const withRegistrations = (
        staffSearch?: readonly Registration[],
        resourceTypes = manifest.publicSurface.resourceTypes,
      ): ManifestUnderTest => ({ ...manifest, publicSurface: { resourceTypes, staffSearch } });
      expect(declarationProblems(withRegistrations())).toEqual(['no staff search declaration']);
      expect(
        declarationProblems(
          withRegistrations(registrations.map((registration) => ({ ...registration, unexpected: true }))),
        ),
      ).toEqual(['the staff search declaration is not readable']);
      expect(
        declarationProblems({ ...manifest, module: { id: `${manifest.module.id}.other` } }).some((problem) =>
          problem.endsWith("is not the module's own unit"),
        ),
      ).toBe(true);
      expect(declarationProblems(withRegistrations([...registrations, ...registrations]))).toContain(
        'a unit is registered more than once',
      );
      expect(
        declarationProblems(withRegistrations(registrations, [])).some((problem) =>
          problem.endsWith('is not a resource type of the module'),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
