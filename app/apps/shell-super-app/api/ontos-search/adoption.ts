import {
  AccessDeclarationSchema,
  AccessFieldGroupSchema,
  AccessKeySchema,
  LEGAL_ENTITY_SCOPES,
} from '@app/core-runtime';
import type { AccessDeclaration, AccessFieldGroup, InstalledModuleCatalog, LegalEntityScope } from '@app/core-runtime';
import { LIST_ACCESS_DIMENSIONS, ListAccessDimensionSchema } from '@app/core-runtime/access/enforcement';
import type { ListAccessDimension } from '@app/core-runtime/access/enforcement';
import {
  admitCoreSearchStaffUnit,
  CoreSearchStaffUnitSchema,
  coreSearchStaffUnitKey,
} from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffUnitInput } from '@app/core-runtime/search/foundation/contracts';
import { compareCoreSearchText, coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchWeightClass } from '@app/core-runtime/search/structured/contracts';
import { Result, Schema } from 'effect';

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
 */

type InstalledContract = InstalledModuleCatalog['contracts'][number];

const STRICT = { onExcessProperty: 'error' } as const;
const IGNORE_EXCESS = { onExcessProperty: 'ignore' } as const;

/** The field read gates of one mapped field of the list read. */
const FieldGatesSchema = Schema.Struct({
  field: Schema.String.check(Schema.isMinLength(1)),
  gates: Schema.Array(AccessKeySchema),
});

/** The governed list read a unit is listed under, bound in the owner registration; its company scope is the declaration's. */
const ListReadBindingSchema = Schema.Struct({
  accessDeclaration: AccessDeclarationSchema,
  accessFieldGroups: Schema.Array(AccessFieldGroupSchema),
  fieldGates: Schema.Array(FieldGatesSchema),
});
type ListReadBinding = typeof ListReadBindingSchema.Type;

/** One owner registration of a unit, as the staff index contribution writes it. */
const StaffSearchRegistrationSchema = Schema.Struct({
  declaration: Schema.Struct({
    dimensions: Schema.Array(Schema.String),
    exactLookup: Schema.Boolean,
    fieldGrantsInexpressible: Schema.Boolean,
    legalEntityScope: Schema.Literals(LEGAL_ENTITY_SCOPES),
    searchable: Schema.Boolean,
  }),
  fields: Schema.Struct({
    body: Schema.Array(Schema.String),
    identifiers: Schema.Array(Schema.String),
    secondary: Schema.Array(Schema.String),
    title: Schema.String,
  }),
  listRead: Schema.optionalKey(ListReadBindingSchema),
  unit: CoreSearchStaffUnitSchema,
});
export type OntosSearchStaffRegistration = typeof StaffSearchRegistrationSchema.Type;

/** Only the registration slot of a public surface is read here; every other key belongs to the manifest. */
const decodeRegistrationSlot = Schema.decodeUnknownResult(
  Schema.Struct({ staffSearch: Schema.optionalKey(Schema.Unknown) }),
  IGNORE_EXCESS,
);
const decodeRegistrations = Schema.decodeUnknownResult(Schema.Array(StaffSearchRegistrationSchema), STRICT);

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
  /** Every field read gate governing indexed text, once each. */
  readonly fieldGates: readonly OntosSearchFieldGate[];
  /** The company scope of the list read and of the unit's entries (F-8). */
  readonly legalEntityScope: LegalEntityScope;
}

/** An indexed unit: searched for a caller its list declaration admits. */
export interface OntosSearchIndexedUnit {
  readonly carrier: OntosSearchUnitCarrier;
  readonly moduleId: string;
  /** The row dimensions the unit's entries project: the declared ones Core Access evaluates. */
  readonly projectedDimensions: readonly ListAccessDimension[];
  readonly unit: CoreSearchStaffUnitInput;
  readonly unitKey: string;
}

const BLOCKED = 'blocked';
const EXACT_LOOKUP_ONLY = 'exact-lookup-only';
const NOTHING_TO_SEARCH = 'nothing-to-search';
export const ONTOS_SEARCH_ADOPTION_STATES = [BLOCKED, EXACT_LOOKUP_ONLY, NOTHING_TO_SEARCH] as const;
export type OntosSearchAdoptionState = (typeof ONTOS_SEARCH_ADOPTION_STATES)[number];

/** A module or unit that discovery does not search, with the declared or decided reason. */
export interface OntosSearchAdoptionReport {
  readonly moduleId: string;
  readonly reason?: string;
  /** Absent when the whole module is reported. */
  readonly resourceType?: string;
  readonly state: OntosSearchAdoptionState;
}

export interface OntosSearchAdoption {
  readonly indexed: readonly OntosSearchIndexedUnit[];
  /** True when an installed module or unit with something to search is not indexed. */
  readonly partial: boolean;
  readonly reports: readonly OntosSearchAdoptionReport[];
}

export const NO_REGISTRATION = 'the module declares no staff search registration';
export const UNREADABLE_REGISTRATION = 'the staff search registration of the module is not readable';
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

const isListDimension = Schema.is(ListAccessDimensionSchema);

type FieldGateResolution =
  | { readonly gates: readonly OntosSearchFieldGate[]; readonly kind: 'gates' }
  | { readonly kind: 'inexpressible' }
  | { readonly kind: 'refused'; readonly reason: string };

const gateSetKey = (keys: readonly string[]): string =>
  coreSearchStableJson([...new Set(keys)].toSorted(compareCoreSearchText));

/**
 * The field gates of the unit. Every mapped field (title, secondary, body, identifier) has exactly
 * one entry naming field read gates of the list read. All fields of one role must be gated alike
 * and identifiers must be ungated; anything else is inexpressible.
 */
const fieldGatesOf = (registration: OntosSearchStaffRegistration, listRead: ListReadBinding): FieldGateResolution => {
  const { fields } = registration;
  const groups = new Map(listRead.accessFieldGroups.map((group) => [group.key, group]));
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
  const gates = [...groups.values()].flatMap((group): OntosSearchFieldGate[] => {
    const classes: CoreSearchWeightClass[] = [
      ...(title.has(group.key) ? [ROLE_CLASSES.title] : []),
      ...(secondary.has(group.key) ? [ROLE_CLASSES.secondary] : []),
      ...(body.has(group.key) ? [ROLE_CLASSES.body] : []),
    ];
    return classes.length === 0 ? [] : [{ classes, group, title: title.has(group.key) }];
  });
  return { gates, kind: 'gates' };
};

const blocked = (moduleId: string, reason: string, resourceType?: string): OntosSearchAdoptionReport =>
  resourceType === undefined
    ? { moduleId, reason, state: BLOCKED }
    : { moduleId, reason, resourceType, state: BLOCKED };

type UnitAdoption =
  | { readonly indexed: OntosSearchIndexedUnit; readonly kind: 'indexed' }
  | { readonly kind: 'report'; readonly report: OntosSearchAdoptionReport };

const report = (value: OntosSearchAdoptionReport): UnitAdoption => ({ kind: 'report', report: value });

/** Exact lookup only when the owner serves an exact lookup of the resource; otherwise blocked. */
const exactOrBlocked = (moduleId: string, registration: OntosSearchStaffRegistration, reason: string): UnitAdoption => {
  const { resourceType } = registration.unit;
  return registration.declaration.exactLookup
    ? report({ moduleId, reason, resourceType, state: EXACT_LOOKUP_ONLY })
    : report(blocked(moduleId, reason, resourceType));
};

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
  const admission = admitCoreSearchStaffUnit(declaration);
  if (admission.kind === NOTHING_TO_SEARCH) {
    return declaration.exactLookup
      ? report({ moduleId, reason: EXACT_READ_ONLY, resourceType, state: EXACT_LOOKUP_ONLY })
      : report({ moduleId, resourceType, state: NOTHING_TO_SEARCH });
  }
  if (admission.kind === EXACT_LOOKUP_ONLY || admission.kind === BLOCKED) {
    return report(
      admission.kind === BLOCKED
        ? blocked(moduleId, admission.reason, resourceType)
        : { moduleId, reason: admission.reason, resourceType, state: EXACT_LOOKUP_ONLY },
    );
  }
  if (listRead === undefined) {
    return exactOrBlocked(moduleId, registration, NO_LIST_READ);
  }
  if (listRead.accessDeclaration.kind !== 'read' || !listRead.accessDeclaration.key.startsWith(`${moduleId}.`)) {
    return report(blocked(moduleId, FOREIGN_LIST_READ, resourceType));
  }
  const fieldGates = fieldGatesOf(registration, listRead);
  if (fieldGates.kind === 'refused') {
    return report(blocked(moduleId, fieldGates.reason, resourceType));
  }
  if (fieldGates.kind === 'inexpressible') {
    return exactOrBlocked(moduleId, registration, INEXPRESSIBLE_FIELD_GATES);
  }
  return {
    indexed: {
      carrier: {
        accessDeclaration: listRead.accessDeclaration,
        fieldGates: fieldGates.gates,
        legalEntityScope: declaration.legalEntityScope,
      },
      moduleId,
      projectedDimensions: LIST_ACCESS_DIMENSIONS.filter((dimension) =>
        declaration.dimensions.some((declared) => isListDimension(declared) && declared === dimension),
      ),
      unit,
      unitKey: coreSearchStaffUnitKey(unit),
    },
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
  const slot = decodeRegistrationSlot(contract.manifest.publicSurface);
  if (Result.isFailure(slot) || slot.success.staffSearch === undefined) {
    return [report(blocked(moduleId, NO_REGISTRATION))];
  }
  const decoded = decodeRegistrations(slot.success.staffSearch);
  if (Result.isFailure(decoded)) {
    return [report(blocked(moduleId, UNREADABLE_REGISTRATION))];
  }
  const registrations: readonly OntosSearchStaffRegistration[] = decoded.success;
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
 * The adoption of every installed module of the catalog, in module and resource type order. The
 * registry is partial whenever something an owner could search is not indexed (blocked or exact
 * lookup only); nothing to search does not make it partial.
 */
export const ontosSearchAdoption = (catalog: Pick<InstalledModuleCatalog, 'contracts'>): OntosSearchAdoption => {
  const adoptions = catalog.contracts.flatMap(adoptModule);
  const indexed = adoptions
    .flatMap((adoption) => (adoption.kind === 'indexed' ? [adoption.indexed] : []))
    .toSorted((left, right) => compareCoreSearchText(left.unitKey, right.unitKey));
  const reports = adoptions
    .flatMap((adoption) => (adoption.kind === 'report' ? [adoption.report] : []))
    .toSorted(reportOrder);
  return {
    indexed,
    partial: reports.some(({ state }) => state !== NOTHING_TO_SEARCH),
    reports,
  };
};
