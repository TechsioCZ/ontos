import { LEGAL_ENTITY_SCOPES } from '../../packages/core-runtime/src/operations/legal-entity-scope.ts';
import type { LegalEntityScope } from '../../packages/core-runtime/src/operations/legal-entity-scope.ts';
import demoLegacyScopes from './demo-legacy-scopes.json' with { type: 'json' };
import legacyScopes from './legacy-scopes.json' with { type: 'json' };

// Frozen from d3651ad4ab16. Its releases did not record scope.
// The demo trunk's list is frozen from demo 7355104b10, whose DEV releases did not record scope either; it holds the
// scope demo served, so it is consulted first for a key both lines served with different scopes.
const originalScopes = new Map(
  [legacyScopes, demoLegacyScopes].flatMap((inventory) =>
    LEGAL_ENTITY_SCOPES.flatMap((scope) => inventory[scope].map((key) => [key, scope] as const)),
  ),
);

interface ScopeAttestation {
  readonly key: string;
  readonly renamedFrom: readonly string[];
  readonly scope: LegalEntityScope;
}

// Append on review of a like-for-like legacy rename. Keep the evidence after
// lineage is removed from the declaration and never reassign a key's scope.
const reviewedRenames: readonly ScopeAttestation[] = [];

interface ScopedDeclaration {
  readonly key: string;
  readonly lineage?: { readonly renamedFrom?: readonly string[]; readonly splitFrom?: string };
  readonly meaningVersion?: string;
}

const matchesAttestation = (
  lineage: ScopedDeclaration['lineage'],
  attestation: ScopeAttestation | undefined,
): boolean => {
  if (lineage?.splitFrom !== undefined) {
    return false;
  }
  const parents = lineage?.renamedFrom;
  if (parents === undefined) {
    return true;
  }
  const expected = new Set(attestation?.renamedFrom);
  return parents.length === expected.size && parents.every((parent) => expected.has(parent));
};

export const scopeVersionIssue = (
  scope: string | undefined,
  declarations: readonly ScopedDeclaration[],
  renames: readonly ScopeAttestation[] = reviewedRenames,
): string | undefined => {
  if (scope !== 'required' && scope !== 'optional' && scope !== 'forbidden') {
    return 'legalEntityScope must be a static required, optional or forbidden literal';
  }
  const successors = new Map<string, ScopeAttestation>();
  const knownScope = (key: string) => originalScopes.get(key) ?? successors.get(key)?.scope;
  for (const rename of renames) {
    if (
      knownScope(rename.key) !== undefined ||
      rename.renamedFrom.length === 0 ||
      rename.renamedFrom.some((prior) => knownScope(prior) !== rename.scope)
    ) {
      return `Invalid legacy scope attestation for ${rename.key}`;
    }
    successors.set(rename.key, rename);
  }
  const marker = `scope.${scope}`;
  for (const { key, lineage, meaningVersion } of declarations) {
    if (
      knownScope(key) === scope &&
      meaningVersion?.startsWith('scope.') !== true &&
      matchesAttestation(lineage, successors.get(key))
    ) {
      continue;
    }
    if (meaningVersion !== marker && meaningVersion?.startsWith(`${marker}.`) !== true) {
      return `${key} requires meaningVersion "${marker}" or "${marker}.<version>" for this legalEntityScope`;
    }
  }
  return undefined;
};
