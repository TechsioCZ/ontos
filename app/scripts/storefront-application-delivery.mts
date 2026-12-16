import { Array as EffectArray, Order, Schema } from 'effect';

import { workspaceConsumerClosure } from './workspace-consumer-closure.mts';
import type { WorkspaceConsumer } from './workspace-consumer-closure.mts';

/**
 * A storefront application is its own delivery unit: it is built and tested with the workspace and
 * deployed per Storefront, outside the Shell, verticals, migrator and SpiceDB.
 */
export const StorefrontApplicationSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literal('storefront-application'),
  package: Schema.String,
  path: Schema.String,
});
export type StorefrontApplication = typeof StorefrontApplicationSchema.Type;

export const StorefrontApplicationOwnerSchema = Schema.Struct({
  id: Schema.String,
  package: Schema.String,
  path: Schema.String,
});
export type StorefrontApplicationOwner = typeof StorefrontApplicationOwnerSchema.Type;

const STOREFRONT_PATH_PATTERN = /^apps\/[a-z0-9][a-z0-9-]*$/u;

interface StorefrontTopology {
  readonly applicationOwners: readonly StorefrontApplicationOwner[];
  readonly applications: readonly StorefrontApplication[];
  /** Identities the Shell, verticals and shared packages already use. */
  readonly reservedIds: ReadonlySet<string>;
  /** Owners of OntOS delivery units and shared packages. */
  readonly workspaceOwners: readonly { readonly id?: string | undefined; readonly path?: string | undefined }[];
}

export const storefrontTopologyViolations = ({
  applicationOwners,
  applications,
  reservedIds,
  workspaceOwners,
}: StorefrontTopology): readonly string[] => {
  const violations: string[] = [];
  const ownersById = new Map(applicationOwners.map((owner) => [owner.id, owner]));
  const ids = new Set<string>();
  for (const { id, package: packageName, path } of applications) {
    if (ids.has(id) || reservedIds.has(id)) {
      violations.push(`reference topology reuses delivery identity "${id}" for a storefront application`);
    }
    ids.add(id);
    if (!STOREFRONT_PATH_PATTERN.test(path)) {
      violations.push(`storefront application "${id}" at "${path}" must be a direct child of apps/`);
    }
    if (workspaceOwners.some((owner) => owner.id === id || owner.path === path)) {
      violations.push(`storefront application "${id}" must not also be listed in topology/ownership.json owners`);
    }
    const owner = ownersById.get(id);
    if (owner?.package !== packageName || owner.path !== path) {
      violations.push(`topology and ownership disagree for storefront application "${id}"`);
    }
  }
  for (const { id } of applicationOwners) {
    if (!ids.has(id)) {
      violations.push(`storefront application owner "${id}" has no matching topology identity`);
    }
  }
  return violations;
};

const sorted = (names: ReadonlySet<string>): readonly string[] => EffectArray.sort([...names], Order.String);

/**
 * A storefront application reaches OntOS only through public contracts and HTTP, and no OntOS
 * package builds against a storefront application.
 */
export const storefrontDependencyViolations = (
  packages: readonly Pick<WorkspaceConsumer, 'dependencies' | 'name'>[],
  storefrontPackages: ReadonlySet<string>,
  unitPackages: ReadonlySet<string>,
): readonly string[] => {
  // Only declared dependencies count here: a public contract's producer is not something its consumer builds against.
  const declared = packages.map(({ dependencies, name }) => ({ dependencies, name }));
  const violations: string[] = [];
  for (const unit of sorted(unitPackages)) {
    const consumers = workspaceConsumerClosure(declared, [unit]);
    for (const application of sorted(storefrontPackages)) {
      if (consumers.has(application)) {
        violations.push(`storefront application "${application}" must not depend on delivery unit "${unit}"`);
      }
    }
  }
  for (const entry of declared) {
    for (const dependency of entry.dependencies) {
      if (storefrontPackages.has(dependency)) {
        violations.push(`workspace package "${entry.name}" must not depend on storefront application "${dependency}"`);
      }
    }
  }
  return violations;
};
