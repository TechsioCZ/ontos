import type { AccessDeclaration, AccessFieldGroup, InstalledModuleCatalog, LegalEntityScope } from '@app/core-runtime';
import {
  LIST_ACCESS_DIMENSIONS,
  ListAccessDimensionSchema,
  hasUnrecordedSearchAliases,
  isPendingFieldGroup,
} from '@app/core-runtime/access/enforcement';
import type { ListAccessDimension, OtherReadGates } from '@app/core-runtime/access/enforcement';
import {
  admitCoreSearchStaffRegistration,
  coreSearchStaffUnitKey,
} from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffUnitInput } from '@app/core-runtime/search/foundation/contracts';
import { compareCoreSearchText, coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchWeightClass } from '@app/core-runtime/search/structured/contracts';
import { Schema } from 'effect';

/*
 * The adoption registry of OntOS Search (F-4). Every installed MicroVertical takes part in staff
 * search in exactly one declared way, read from its own installed manifest registration
 * (`publicSurface.staffSearch`): a unit is indexed, exact-lookup only, nothing to search, or blocked
 * with a reason. A missing declaration is never an allow, and a blocked unit is reported, never
 * searched as visible to everyone.
 *
 * An indexed unit carries the governed list read its records are listed under (`listRead`): the
 * owner's own LIST declaration and its field read gates, bound in the registration itself, and the
 * company scope of that read (`declaration.legalEntityScope`, F-8), the one the Core unit row was
 * provisioned with. No Shell search contribution or search descriptor is consulted. Every
 * mapped field names the field read gates of that list read that govern it (`fieldGates`; an empty
 * list attests no additional gate), so a caller's denied field hides exactly the title and the
 * whole weight classes it maps to. Field gates the corpus cannot represent that way (fields of one
 * role gated differently, or a gated identifier, which no hidden class can hide) make the unit
 * exact-lookup only when the owner serves an exact lookup, otherwise blocked.
 *
 * This is the installed catalog's classification, never a caller's coverage: a discovery reports a
 * unit to a caller only when its module is readable in the tenant and the caller's own list access
 * establishes visibility of its records. A report therefore keeps the owner's own module list read
 * (`visibility`) when the registration binds one; a unit without it has no authority anyone could be
 * shown a report under, and is never reported.
 */

type InstalledContract = InstalledModuleCatalog['contracts'][number];

/** One owner registration of a unit, as Core decoded it from the installed manifest. */
export type OntosSearchStaffRegistration = NonNullable<
  InstalledContract['manifest']['publicSurface']['staffSearch']
>[number];
/** The governed list read a unit is listed under, bound in the owner registration; its company scope is the declaration's. */
type ListReadBinding = NonNullable<OntosSearchStaffRegistration['listRead']>;

/** The weight class of each text role of the neutral profile: title A, secondary B, body C. */
const ROLE_CLASSES = { body: 'C', secondary: 'B', title: 'A' } as const satisfies Record<string, CoreSearchWeightClass>;

/** One field read gate of a unit and the text it hides when the caller is denied it. */
export interface OntosSearchFieldGate {
  /** Weight classes whose text the gate governs. */
  readonly classes: readonly CoreSearchWeightClass[];
  readonly group: AccessFieldGroup;
  /** The gate governs the title. */
  readonly title: boolean;
}

/** What the one batched authority phase asks for an indexed unit. */
export interface OntosSearchUnitCarrier {
  readonly accessDeclaration: AccessDeclaration;
  /** Each field read gate, scoped to the paths of one indexed weight class. */
  readonly fieldGates: readonly OntosSearchFieldGate[];
  /** The company scope the unit's governed read is decided in (F-8). */
  readonly legalEntityScope: LegalEntityScope;
  /**
   * The read is decided in the selected company while the unit's entries name no company
   * (`unrecorded-legal-entity`): the company question admits the entries without a company.
   */
  readonly unrecordedLegalEntity: boolean;
}

/**
 * The owner's published visibility function of an owner-checked unit (`CoreSearchStaffOwnerVisibility`):
 * Core's page statement admits an entry of the unit only when it names the record for the caller.
 */
export interface OntosSearchOwnerCheck {
  readonly sqlFunction: string;
}

/** An indexed unit: searched for a caller its governed read declaration admits. */
export interface OntosSearchIndexedUnit {
  readonly carrier: OntosSearchUnitCarrier;
  readonly moduleId: string;
  /** Present exactly for an owner-checked unit. */
  readonly ownerCheck?: OntosSearchOwnerCheck;
  /** The row dimensions the unit's entries project: the declared ones Core Access evaluates. */
  readonly projectedDimensions: readonly ListAccessDimension[];
  /** The owner registration the unit is indexed under; its fingerprint binds every decision taken for it. */
  readonly registration: OntosSearchStaffRegistration;
  readonly unit: CoreSearchStaffUnitInput;
  readonly unitKey: string;
}

const BLOCKED = 'blocked';
const EXACT_LOOKUP_ONLY = 'exact-lookup-only';
const NOTHING_TO_SEARCH = 'nothing-to-search';
export const ONTOS_SEARCH_ADOPTION_STATES = [BLOCKED, EXACT_LOOKUP_ONLY, NOTHING_TO_SEARCH] as const;
export type OntosSearchAdoptionState = (typeof ONTOS_SEARCH_ADOPTION_STATES)[number];

/** The owner's own list read of a unit: what a caller's visibility of the unit's records is asked under. */
export interface OntosSearchVisibility {
  readonly accessDeclaration: AccessDeclaration;
  readonly legalEntityScope: LegalEntityScope;
  readonly projectedDimensions: readonly ListAccessDimension[];
}

/** A module or unit that discovery does not search, with the declared or decided reason. */
export interface OntosSearchAdoptionReport {
  readonly moduleId: string;
  readonly reason?: string;
  /** Absent when the whole module is reported. */
  readonly resourceType?: string;
  readonly state: OntosSearchAdoptionState;
  /** The owner's module list read of the unit; absent when no authority could establish anyone's visibility. */
  readonly visibility?: OntosSearchVisibility;
}

export interface OntosSearchAdoption {
  readonly indexed: readonly OntosSearchIndexedUnit[];
  readonly reports: readonly OntosSearchAdoptionReport[];
}

export const NO_REGISTRATION = 'the module declares no staff search registration';
export const UNREGISTERED_RESOURCE = 'the module does not register this resource type for staff search';
export const FOREIGN_UNIT = 'the unit is not the module’s own resource written by the module';
export const UNDECLARED_RESOURCE = 'the unit names a resource type the module does not declare';
export const REPEATED_UNIT = 'the unit is registered more than once';
export const NO_LIST_READ = 'the unit binds no governed list read';
export const FOREIGN_LIST_READ = 'the bound list read is not a read declaration of the module';
export const INVALID_FIELD_GATES = 'the field read gates of the list read are not distinct field read declarations';
export const INCOMPLETE_FIELD_AUTHORITY = 'the field gates do not cover exactly the mapped fields';
export const UNRESOLVED_FIELD_GATE = 'a named field gate is not a field read gate of the list read';
export const INEXPRESSIBLE_FIELD_GATES =
  'field gates differ within one weight class or gate an identifier, which hidden classes cannot represent';
export const EXACT_READ_ONLY = 'the unit is not searchable, only read exactly by reference';
export const UNRECORDED_SEARCH_ALIASES =
  'a published release of its list read records no Search aliases, so a mapped field may carry text a removed gate protected';
export const UNKNOWN_LIST_READ =
  'a published release gates a mapped field under another read of the resource, and no release records which read listed the unit';
export const UNISOLATED_FIELD_GATES =
  'a published release gates this unit in a way its index cannot separate, such as its identifier';
export const UNKNOWN_FIELD_PATHS =
  'a published release of its list read records no field paths, so what its field groups governed is unknown';

const isListDimension = Schema.is(ListAccessDimensionSchema);

type FieldGateResolution =
  | { readonly gates: readonly OntosSearchFieldGate[]; readonly kind: 'gates' }
  | { readonly kind: 'inexpressible' }
  | { readonly kind: 'refused'; readonly reason: string };

const gateSetKey = (keys: readonly string[]): string =>
  coreSearchStableJson([...new Set(keys)].toSorted(compareCoreSearchText));

// Match the owner manifest's nested field semantics. A removed group may now be
// absent from the registration, so the manifest's gate keys alone are insufficient.
const governsMappedField = (path: string, field: string): boolean =>
  path === field || path.startsWith(`${field}.`) || field.startsWith(`${path}.`);

const governsByPath = (group: AccessFieldGroup, field: string): boolean =>
  group.fields.some((path) => governsMappedField(path, field));

// Only this local index distinguishes live and pending paths of the same key.
// Both still carry the owner's exact declaration key into Core.
const gateIdentity = (group: AccessFieldGroup): string =>
  isPendingFieldGroup(group) ? `pending:${group.key}` : group.key;

const gateForFields = (group: AccessFieldGroup, mapped: readonly string[]): AccessFieldGroup => {
  const paths = group.fields.filter((path) => mapped.some((field) => governsMappedField(path, field)));
  // An explicit owner gate on an alias may have no corresponding field path.
  // In that case the caller must hold the full group.
  const alias = mapped.some((field) => !paths.some((path) => governsMappedField(path, field)));
  return alias ? group : { ...group, fields: paths };
};

/**
 * The field gates of the unit. Every mapped field (title, secondary, body, identifier) has exactly
 * one entry naming field read gates of the list read. All fields of one role must be gated alike
 * and identifiers must be ungated; anything else is inexpressible.
 */
const fieldGatesOf = (
  registration: OntosSearchStaffRegistration,
  listRead: {
    readonly accessFieldGroups: readonly AccessFieldGroup[];
    readonly fieldGates: readonly { readonly field: string; readonly gates: readonly string[] }[];
  },
): FieldGateResolution => {
  const { fields } = registration;
  const groups = new Map(listRead.accessFieldGroups.map((group) => [gateIdentity(group), group]));
  if (
    groups.size !== listRead.accessFieldGroups.length ||
    listRead.accessFieldGroups.some(({ kind }) => kind !== 'field_read')
  ) {
    return { kind: 'refused', reason: INVALID_FIELD_GATES };
  }
  const mapped = [fields.title, ...fields.secondary, ...fields.body, ...fields.identifiers];
  const byField = new Map(listRead.fieldGates.map(({ field, gates }) => [field, gates]));
  if (
    byField.size !== listRead.fieldGates.length ||
    new Set(mapped).size !== mapped.length ||
    byField.size !== mapped.length ||
    mapped.some((field) => !byField.has(field))
  ) {
    return { kind: 'refused', reason: INCOMPLETE_FIELD_AUTHORITY };
  }
  if (listRead.fieldGates.some(({ gates }) => gates.some((key) => !groups.has(key)))) {
    return { kind: 'refused', reason: UNRESOLVED_FIELD_GATE };
  }
  const keysOf = (field: string): readonly string[] => byField.get(field) ?? [];
  const roleKeys = (roleFields: readonly string[]): ReadonlySet<string> | undefined =>
    new Set(roleFields.map((field) => gateSetKey(keysOf(field)))).size > 1
      ? undefined
      : new Set(roleFields.flatMap(keysOf));
  const title = roleKeys([fields.title]);
  const secondary = roleKeys(fields.secondary);
  const body = roleKeys(fields.body);
  if (
    title === undefined ||
    secondary === undefined ||
    body === undefined ||
    fields.identifiers.some((field) => keysOf(field).length > 0)
  ) {
    return { kind: 'inexpressible' };
  }
  // Ask Core about each weight class separately. A pin that covers the title
  // need not cover newly added body text under the very same capability key.
  const roles = [
    { fields: [fields.title], keys: title, weight: ROLE_CLASSES.title },
    { fields: fields.secondary, keys: secondary, weight: ROLE_CLASSES.secondary },
    { fields: fields.body, keys: body, weight: ROLE_CLASSES.body },
  ];
  const gates = [...groups.values()].flatMap((group) =>
    roles.flatMap((role): OntosSearchFieldGate[] => {
      if (!role.keys.has(gateIdentity(group))) {
        return [];
      }
      return [
        {
          classes: [role.weight],
          group: gateForFields(group, role.fields),
          title: role.weight === ROLE_CLASSES.title,
        },
      ];
    }),
  );
  return { gates, kind: 'gates' };
};

// Different releases can retire paths of the same key. All pending paths are
// dark, so their union is one gate. Duplicate live keys remain a binding error.
const mergePendingPaths = (groups: readonly AccessFieldGroup[]): readonly AccessFieldGroup[] => {
  const pending = new Map<string, AccessFieldGroup>();
  const live: AccessFieldGroup[] = [];
  for (const group of groups) {
    if (isPendingFieldGroup(group)) {
      const fields = pending.get(group.key)?.fields ?? [];
      pending.set(group.key, { ...group, fields: [...new Set([...fields, ...group.fields])] });
    } else {
      live.push(group);
    }
  }
  return [...live, ...pending.values()];
};

/**
 * Whether no alias gate can have been dropped. A release without the alias record may have been served
 * with a gate that only a registration named, so every mapped field must still be gated by each such
 * group, by the owner's gate or by one of the group's paths.
 */
export const aliasContinuityProven = (listRead: ListReadBinding, groups: readonly AccessFieldGroup[]): boolean => {
  const stillGated = (key: string, { field, gates }: ListReadBinding['fieldGates'][number]): boolean =>
    gates.some((gate) => gate === key) || groups.some((group) => group.key === key && governsByPath(group, field));
  return groups
    .filter(hasUnrecordedSearchAliases)
    .every(({ key }) => listRead.fieldGates.every((gate) => stillGated(key, gate)));
};

// `path` names the whole of `field`, or an object that holds it.
const coversField = (path: string, field: string): boolean => path === field || field.startsWith(`${path}.`);

/**
 * Whether no gate can have been left behind on another list read of the unit (#2251 C1): wherever another
 * read's group may have protected part of a mapped field, this list read protects at least as much.
 */
export const listReadContinuityProven = (
  listRead: ListReadBinding,
  groups: readonly AccessFieldGroup[],
  others: OtherReadGates,
): boolean => {
  const own = groups.flatMap((group) => group.fields);
  const gated = (field: string): boolean => own.some((path) => coversField(path, field));
  return listRead.fieldGates.every(
    ({ field }) =>
      gated(field) ||
      (!others.everyField && others.paths.every((path) => !governsMappedField(path, field) || gated(path))),
  );
};

/** Keep the owner's explicit gates and add every released path, including dark paths.
 * A gated identifier or conflicting gates in one class cannot be isolated by the corpus,
 * and an alias of unknown continuity cannot be shown to be ungated.
 * Refuse that unit before any match or count, keeping unrelated units available.
 */
export const releasedSearchGates = (
  registration: OntosSearchStaffRegistration,
  listRead: ListReadBinding,
  released: readonly AccessFieldGroup[],
): readonly OntosSearchFieldGate[] | undefined => {
  const groups = mergePendingPaths(released);
  if (!aliasContinuityProven(listRead, groups)) {
    return undefined;
  }
  const fieldGates = listRead.fieldGates.map(({ field, gates }) => {
    const required = groups.filter((group) => governsByPath(group, field));
    // An alias has no path to narrow its gate. Require both the live and pending
    // parts of its group, preserving unresolved keys for the binding check.
    const aliases = gates.flatMap((key) => {
      if (required.some((group) => group.key === key)) {
        return [];
      }
      const parts = groups.filter((group) => group.key === key);
      return parts.length === 0 ? [key] : parts.map(gateIdentity);
    });
    return { field, gates: [...new Set([...aliases, ...required.map(gateIdentity)])] };
  });
  const result = fieldGatesOf(registration, {
    accessFieldGroups: groups,
    fieldGates,
  });
  return result.kind === 'gates' ? result.gates : undefined;
};

const blocked = (moduleId: string, reason: string, resourceType?: string): OntosSearchAdoptionReport =>
  resourceType === undefined
    ? { moduleId, reason, state: BLOCKED }
    : { moduleId, reason, resourceType, state: BLOCKED };

type UnitAdoption =
  | { readonly indexed: OntosSearchIndexedUnit; readonly kind: 'indexed' }
  | { readonly kind: 'report'; readonly report: OntosSearchAdoptionReport };

const report = (value: OntosSearchAdoptionReport): UnitAdoption => ({ kind: 'report', report: value });

/** The row dimensions a unit's entries project: the declared ones Core Access evaluates. */
const projectedDimensionsOf = (registration: OntosSearchStaffRegistration): readonly ListAccessDimension[] =>
  LIST_ACCESS_DIMENSIONS.filter((dimension) =>
    registration.declaration.dimensions.some((declared) => isListDimension(declared) && declared === dimension),
  );

/** A bound list read is a read declaration of the module itself. */
const isModuleListRead = (moduleId: string, listRead: ListReadBinding): boolean =>
  listRead.accessDeclaration.kind === 'read' && listRead.accessDeclaration.key.startsWith(`${moduleId}.`);

/** The owner's own module list read the registration binds, or none when it binds no such read. */
const visibilityOf = (
  moduleId: string,
  registration: OntosSearchStaffRegistration,
): OntosSearchVisibility | undefined => {
  const { listRead } = registration;
  return listRead === undefined || !isModuleListRead(moduleId, listRead)
    ? undefined
    : {
        accessDeclaration: listRead.accessDeclaration,
        legalEntityScope: listRead.legalEntityScope ?? registration.declaration.legalEntityScope,
        projectedDimensions: projectedDimensionsOf(registration),
      };
};

/** A unit report that keeps the owner's list read, when the registration binds one, to establish visibility. */
const unitReport = (
  moduleId: string,
  registration: OntosSearchStaffRegistration,
  value: Omit<OntosSearchAdoptionReport, 'moduleId' | 'resourceType' | 'visibility'>,
): UnitAdoption => {
  const visibility = visibilityOf(moduleId, registration);
  const base = { ...value, moduleId, resourceType: registration.unit.resourceType };
  return report(visibility === undefined ? base : { ...base, visibility });
};

/** Exact lookup only when the owner serves an exact lookup of the resource; otherwise blocked. */
const exactOrBlocked = (moduleId: string, registration: OntosSearchStaffRegistration, reason: string): UnitAdoption =>
  unitReport(moduleId, registration, {
    reason,
    state: registration.declaration.exactLookup ? EXACT_LOOKUP_ONLY : BLOCKED,
  });

/** The adoption of one registration of a module, decided on the owner's declaration and its bound list read. */
const adoptUnit = (
  contract: InstalledContract,
  registration: OntosSearchStaffRegistration,
  repeated: boolean,
): UnitAdoption => {
  const moduleId = contract.manifest.module.id;
  const { declaration, listRead, unit } = registration;
  const { resourceType } = unit;
  if (unit.moduleId !== moduleId || unit.writerModuleKey !== moduleId) {
    return report(blocked(moduleId, FOREIGN_UNIT, resourceType));
  }
  if (!contract.manifest.publicSurface.resourceTypes.some(({ key }) => key === resourceType)) {
    return report(blocked(moduleId, UNDECLARED_RESOURCE, resourceType));
  }
  if (repeated) {
    return report(blocked(moduleId, REPEATED_UNIT, resourceType));
  }
  // Core's one admission decision of the registration, the one its provisioning takes as well.
  const admission = admitCoreSearchStaffRegistration(registration);
  if (admission.kind === NOTHING_TO_SEARCH) {
    return unitReport(
      moduleId,
      registration,
      declaration.exactLookup ? { reason: EXACT_READ_ONLY, state: EXACT_LOOKUP_ONLY } : { state: NOTHING_TO_SEARCH },
    );
  }
  if (admission.kind === EXACT_LOOKUP_ONLY || admission.kind === BLOCKED) {
    return unitReport(moduleId, registration, { reason: admission.reason, state: admission.kind });
  }
  if (listRead === undefined) {
    return exactOrBlocked(moduleId, registration, NO_LIST_READ);
  }
  if (!isModuleListRead(moduleId, listRead)) {
    return report(blocked(moduleId, FOREIGN_LIST_READ, resourceType));
  }
  const fieldGates = fieldGatesOf(registration, listRead);
  if (fieldGates.kind === 'refused') {
    return unitReport(moduleId, registration, { reason: fieldGates.reason, state: BLOCKED });
  }
  if (fieldGates.kind === 'inexpressible') {
    return exactOrBlocked(moduleId, registration, INEXPRESSIBLE_FIELD_GATES);
  }
  const indexed: OntosSearchIndexedUnit = {
    carrier: {
      accessDeclaration: listRead.accessDeclaration,
      fieldGates: fieldGates.gates,
      legalEntityScope: listRead.legalEntityScope ?? declaration.legalEntityScope,
      unrecordedLegalEntity: listRead.legalEntityScope !== undefined,
    },
    moduleId,
    projectedDimensions: projectedDimensionsOf(registration),
    registration,
    unit,
    unitKey: coreSearchStaffUnitKey(unit),
  };
  const { ownerVisibility } = registration;
  return {
    indexed:
      ownerVisibility === undefined
        ? indexed
        : { ...indexed, ownerCheck: { sqlFunction: ownerVisibility.sqlFunction } },
    kind: 'indexed',
  };
};

/**
 * Every unit adoption of one installed module. No registration slot blocks the module; an empty
 * registration of a module without resource types has nothing to search; a declared resource type
 * no registration covers is blocked on its own.
 */
const adoptModule = (contract: InstalledContract): readonly UnitAdoption[] => {
  const moduleId = contract.manifest.module.id;
  const registrations = contract.manifest.publicSurface.staffSearch;
  if (registrations === undefined) {
    return [report(blocked(moduleId, NO_REGISTRATION))];
  }
  const declared = contract.manifest.publicSurface.resourceTypes.map(({ key }) => key);
  if (registrations.length === 0 && declared.length === 0) {
    return [report({ moduleId, state: NOTHING_TO_SEARCH })];
  }
  const counts = new Map<string, number>();
  for (const { unit } of registrations) {
    const key = coreSearchStaffUnitKey(unit);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const registered: ReadonlySet<string> = new Set(registrations.map(({ unit }) => unit.resourceType));
  return [
    ...registrations.map((registration) =>
      adoptUnit(contract, registration, (counts.get(coreSearchStaffUnitKey(registration.unit)) ?? 0) > 1),
    ),
    ...declared.flatMap((resourceType) =>
      registered.has(resourceType) ? [] : [report(blocked(moduleId, UNREGISTERED_RESOURCE, resourceType))],
    ),
  ];
};

const reportOrder = (left: OntosSearchAdoptionReport, right: OntosSearchAdoptionReport): number =>
  compareCoreSearchText(left.moduleId, right.moduleId) ||
  compareCoreSearchText(left.resourceType ?? '', right.resourceType ?? '') ||
  compareCoreSearchText(left.reason ?? '', right.reason ?? '');

/**
 * The adoption of every installed module of the catalog, in module and resource type order: its
 * indexed units and the classification of everything else. Whether a report concerns a caller, and
 * whether it makes an answer partial, is decided per discovery (`discovery.ts`), never release-wide.
 */
export const ontosSearchAdoption = (catalog: Pick<InstalledModuleCatalog, 'contracts'>): OntosSearchAdoption => {
  const adoptions = catalog.contracts.flatMap(adoptModule);
  const indexed = adoptions
    .flatMap((adoption) => (adoption.kind === 'indexed' ? [adoption.indexed] : []))
    .toSorted((left, right) => compareCoreSearchText(left.unitKey, right.unitKey));
  const reports = adoptions
    .flatMap((adoption) => (adoption.kind === 'report' ? [adoption.report] : []))
    .toSorted(reportOrder);
  return { indexed, reports };
};
