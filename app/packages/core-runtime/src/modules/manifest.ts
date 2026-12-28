import { ONTOS_MODULE_CONTRACT_SCHEMA_VERSION } from './manifest-constants.ts';
import { Predicate, Result, Schema } from 'effect';
import type { SchemaAST } from 'effect';
import { HttpApi } from 'effect/http-api';

import type { AccessDeclaration, AccessFieldGroup } from '../authorization/access-declaration.ts';
import { fieldWriteGroupSchemaIssue } from '../authorization/field-group-paths.ts';
import {
  AccessDeclarationSchema,
  AccessFieldGroupSchema,
  AccessKeySchema,
  AccessKeySyntaxSchema,
  AccessActorSchema,
  AccessWorkloadSchema,
  WorkloadKeySchema,
  accessCarrierIssue,
  workloadKeyBelongsToModule,
} from '../authorization/access-declaration.ts';
import { isRegisteredSystemWorkload, systemWorkloadKeyIssue } from '../auth/system-workload-registration.ts';
import type { SystemWorkloadRegistration } from '../auth/system-workload-registration.ts';
import type { AnyActionRegistration } from '../actions/definition.ts';
import { isActionRegistration } from '../actions/definition.ts';
import type { AnyReadRegistration } from '../reads/definition.ts';
import { governedReadRegistration, isReadRegistration } from '../reads/definition.ts';
import { TENANT_PERMISSION_KEYS } from '../permissions/context-permissions.ts';
import { BusinessPermissionDescriptorSchema, defineBusinessPermission } from '../permissions/business-permission.ts';
import type { BusinessPermissionDescriptor } from '../permissions/business-permission.ts';
import { OntosExternalIdentityProviderSchema } from '../auth/external-identity-provider.ts';
import type { OntosExternalIdentityProviderInput } from '../auth/external-identity-provider.ts';
import { OntosMcpContributionSchema } from './mcp-contribution.ts';
import { OntosRegisteredWorkloadCallsSchema } from './registered-workload-calls.ts';
import type { OntosRegisteredWorkloadCallInput } from './registered-workload-calls.ts';
import { executorEnrollmentsIssue, OntosExecutorEnrollmentsSchema } from './executor-enrollment.ts';
import type { OntosExecutorEnrollmentInput } from './executor-enrollment.ts';
import type { OntosMcpContributionInput } from './mcp-contribution.ts';
import { ModuleEntrypointSchema } from './module-entrypoint.ts';
import { LEGAL_ENTITY_SCOPES } from '../operations/legal-entity-scope.ts';
import {
  OntosShellContributionsSchema,
  ShellRecordPageSchema,
  shellRecordPageIssue,
  shellSearchPresentationBindingIssue,
  shellSearchPresentationPageIssue,
  validateShellContributions,
} from './shell-contribution.ts';
import { CORE_SEARCH_STAFF_OWNER_FUNCTION_PATTERN, CoreSearchStaffUnitSchema } from '../search/foundation/contracts.ts';
import type { OntosShellContributions } from './shell-contribution.ts';
import {
  OntosModuleIdSchema,
  OntosModuleRequirementsSchema,
  OntosOperationContractSchema,
  OntosOperationKeySchema,
  moduleDependencyDeclarationsIssue,
} from './module-dependency-contracts.ts';
import type { OntosModuleRequirements, OntosOperationContract } from './module-dependency-contracts.ts';

export {
  OntosCoreCapabilityRequirementSchema,
  OntosIntrinsicModuleRequirementSchema,
  OntosModuleIdSchema,
  OntosModuleRequirementsSchema,
  OntosOperationContractSchema,
  OntosOperationRequirementSchema,
  OntosRequiredOperationContractSchema,
} from './module-dependency-contracts.ts';
export type {
  OntosCoreCapabilityRequirement,
  OntosIntrinsicModuleRequirement,
  OntosModuleRequirements,
  OntosOperationContract,
  OntosOperationRequirement,
  OntosRequiredOperationContract,
} from './module-dependency-contracts.ts';

export { ONTOS_MODULE_CONTRACT_SCHEMA_VERSION } from './manifest-constants.ts';
export const ONTOS_MODULE_CONTRACT_PATH = '/.well-known/ontos-module-manifest.json' as const;
export const ONTOS_MODULE_CONTRACT_MAX_BYTES = 1024 * 1024;
export const ONTOS_MODULE_CONTRACT_TIMEOUT_MS = 5000;

const deploymentIdPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const moduleFederationBoundaryPattern = /^[A-Za-z][A-Za-z0-9]*$/u;
const schemaVersionPattern = /^\d+$/u;
const nonEmptyString = Schema.String.check(Schema.isMinLength(1));
/** The key of a registered read, as a deployment contract names it. */
const OntosReadKeySchema = Schema.NonEmptyString.pipe(Schema.brand('OntosReadKey'), Schema.decodeTo(Schema.String));

export const OntosDeploymentAppIdSchema = Schema.String.check(Schema.isPattern(deploymentIdPattern)).pipe(
  Schema.brand('OntosDeploymentAppId'),
  Schema.decodeTo(Schema.String),
);
export const OntosModuleKindSchema = Schema.Literals(['business_module', 'foundational_module', 'system_module']);
export const OntosModuleActivationStateSchema = Schema.Literals([
  'inactive',
  'active',
  'read_only',
  'suspended',
  'quarantined',
  'deprecated',
  'archived',
]);
export type OntosModuleId = typeof OntosModuleIdSchema.Type;
export type OntosDeploymentAppId = typeof OntosDeploymentAppIdSchema.Type;
export type OntosModuleKind = typeof OntosModuleKindSchema.Type;
export type OntosModuleActivationState = typeof OntosModuleActivationStateSchema.Type;

const OntosAccessFilteringSchema = Schema.Literals(['legal_entity_scope', 'resource_permission', 'tenant_scope']);
const OntosModuleFederationBoundaryIdSchema = Schema.String.check(
  Schema.isPattern(moduleFederationBoundaryPattern),
).pipe(Schema.brand('OntosModuleFederationBoundaryId'), Schema.decodeTo(Schema.String));

export const OntosModuleIdentitySchema = Schema.Struct({
  description: nonEmptyString,
  displayName: nonEmptyString,
  id: OntosModuleIdSchema,
  implementedAs: Schema.Literal('ultramodern_microvertical'),
  kind: OntosModuleKindSchema,
});

export const OntosModuleActivationSchema = Schema.Struct({
  defaultState: OntosModuleActivationStateSchema,
  /**
   * Other modules a Tenant gets with this one: activating this module installs each of them `active` in the same
   * transaction when the Tenant has no state for it yet. A state somebody set is never changed. Unlike an intrinsic
   * requirement, it never refuses an operation of this module.
   */
  installsWith: Schema.optionalKey(Schema.Array(OntosModuleIdSchema).check(Schema.isMaxLength(64))),
  preservesHistoryWhenInactive: Schema.Boolean,
  scope: Schema.Literal('tenant'),
  supportedStates: Schema.Array(OntosModuleActivationStateSchema),
});

/** A module never installs itself with itself, and names each module it installs with once. */
const installsWithIssue = (moduleId: string, installsWith: readonly string[] | undefined): string | undefined =>
  installsWith === undefined || (new Set(installsWith).size === installsWith.length && !installsWith.includes(moduleId))
    ? undefined
    : 'activation installsWith must name distinct modules other than the module itself';

export const OntosActionContractSchema = Schema.Struct({
  accessActor: Schema.optionalKey(AccessActorSchema),
  accessDeclaration: Schema.optionalKey(AccessDeclarationSchema),
  accessFieldGroups: AccessFieldGroupSchema.pipe(Schema.Array, Schema.optionalKey),
  accessWorkload: Schema.optionalKey(AccessWorkloadSchema),
  actionKey: OntosModuleIdSchema,
  auditProfile: Schema.Literals(['minimal', 'sensitive', 'standard']),
  entrypoint: ModuleEntrypointSchema,
  idempotency: Schema.Literals(['optional', 'required']),
  legalEntityScope: Schema.Literals(['forbidden', 'optional', 'required']),
  owningModuleId: OntosModuleIdSchema,
  schemaVersion: Schema.String.check(Schema.isPattern(schemaVersionPattern)),
}).check(Schema.makeFilter((descriptor) => accessCarrierIssue(descriptor)));

export const OntosApiContractSchema = Schema.Struct({
  key: OntosModuleIdSchema,
  operationKeys: Schema.Array(OntosOperationKeySchema),
});

export const OntosComponentContractSchema = Schema.Struct({
  expose: nonEmptyString,
  key: OntosModuleIdSchema,
  mfBoundaryId: OntosModuleFederationBoundaryIdSchema,
});

export const OntosResourceTypeSchema = Schema.Struct({
  capabilities: Schema.Struct({
    graphVisible: Schema.Boolean,
    linkable: Schema.Boolean,
    mediaAttachable: Schema.Boolean,
    searchable: Schema.Boolean,
    timelineVisible: Schema.Boolean,
  }),
  description: nonEmptyString,
  key: OntosModuleIdSchema,
  label: nonEmptyString,
  owningModuleId: OntosModuleIdSchema,
  /** Where one of its records opens; every type a staff search unit finds declares it. */
  recordPage: Schema.optionalKey(ShellRecordPageSchema),
});

export const OntosPublicEventContractSchema = Schema.Struct({
  key: OntosModuleIdSchema,
  owningModuleId: OntosModuleIdSchema,
  payloadContract: nonEmptyString,
  referencesResourceTypes: Schema.Array(OntosModuleIdSchema),
  tense: Schema.Literal('past'),
  visibility: Schema.Literal('public_module_event'),
});

export const OntosSearchDescriptorSchema = Schema.Struct({
  /**
   * The declaration key of the governed search read that backs this provider (CUTOVER-PLAN §3.2).
   * The Shell decides the provider with `decideMany` over these keys instead of a coarse filter.
   */
  accessFiltering: OntosAccessFilteringSchema,
  accessKey: Schema.optionalKey(AccessKeySyntaxSchema),
  key: OntosModuleIdSchema,
  /**
   * The scope this provider's decision runs in (O78): the same vocabulary as the provider read's own
   * `legalEntityScope`, which it must equal. A `tenant_scope` provider is `'optional'`, a
   * resource-permission provider is `'required'`. Transitional while `accessFiltering` still exists;
   * required once C03b removes it.
   */
  legalEntityScope: Schema.optionalKey(Schema.Literals(LEGAL_ENTITY_SCOPES)),
  owningModuleId: OntosModuleIdSchema,
  requestFilters: Schema.Literals(['includeArchived', 'role']).pipe(Schema.Array, Schema.optionalKey),
  resourceType: OntosModuleIdSchema,
  tenantPermission: Schema.optionalKey(Schema.Literals(TENANT_PERMISSION_KEYS)),
});

export const OntosReportDescriptorSchema = Schema.Struct({
  accessFiltering: OntosAccessFilteringSchema,
  dimensions: Schema.Array(nonEmptyString),
  key: OntosModuleIdSchema,
  label: nonEmptyString,
  /** The scope this report is decided in (O78); it must equal its report read's own scope. */
  legalEntityScope: Schema.optionalKey(Schema.Literals(LEGAL_ENTITY_SCOPES)),
  owningModuleId: OntosModuleIdSchema,
  resourceTypes: Schema.Array(OntosModuleIdSchema),
});

export const OntosOutboxSubscriptionContractSchema = Schema.Struct({
  consumerModuleKey: OntosModuleIdSchema,
  entrypoint: Schema.Struct({
    access: Schema.Literal('background'),
    authorization: Schema.Struct({
      kind: Schema.Literal('owner_local_background'),
    }),
    entrypointKey: OntosModuleIdSchema,
    moduleKey: OntosModuleIdSchema,
    role: Schema.Literal('worker'),
    scope: Schema.Literal('tenant'),
  }),
  producerModuleKey: OntosModuleIdSchema,
  topic: OntosModuleIdSchema,
  workerKey: OntosModuleIdSchema,
});

/**
 * The delivery contract of one Outbox worker key: the fingerprint of the payload schema its handler decodes with
 * (`outboxPayloadSchemaSha256`) and its attempt budget. Published with the subscriptions so that a retried delivery
 * crosses a release boundary only to a release that decodes and budgets it identically.
 */
export const OutboxDeliveryTermsSchema = Schema.Struct({
  maxAttempts: Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 1 })),
  payloadSchemaSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});
export type OutboxDeliveryTerms = typeof OutboxDeliveryTermsSchema.Type;
export const OutboxDeliveryContractSchema = Schema.Struct({
  ...OutboxDeliveryTermsSchema.fields,
  workerKey: OntosModuleIdSchema,
});
export type OutboxDeliveryContract = typeof OutboxDeliveryContractSchema.Type;

const CoreOutboxSubscriptionAuthoritySchema = Schema.Struct({
  consumerModuleKey: OntosModuleIdSchema.check(Schema.isPattern(/^core\./u)),
  entrypoint: Schema.Struct({
    access: Schema.Literal('background'),
    authorization: Schema.Struct({ kind: Schema.Literal('owner_local_background') }),
    entrypointKey: OntosModuleIdSchema,
    moduleKey: OntosModuleIdSchema.check(Schema.isPattern(/^core\./u)),
    role: Schema.Literal('worker'),
    scope: Schema.Literal('system'),
  }),
  producerModuleKey: OntosModuleIdSchema.check(Schema.isPattern(/^core\./u)),
  topic: OntosModuleIdSchema,
  workerKey: OntosModuleIdSchema,
});

/** Internal matching authority also carries Core-owned workers; public module contracts stay tenant-only. */
export const OutboxSubscriptionAuthoritySchema = Schema.Union([
  OntosOutboxSubscriptionContractSchema,
  CoreOutboxSubscriptionAuthoritySchema,
]);

/**
 * One entry of an authority's `subscriptions_json`: an approved subscription and, where the publishing release
 * declared them, its delivery terms. Authorities written before delivery terms existed carry none.
 */
export const StoredOutboxSubscriptionSchema = Schema.Union([
  Schema.Struct({
    ...OntosOutboxSubscriptionContractSchema.fields,
    delivery: Schema.optionalKey(OutboxDeliveryTermsSchema),
  }),
  Schema.Struct({
    ...CoreOutboxSubscriptionAuthoritySchema.fields,
    delivery: Schema.optionalKey(OutboxDeliveryTermsSchema),
  }),
]);

const reservedAuthenticationCookieRealms = new Set(['better-auth', 'shell', 'staff', 'ontos']);
const unprefixedCookieName = (name: string): string => name.replace(/^__(?:Secure|Host)-/u, '');

/** Reviewed credential transport, limited to exact cookie names and exact owner-relative API routes. */
export const OntosApiCookieTransportSchema = Schema.Struct({
  cookieNames: Schema.Array(
    Schema.String.check(Schema.isPattern(/^(?:__(?:Secure|Host)-)?[a-z][a-z0-9-]*\.[a-z][a-z0-9_.-]*$/u)),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  realmPrefix: Schema.String.check(
    Schema.isPattern(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u),
    Schema.makeFilter((value) =>
      reservedAuthenticationCookieRealms.has(value) ? 'Shell and staff cookie realms are reserved' : undefined,
    ),
  ),
  routes: Schema.Array(
    Schema.Struct({
      method: Schema.Literals(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
      path: Schema.String.check(Schema.isPattern(/^\/api\/[a-z0-9]+(?:[/-][a-z0-9]+)*$/u)),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
}).check(
  Schema.makeFilter(({ cookieNames, realmPrefix, routes }) => {
    if (cookieNames.some((name) => !unprefixedCookieName(name).startsWith(`${realmPrefix}.`))) {
      return 'Every declared cookie must belong to its isolated realm prefix';
    }
    if (new Set(cookieNames).size !== cookieNames.length) {
      return 'Cookie transport must not repeat cookie names';
    }
    return new Set(routes.map(({ method, path }) => `${method} ${path}`)).size === routes.length
      ? undefined
      : 'Cookie transport must not repeat routes';
  }),
);
/**
 * How the module takes part in OntOS staff search, one registration per unit: the unit (the module,
 * its resource type and its writer, both this module), what the owner declares about the unit's
 * visibility, and the fields that fill the title and the identifier, secondary and body roles.
 * `declaration.legalEntityScope` is the `legalEntityScope` of the owner's staff LIST read (F-8): the
 * company scope of the unit's entries, provisioned on the Core unit row when the module is
 * activated. A `forbidden` (tenant-scoped) unit's visibility never depends on the `legal-entity`
 * dimension; a `required` or `optional` unit's always does.
 *
 * `listRead` binds the governed staff LIST read the unit's records are listed under (decision 2): the
 * read key of the owner's own LIST-equivalent read, the access declaration and field read groups of
 * that read's registered descriptor, and for every mapped field the field read gates that govern it
 * (an empty list attests no additional gate). The owner names the read registration itself
 * (`OntosStaffSearchListReadInput`); `defineOntosModuleManifest` resolves it against its descriptor and
 * `projectOntosStaffSearchRegistrations` publishes this form, and decoding refuses an incoherent one.
 * Whether a unit is indexed is the one staff admission decision over this form
 * (`admitCoreSearchStaffRegistration`), shared by provisioning and Shell adoption.
 */
export const OntosStaffSearchRegistrationSchema = Schema.Struct({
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
  listRead: Schema.optionalKey(
    Schema.Struct({
      accessDeclaration: AccessDeclarationSchema,
      accessFieldGroups: Schema.Array(AccessFieldGroupSchema),
      fieldGates: Schema.Array(
        Schema.Struct({
          field: nonEmptyString,
          gates: Schema.Array(AccessKeySchema),
        }),
      ),
      /** Present only when the read is decided in another company context than the entries record. */
      legalEntityScope: Schema.optionalKey(Schema.Literals(LEGAL_ENTITY_SCOPES)),
      readKey: OntosReadKeySchema,
    }),
  ),
  /**
   * The owner's published staff visibility function of an owner-checked unit (`<schema>.<name>`, in the
   * module's own schema): Core's page statement admits an entry of the unit only when it names the record.
   */
  ownerVisibility: Schema.optionalKey(
    Schema.Struct({
      sqlFunction: Schema.String.check(Schema.isPattern(CORE_SEARCH_STAFF_OWNER_FUNCTION_PATTERN)),
    }),
  ),
  /**
   * The units of other owners whose entries this unit's entries may be related to: an entry also matches what an
   * admitted related entry matches, under that unit's own authorization and field grants.
   */
  relations: CoreSearchStaffUnitSchema.pipe(Schema.Array, Schema.optionalKey),
  unit: CoreSearchStaffUnitSchema,
});

/** Why the declared relations of a unit are invalid: each names another owner's unit, once. */
const staffSearchRelationsIssue = (
  relations: readonly (typeof CoreSearchStaffUnitSchema.Encoded)[],
  unit: typeof CoreSearchStaffUnitSchema.Encoded,
): string | undefined => {
  const keys = relations.map(
    ({ moduleId, resourceType, writerModuleKey }) => `${moduleId}/${resourceType}/${writerModuleKey}`,
  );
  if (new Set(keys).size !== keys.length) {
    return `staff search unit ${unit.resourceType} declares a relation twice`;
  }
  return relations.some(({ moduleId, writerModuleKey }) => moduleId === unit.moduleId || writerModuleKey !== moduleId)
    ? `staff search unit ${unit.resourceType} declares a relation to a unit of its own module or one its owner does not write`
    : undefined;
};

/**
 * The database schemas a module's own tables and functions may live in: its whole id with `.` and `-` as `_`
 * (`commerce_customer_context`), or its last segment alone (`assortment` of `commerce.assortment`).
 */
const moduleSchemasOf = (moduleId: string): readonly string[] => [
  moduleId.replaceAll(/[.-]/gu, '_'),
  (moduleId.split('.').at(-1) ?? moduleId).replaceAll('-', '_'),
];

/** The staff visibility dimension that names the company of an entry. */
const STAFF_LEGAL_ENTITY_DIMENSION = 'legal-entity';

/** The serialized binding of a unit to its governed staff LIST read. */
type StaffSearchListReadBinding = NonNullable<(typeof OntosStaffSearchRegistrationSchema.Type)['listRead']>;

/** The mapped fields of a unit, in role order: title, secondary, body, identifiers. */
const mappedStaffSearchFields = (fields: {
  readonly body: readonly string[];
  readonly identifiers: readonly string[];
  readonly secondary: readonly string[];
  readonly title: string;
}): readonly string[] => [fields.title, ...fields.secondary, ...fields.body, ...fields.identifiers];

/** The resource segment of the unit's resource type, as its owner's access keys name it (`<module>.<resource>.<verb>`). */
const staffSearchAccessResource = (resourceType: string): string => resourceType.split('.').at(-1) ?? resourceType;

/** The resource segment of a read declaration key of `moduleId` (`<module>.<resource>.<verb>`), when it is one. */
const staffSearchReadResources = (moduleId: string, key: string): readonly string[] =>
  key.startsWith(`${moduleId}.`)
    ? key
        .slice(moduleId.length + 1)
        .split('.')
        .slice(0, 1)
    : [];

/**
 * Whether a read declaration of resource `declared` decides the unit resource `resource`: the same resource, the
 * resource it qualifies (`inventory-source-conflict` is decided by the `source-conflict` read, `retail-customer-profile`
 * by the `customer-profile` read), or the resource's current state (`brand` is decided by the `brand-current` read).
 */
const governsStaffSearchResource = (declared: string, resource: string): boolean =>
  declared === resource || declared === `${resource}-current` || resource.endsWith(`-${declared}`);

/** Whether a field read group path governs a mapped field: the field itself, inside it, or one of its parents. */
const governsStaffSearchField = (path: string, field: string): boolean =>
  path === field || path.startsWith(`${field}.`) || field.startsWith(`${path}.`);

/**
 * The coherence of a unit's list read binding: the read and its declaration are the module's own
 * governed read of the unit's resource (its declaration key is `<module>.<resource>.<verb>` for the
 * unit's resource), its field read groups are distinct `field_read` declarations, every mapped field has
 * exactly one field gate entry and no other field has one, every named gate is a field read group of
 * that read, every gate's group names the field it gates among its paths (so the released catalog records
 * each alias), and every field read group that governs a mapped field is among that field's gates, so no
 * required gate can be left out. An incoherent binding is a contract error, never a weaker admission.
 */
const staffSearchListReadIssue = (
  listRead: Pick<StaffSearchListReadBinding, 'fieldGates' | 'readKey'> & {
    readonly accessDeclaration: Pick<AccessDeclaration, 'key' | 'kind'>;
    readonly accessFieldGroups: readonly Pick<AccessFieldGroup, 'fields' | 'key' | 'kind'>[];
  },
  fields: Parameters<typeof mappedStaffSearchFields>[0],
  moduleId: string,
  resourceType: string,
): string | undefined => {
  const label = `staff search unit ${resourceType}`;
  if (!listRead.readKey.startsWith(`${moduleId}.`)) {
    return `${label} binds list read ${listRead.readKey}, which is not a read of module ${moduleId}`;
  }
  if (
    listRead.accessDeclaration.kind !== 'read' ||
    !staffSearchReadResources(moduleId, listRead.accessDeclaration.key).some((resource) =>
      governsStaffSearchResource(resource, staffSearchAccessResource(resourceType)),
    )
  ) {
    return `${label} binds a list read whose declaration is not a read declaration of module ${moduleId} for its resource`;
  }
  const groups = new Set(listRead.accessFieldGroups.map(({ key }) => key));
  if (
    groups.size !== listRead.accessFieldGroups.length ||
    listRead.accessFieldGroups.some(({ kind }) => kind !== 'field_read')
  ) {
    return `${label} binds field read groups that are not distinct field read declarations`;
  }
  const mapped = mappedStaffSearchFields(fields);
  const gated = new Set(listRead.fieldGates.map(({ field }) => field));
  if (
    new Set(mapped).size !== mapped.length ||
    gated.size !== listRead.fieldGates.length ||
    gated.size !== mapped.length ||
    mapped.some((field) => !gated.has(field))
  ) {
    return `${label} field gates do not cover exactly its mapped fields, each once`;
  }
  if (
    listRead.fieldGates.some(
      ({ gates }) => new Set(gates).size !== gates.length || gates.some((key) => !groups.has(key)),
    )
  ) {
    return `${label} names a field gate that is not a field read group of its list read`;
  }
  // A gate over a field the group does not name would exist only in this registration: the release
  // could not tell that it was removed. The group therefore names every alias among its own paths.
  const unrecorded = listRead.fieldGates.find(({ field, gates }) =>
    listRead.accessFieldGroups.some(
      (group) => gates.includes(group.key) && !group.fields.some((path) => governsStaffSearchField(path, field)),
    ),
  );
  if (unrecorded !== undefined) {
    return `${label} gates its mapped field ${unrecorded.field} by a field read group that does not name it: add the field to the group's fields, so the release records the alias`;
  }
  const ungated = listRead.fieldGates.find(({ field, gates }) =>
    listRead.accessFieldGroups.some(
      (group) => group.fields.some((path) => governsStaffSearchField(path, field)) && !gates.includes(group.key),
    ),
  );
  if (ungated !== undefined) {
    return `${label} omits a field read group that governs its mapped field ${ungated.field}`;
  }
  return undefined;
};

/** The dimension of a unit whose read is decided in a company while its records record none. */
const STAFF_UNRECORDED_LEGAL_ENTITY_DIMENSION = 'unrecorded-legal-entity';

/**
 * A read decided in another company context than the unit's entries record is coherent only as an
 * `unrecorded-legal-entity` unit: a `required` read whose records name no company, so the unit is
 * `forbidden` and the read's company question admits its entries.
 */
const staffSearchReadScopeIssue = (
  declaration: {
    readonly dimensions: readonly string[];
    readonly legalEntityScope: (typeof LEGAL_ENTITY_SCOPES)[number];
  },
  readScope: (typeof LEGAL_ENTITY_SCOPES)[number] | undefined,
  resourceType: string,
): string | undefined => {
  const unrecorded = declaration.dimensions.includes(STAFF_UNRECORDED_LEGAL_ENTITY_DIMENSION);
  const coherent =
    readScope === undefined
      ? !unrecorded
      : unrecorded && readScope === 'required' && declaration.legalEntityScope === 'forbidden';
  return coherent
    ? undefined
    : `staff search unit ${resourceType} declares the ${STAFF_UNRECORDED_LEGAL_ENTITY_DIMENSION} dimension only with a required read over forbidden entries`;
};

/**
 * Each unit is this module's own, written by it, of a declared resource type, registered once, and
 * its declared dimensions agree with its company scope; a bound list read is coherent.
 */
const staffSearchRegistrationsIssue = (
  registrations: readonly {
    readonly declaration: {
      readonly dimensions: readonly string[];
      readonly legalEntityScope: (typeof LEGAL_ENTITY_SCOPES)[number];
    };
    readonly fields: Parameters<typeof mappedStaffSearchFields>[0];
    readonly listRead?: Parameters<typeof staffSearchListReadIssue>[0] & {
      readonly legalEntityScope?: (typeof LEGAL_ENTITY_SCOPES)[number];
    };
    readonly ownerVisibility?: { readonly sqlFunction: string };
    readonly relations?: readonly (typeof CoreSearchStaffUnitSchema.Encoded)[];
    readonly unit: typeof CoreSearchStaffUnitSchema.Encoded;
  }[],
  moduleId: string,
  resourceTypes: ReadonlySet<string>,
): string | undefined => {
  const registered = new Set<string>();
  for (const { declaration, fields, listRead, ownerVisibility, relations, unit } of registrations) {
    if (unit.moduleId !== moduleId || unit.writerModuleKey !== moduleId) {
      return `staff search unit ${unit.resourceType} must be owned and written by manifest module ${moduleId}`;
    }
    if (
      declaration.dimensions.includes(STAFF_LEGAL_ENTITY_DIMENSION) !==
      (declaration.legalEntityScope !== 'forbidden')
    ) {
      return `staff search unit ${unit.resourceType} declares the ${STAFF_LEGAL_ENTITY_DIMENSION} dimension against its ${declaration.legalEntityScope} company scope`;
    }
    if (!resourceTypes.has(unit.resourceType)) {
      return `staff search unit references undeclared resource type ${unit.resourceType}`;
    }
    if (registered.has(unit.resourceType)) {
      return `duplicate staff search unit ${unit.resourceType}`;
    }
    registered.add(unit.resourceType);
    const listReadIssue =
      listRead === undefined ? undefined : staffSearchListReadIssue(listRead, fields, moduleId, unit.resourceType);
    if (listReadIssue !== undefined) {
      return listReadIssue;
    }
    const readScopeIssue =
      listRead === undefined
        ? undefined
        : staffSearchReadScopeIssue(declaration, listRead.legalEntityScope, unit.resourceType);
    if (readScopeIssue !== undefined) {
      return readScopeIssue;
    }
    if (
      ownerVisibility !== undefined &&
      !moduleSchemasOf(moduleId).some((schema) => ownerVisibility.sqlFunction.startsWith(`${schema}.`))
    ) {
      return `staff search unit ${unit.resourceType} binds visibility function ${ownerVisibility.sqlFunction}, which is not a function of module ${moduleId}`;
    }
    const relationIssue = relations === undefined ? undefined : staffSearchRelationsIssue(relations, unit);
    if (relationIssue !== undefined) {
      return relationIssue;
    }
  }
  return undefined;
};

export const OntosSerializedPublicSurfaceSchema = Schema.Struct({
  actions: Schema.Array(OntosActionContractSchema),
  api: Schema.Array(OntosApiContractSchema),
  apiCookieTransport: OntosApiCookieTransportSchema.pipe(Schema.Array, Schema.optionalKey),
  businessPermissions: BusinessPermissionDescriptorSchema.pipe(Schema.Array, Schema.optionalKey),
  components: Schema.Array(OntosComponentContractSchema),
  events: Schema.Array(OntosPublicEventContractSchema),
  /** External identity providers the module's own sign-in offers (absent: none). */
  externalIdentityProviders: OntosExternalIdentityProviderSchema.pipe(Schema.Array, Schema.optionalKey),
  /** MCP tools the module offers to agents (absent: none). */
  mcp: Schema.optionalKey(OntosMcpContributionSchema),
  operationContracts: Schema.optionalKey(Schema.Array(OntosOperationContractSchema).check(Schema.isMaxLength(4096))),
  reports: Schema.Array(OntosReportDescriptorSchema),
  resourceTypes: Schema.Array(OntosResourceTypeSchema),
  search: Schema.Array(OntosSearchDescriptorSchema),
  shellContributions: OntosShellContributionsSchema,
  /** Staff search registrations (absent: the module declares no staff search participation). */
  staffSearch: OntosStaffSearchRegistrationSchema.pipe(Schema.Array, Schema.optionalKey),
});

const integrationWorkloadIssue = (
  owner: string,
  operations: readonly OntosOperationContract[],
  reserved: ReadonlySet<string>,
): string | undefined => {
  for (const operation of operations) {
    for (const key of operation.integrationWorkloads ?? []) {
      if (!workloadKeyBelongsToModule(key, owner) || reserved.has(key)) {
        return `Integration enrollment cannot publish a foreign, internal or system workload: ${key}`;
      }
    }
  }
  return undefined;
};

export const OntosSerializedModuleManifestSchema = Schema.Struct({
  activation: OntosModuleActivationSchema,
  /** Receiver-owned executor selection policy. An absent workload/use remains SYSTEM-only. */
  executorEnrollments: Schema.optionalKey(OntosExecutorEnrollmentsSchema),
  /**
   * The internal workloads (O73) this module's own server runs as (absent: none): keys its own Actions declare, held by
   * the platform's principal and handed to the module with its key. No integration is ever bound to one
   * (`core.identity.register-integration-workloads`), whether or not a Tenant holds it.
   */
  internalWorkloads: Schema.optionalKey(Schema.Array(WorkloadKeySchema).check(Schema.isUnique())),
  module: OntosModuleIdentitySchema,
  /**
   * The Action keys whose recorded invocations this module may act for when it delegates an Originator
   * subject. Absent means none: the Shell refuses every Originator delegation this module makes.
   */
  originatorActions: OntosModuleIdSchema.pipe(Schema.Array, Schema.optionalKey),
  publicSurface: OntosSerializedPublicSurfaceSchema,
  /**
   * The registered-workload calls this module's credential makes (absent: none, so the Shell refuses every one with
   * `registered_workload_unmatched`). The calling module's reviewed manifest is the only source of these rules; the
   * Shell keeps a call only while the installed receiver declares it.
   */
  registeredWorkloadCalls: Schema.optionalKey(OntosRegisteredWorkloadCallsSchema),
  requirements: Schema.optionalKey(OntosModuleRequirementsSchema),
  /**
   * The system workloads this module's own code runs as (absent: none), each the key under which Core resolves the
   * Tenant's one enrolled system Principal for that work, and each starting with this module's own id and a dot.
   * `core.identity.change-system-workload-enrollment` enrolls a Tenant's system Principal only for a key the active
   * module declares here (a core system module declares its keys in `core-system-workloads.ts`); an installed catalog refuses
   * two modules declaring one key.
   */
  systemWorkloads: Schema.optionalKey(Schema.Array(WorkloadKeySchema).check(Schema.isUnique())),
}).check(
  Schema.makeFilter((manifest) => {
    const pageIssue = shellSearchPresentationPageIssue(manifest.publicSurface.shellContributions);
    return (
      pageIssue ??
      integrationWorkloadIssue(
        manifest.module.id,
        manifest.publicSurface.operationContracts ?? [],
        new Set([...(manifest.systemWorkloads ?? []), ...(manifest.internalWorkloads ?? [])]),
      ) ??
      executorEnrollmentsIssue(manifest) ??
      installsWithIssue(manifest.module.id, manifest.activation.installsWith) ??
      shellSearchPresentationBindingIssue(manifest.publicSurface.shellContributions, {
        moduleId: manifest.module.id,
        resourceTypeKeys: new Set(manifest.publicSurface.resourceTypes.map(({ key }) => key)),
        search: manifest.publicSurface.search,
      }) ??
      moduleDependencyDeclarationsIssue({
        api: manifest.publicSurface.api,
        moduleId: manifest.module.id,
        operationContracts: manifest.publicSurface.operationContracts,
        requirements: manifest.requirements,
      })
    );
  }),
  Schema.makeFilter((manifest) =>
    (manifest.systemWorkloads ?? [])
      .map((workloadKey) => systemWorkloadKeyIssue(workloadKey, manifest.module.id))
      .find((issue) => issue !== undefined),
  ),
  Schema.makeFilter((manifest) =>
    staffSearchRegistrationsIssue(
      manifest.publicSurface.staffSearch ?? [],
      manifest.module.id,
      new Set(manifest.publicSurface.resourceTypes.map(({ key }) => key)),
    ),
  ),
);

export const OntosDeploymentIdentitySchema = Schema.Struct({
  appId: OntosDeploymentAppIdSchema,
  buildMarker: nonEmptyString.check(
    Schema.isMaxLength(200),
    Schema.isTrimmed(),
    Schema.makeFilter((value) =>
      value.isWellFormed() && value !== '.' && value !== '..'
        ? undefined
        : 'build marker must be well-formed text and must not be a URL dot segment',
    ),
  ),
});

export const OntosModuleDeploymentContractSchema = Schema.Struct({
  accessCatalogSha256: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))),
  deployment: OntosDeploymentIdentitySchema,
  manifest: OntosSerializedModuleManifestSchema,
  runtime: Schema.Struct({
    /** Absent in contracts built before delivery contracts existed; such a module's work never carries over. */
    outboxDeliveryContracts: OutboxDeliveryContractSchema.pipe(Schema.Array, Schema.optionalKey),
    outboxSubscriptions: Schema.Array(OntosOutboxSubscriptionContractSchema),
  }),
  schemaVersion: Schema.Literal(ONTOS_MODULE_CONTRACT_SCHEMA_VERSION),
});

export type OntosModuleIdentity = typeof OntosModuleIdentitySchema.Type;
export type OntosModuleActivation = typeof OntosModuleActivationSchema.Type;
export type OntosActionContract = typeof OntosActionContractSchema.Type;
export type OntosApiContract = typeof OntosApiContractSchema.Type;
export type OntosComponentContract = typeof OntosComponentContractSchema.Type;
export type OntosResourceType = typeof OntosResourceTypeSchema.Type;
export type OntosPublicEventContract = typeof OntosPublicEventContractSchema.Type;
export type OntosSearchDescriptor = typeof OntosSearchDescriptorSchema.Type;
export type OntosReportDescriptor = typeof OntosReportDescriptorSchema.Type;
export type OntosStaffSearchRegistration = typeof OntosStaffSearchRegistrationSchema.Type;

/**
 * The governed staff LIST read an owner binds a unit to, as the owner writes it: the read registration
 * itself (never a copied declaration), and the field read gates of every mapped field.
 */
export interface OntosStaffSearchListReadInput {
  readonly fieldGates: readonly { readonly field: string; readonly gates: readonly string[] }[];
  readonly read: AnyReadRegistration;
}

/** The owner's published staff visibility function of an owner-checked unit, as the owner writes it. */
export interface OntosStaffSearchOwnerVisibilityInput {
  /** `<module schema>.<function>` (`CoreSearchStaffOwnerVisibility`). */
  readonly sqlFunction: string;
}

/** A staff search registration as the owner writes it. */
export type OntosStaffSearchRegistrationInput = Omit<
  typeof OntosStaffSearchRegistrationSchema.Encoded,
  'listRead' | 'ownerVisibility'
> & {
  readonly listRead?: OntosStaffSearchListReadInput;
  readonly ownerVisibility?: OntosStaffSearchOwnerVisibilityInput;
};
export type OntosOutboxSubscriptionContract = typeof OntosOutboxSubscriptionContractSchema.Type;
export type OntosSerializedModuleManifest = typeof OntosSerializedModuleManifestSchema.Type;
export type OntosModuleDeploymentContract = typeof OntosModuleDeploymentContractSchema.Type;

export type OntosManifestActionValue = AnyActionRegistration;

export interface OntosAuthoredOperationContract {
  /** Local key in the owner's publicSurface.api record, normalized only by the public projection. */
  readonly apiKey: string;
  /** A workload-only Read may offer a subset of its receiver keys for integration registration. */
  readonly integrationWorkloads?: readonly string[];
  readonly operationKey: string;
  readonly registration: AnyActionRegistration | AnyReadRegistration;
}

/** V0 accepts directly callable React-style component values. */
export type OntosManifestComponentValue = (...arguments_: never[]) => void;

export interface OntosAuthoredPublicEvent<
  PayloadSchema extends Schema.ConstraintDecoder<unknown> = Schema.ConstraintDecoder<unknown>,
> extends Omit<OntosPublicEventContract, 'payloadContract'> {
  readonly payloadSchema: PayloadSchema;
}

export interface OntosAuthoredPublicSurface {
  readonly actions: readonly OntosManifestActionValue[];
  readonly api: Readonly<Record<string, HttpApi.Constraint>>;
  readonly apiCookieTransport?: readonly (typeof OntosApiCookieTransportSchema.Type)[];
  readonly businessPermissions?: readonly BusinessPermissionDescriptor[];
  readonly components: Readonly<Record<string, OntosManifestComponentValue>>;
  readonly events: readonly OntosAuthoredPublicEvent[];
  /** External identity providers the module's own sign-in offers. */
  readonly externalIdentityProviders?: readonly OntosExternalIdentityProviderInput[];
  /** MCP tool contribution; the contract generator derives schemas and handler paths from the module's own values. */
  readonly mcp?: OntosMcpContributionInput;
  readonly operationContracts?: readonly OntosAuthoredOperationContract[];
  readonly reports: readonly OntosReportDescriptor[];
  readonly resourceTypes: readonly OntosResourceType[];
  readonly search: readonly OntosSearchDescriptor[];
  readonly shellContributions: OntosShellContributions;
  readonly staffSearch?: readonly OntosStaffSearchRegistrationInput[];
}

export interface OntosModuleManifestInput {
  readonly activation: OntosModuleActivation;
  readonly executorEnrollments?: readonly OntosExecutorEnrollmentInput[];
  /** See `OntosSerializedModuleManifestSchema.internalWorkloads`. */
  readonly internalWorkloads?: readonly string[];
  readonly module: OntosModuleIdentity;
  /** See `OntosSerializedModuleManifestSchema.originatorActions`. */
  readonly originatorActions?: readonly string[];
  readonly publicSurface: OntosAuthoredPublicSurface;
  /** See `OntosSerializedModuleManifestSchema.registeredWorkloadCalls`. */
  readonly registeredWorkloadCalls?: readonly OntosRegisteredWorkloadCallInput[];
  readonly requirements?: OntosModuleRequirements;
  /**
   * The module's own `registerSystemWorkload` values, never a look-alike; the contract publishes their keys as
   * `OntosSerializedModuleManifestSchema.systemWorkloads`.
   */
  readonly systemWorkloads?: readonly SystemWorkloadRegistration[];
}

/** Owner-authored backend declaration consumed by the existing runtime registration, without UI values. */
export type OntosRuntimeManifestInput = Pick<
  OntosModuleManifestInput,
  | 'executorEnrollments'
  | 'internalWorkloads'
  | 'module'
  | 'registeredWorkloadCalls'
  | 'requirements'
  | 'systemWorkloads'
> & {
  readonly publicSurface: Pick<
    OntosAuthoredPublicSurface,
    'actions' | 'api' | 'operationContracts' | 'shellContributions'
  >;
};

export type OntosModuleManifest<Input extends OntosModuleManifestInput = OntosModuleManifestInput> = Readonly<Input>;

class OntosModuleManifestValidationError extends Schema.TaggedError<OntosModuleManifestValidationError>()(
  'OntosModuleManifestValidationError',
  { message: Schema.String },
) {}

const invalidManifest = (message: string): OntosModuleManifestValidationError =>
  new OntosModuleManifestValidationError({ message });

const exactDecode = <S extends Schema.ConstraintDecoder<unknown>, Value>(schema: S, value: Value): S['Type'] =>
  Result.getOrThrow(Schema.decodeUnknownResult(schema, { onExcessProperty: 'error' })(value));

const assertExactKeys = <Value extends object>(value: Value, keys: readonly string[], label: string): void => {
  const allowed = new Set(keys);
  for (const key of Reflect.ownKeys(value)) {
    if (!Predicate.isString(key) || !allowed.has(key)) {
      throw invalidManifest(`${label} contains unsupported private field ${String(key)}`);
    }
  }
};

const freezePlain = <Value extends object>(value: Value): Readonly<Value> => {
  for (const nested of Object.values(value)) {
    if (Array.isArray(nested)) {
      for (const item of nested) {
        if (Predicate.isObjectKeyword(item) && item !== null) {
          freezePlain(item);
        }
      }
      Object.freeze(nested);
    } else if (Predicate.isObjectKeyword(nested) && nested !== null) {
      freezePlain(nested);
    }
  }
  return Object.freeze(value);
};

const assertUnique = (values: readonly string[], label: string): void => {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      throw invalidManifest(`duplicate ${label} ${value}`);
    }
    seen.add(value);
  }
};

const assertOwner = (owner: string, expected: string, label: string): void => {
  if (owner !== expected) {
    throw invalidManifest(`${label} must be owned by manifest module ${expected}`);
  }
};

/** Canonical identity shared by authored operation bindings and the deployment API projection. */
export const canonicalOntosPublicApiKey = (moduleId: string, localKey: string): string =>
  `${moduleId}.${localKey
    .replaceAll(/(?<lower>[a-z0-9])(?<upper>[A-Z])/gu, '$<lower>-$<upper>')
    .replaceAll('_', '-')
    .toLowerCase()}`;

const apiOperationKeys = (api: HttpApi.Constraint): readonly string[] => {
  if (!HttpApi.isHttpApi(api)) {
    throw invalidManifest('public operation contracts require a real Effect HttpApi');
  }
  return Object.values(api.groups).flatMap((group) =>
    Object.values(group.endpoints).map((endpoint) =>
      group.topLevel ? endpoint.identifier : `${group.identifier}.${endpoint.identifier}`,
    ),
  );
};

/** Owner-authored safe claim only; actual handler/default-factory dispatch is independently verified. */
export const projectOntosModuleOperationContracts = (
  manifest: OntosRuntimeManifestInput,
): readonly OntosOperationContract[] => {
  const actions = new Set(manifest.publicSurface.actions);
  const contracts = (manifest.publicSurface.operationContracts ?? []).map((binding) => {
    assertExactKeys(
      binding,
      ['apiKey', 'integrationWorkloads', 'operationKey', 'registration'],
      'public operation binding',
    );
    const { registration } = binding;
    if (!isActionRegistration(registration) && !isReadRegistration(registration)) {
      throw invalidManifest('public operation contracts must reference genuine Action or Read registrations');
    }
    assertOwner(registration.descriptor.owningModuleKey, manifest.module.id, 'public operation');
    if (isActionRegistration(registration) && !actions.has(registration)) {
      throw invalidManifest('public Action contract must reference the same registered manifest Action');
    }
    if (!Object.hasOwn(manifest.publicSurface.api, binding.apiKey)) {
      throw invalidManifest('public operation contract references an undeclared local API key');
    }
    const contract = {
      apiKey: canonicalOntosPublicApiKey(manifest.module.id, binding.apiKey),
      entrypoint: registration.descriptor.entrypoint,
      operationKey: binding.operationKey,
      schemaVersion: registration.descriptor.schemaVersion,
    };
    // Publish the workloads the operation admits, so the Shell can check a caller's declared registered-workload
    // call against the installed receiver.
    const carriers: {
      readonly accessActor?: { readonly subjectWorkloads?: readonly string[] | undefined } | undefined;
      readonly accessDeclaration?: { readonly key: string } | undefined;
      readonly accessWorkload?: { readonly workloads: readonly string[] } | undefined;
      readonly schemaVersion: string;
    } = registration.descriptor;
    const { accessActor, accessDeclaration, accessWorkload } = carriers;
    if (binding.integrationWorkloads !== undefined) {
      if (!isReadRegistration(registration) || accessDeclaration !== undefined || accessActor !== undefined) {
        throw invalidManifest('Separate integration enrollment is only for a workload-only Read');
      }
      if (binding.integrationWorkloads.some((key) => accessWorkload?.workloads.includes(key) !== true)) {
        throw invalidManifest('Integration enrollment must name a workload the bound operation itself receives');
      }
      Object.assign(contract, { integrationWorkloads: [...binding.integrationWorkloads] });
    }
    const workloads = [...(accessWorkload?.workloads ?? []), ...(accessActor?.subjectWorkloads ?? [])];
    if (accessDeclaration !== undefined && workloads.length > 0) {
      Object.assign(contract, {
        workloadCarrier: { declarationKey: accessDeclaration.key, workloads: [...new Set(workloads)] },
      });
    }
    return exactDecode(OntosOperationContractSchema, contract);
  });
  const declarations = {
    api: Object.entries(manifest.publicSurface.api).map(([key, api]) => ({
      key: canonicalOntosPublicApiKey(manifest.module.id, key),
      operationKeys: apiOperationKeys(api),
    })),
    moduleId: manifest.module.id,
    operationContracts: contracts,
    requirements: manifest.requirements,
  };
  if (manifest.requirements !== undefined) {
    Object.assign(declarations, { requirements: exactDecode(OntosModuleRequirementsSchema, manifest.requirements) });
  }
  const issue =
    integrationWorkloadIssue(
      manifest.module.id,
      contracts,
      new Set([...(manifest.systemWorkloads ?? []).map(({ jobKey }) => jobKey), ...(manifest.internalWorkloads ?? [])]),
    ) ?? moduleDependencyDeclarationsIssue(declarations);
  if (issue !== undefined) {
    throw invalidManifest(issue);
  }
  if (manifest.executorEnrollments !== undefined) {
    const enrollmentIssue = executorEnrollmentsIssue({
      executorEnrollments: exactDecode(OntosExecutorEnrollmentsSchema, manifest.executorEnrollments),
      module: manifest.module,
      publicSurface: {
        actions: manifest.publicSurface.actions.map(({ descriptor }) => descriptor),
        operationContracts: contracts,
      },
    });
    if (enrollmentIssue !== undefined) {
      throw invalidManifest(enrollmentIssue);
    }
  }
  return Object.freeze(
    contracts
      .map((contract) => freezePlain({ ...contract, entrypoint: { ...contract.entrypoint } }))
      .toSorted((left, right) => left.entrypoint.entrypointKey.localeCompare(right.entrypoint.entrypointKey)),
  );
};

/** Private registration keeps an independent immutable metadata snapshot, including structural inputs. */
export const copyOntosModuleRequirements = (input: OntosModuleRequirements): OntosModuleRequirements => {
  const requirements = exactDecode(OntosModuleRequirementsSchema, input);
  return freezePlain({
    ...requirements,
    coreCapabilities: requirements.coreCapabilities.map((value) => ({ ...value })),
    intrinsic: requirements.intrinsic.map((value) => ({
      ...value,
      requiredOperations: value.requiredOperations.map((operation) => ({ ...operation })),
    })),
    operations: requirements.operations.map((value) => ({
      ...value,
      evidence: [...value.evidence],
      provider: { ...value.provider },
    })),
  });
};

export const validateOntosModuleManifestFields = <Input extends object, PublicSurface extends object>(
  input: Input,
  publicSurface: PublicSurface,
): void => {
  assertExactKeys(
    input,
    [
      'activation',
      'executorEnrollments',
      'internalWorkloads',
      'module',
      'originatorActions',
      'publicSurface',
      'registeredWorkloadCalls',
      'requirements',
      'systemWorkloads',
    ],
    'manifest',
  );
  assertExactKeys(
    publicSurface,
    [
      'actions',
      'api',
      'apiCookieTransport',
      'businessPermissions',
      'components',
      'events',
      'externalIdentityProviders',
      'mcp',
      'operationContracts',
      'reports',
      'resourceTypes',
      'search',
      'shellContributions',
      'staffSearch',
    ],
    'manifest public surface',
  );
};

export const validateOntosModuleExecutableReferences = <ActionValue, ApiValue, ComponentValue, EventPayloadSchema>(
  actions: readonly ActionValue[],
  apiValues: readonly ApiValue[],
  componentValues: readonly ComponentValue[],
  eventPayloadSchemas: readonly EventPayloadSchema[],
  moduleId: string,
): void => {
  for (const action of actions) {
    if (!isActionRegistration(action)) {
      throw invalidManifest('manifest Actions must be real values created by defineAction');
    }
    assertOwner(action.descriptor.owningModuleKey, moduleId, 'Action');
    if (!action.descriptor.actionKey.startsWith(`${moduleId}.`)) {
      throw invalidManifest('Action key must be prefixed by its owning module ID');
    }
  }
  if (apiValues.some((value) => !HttpApi.isHttpApi(value))) {
    throw invalidManifest('public API entries must reference real Effect HttpApi values');
  }
  if (componentValues.some((value) => !Predicate.isFunction(value))) {
    throw invalidManifest('public component entries must reference callable component values');
  }
  if (eventPayloadSchemas.some((value) => !Schema.isSchema(value))) {
    throw invalidManifest('public event payloadSchema must be an Effect Schema value');
  }
};

const validateSearchDescriptorReferences = (
  descriptor: typeof OntosSearchDescriptorSchema.Type,
  moduleId: string,
  resourceSet: ReadonlySet<string>,
): void => {
  assertOwner(descriptor.owningModuleId, moduleId, 'search descriptor');
  if (!resourceSet.has(descriptor.resourceType)) {
    throw invalidManifest(`search descriptor references undeclared resource type ${descriptor.resourceType}`);
  }
  if ((descriptor.accessFiltering === 'tenant_scope') !== (descriptor.tenantPermission !== undefined)) {
    throw invalidManifest('tenant-scoped search requires exactly one explicit Tenant permission declaration');
  }
  // O27: a search provider is decided by the declaration of a read in the same module.
  if (descriptor.accessKey !== undefined && !descriptor.accessKey.startsWith(`${moduleId}.`)) {
    throw invalidManifest(`search descriptor access key ${descriptor.accessKey} must belong to module ${moduleId}`);
  }
  if (
    descriptor.requestFilters !== undefined &&
    new Set(descriptor.requestFilters).size !== descriptor.requestFilters.length
  ) {
    throw invalidManifest('search request filter declarations must be unique');
  }
};

/** The default state is a supported one, supported states are distinct, and `installsWith` names other modules once. */
const validateActivationDeclaration = (moduleId: string, activation: OntosModuleActivation): void => {
  if (!activation.supportedStates.includes(activation.defaultState)) {
    throw invalidManifest('activation defaultState must be included in supportedStates');
  }
  assertUnique(activation.supportedStates, 'activation state');
  const installsWithProblem = installsWithIssue(moduleId, activation.installsWith);
  if (installsWithProblem !== undefined) {
    throw invalidManifest(installsWithProblem);
  }
};

/** The module's own system workload registrations, each once, in its own namespace and admitting only a system Principal. */
const declaredSystemWorkloads = (
  registrations: readonly SystemWorkloadRegistration[] | undefined,
  moduleId: string,
): readonly SystemWorkloadRegistration[] => {
  const declared = (registrations ?? []).map((registration) => {
    if (!isRegisteredSystemWorkload(registration)) {
      throw invalidManifest('manifest systemWorkloads must be real values created by registerSystemWorkload');
    }
    // Core enrolls a Principal of kind `system` only, so a declared workload never also admits a service Principal.
    if (registration.allowServicePrincipal) {
      throw invalidManifest(`system workload ${registration.jobKey} must admit only a system Principal`);
    }
    const issue = systemWorkloadKeyIssue(exactDecode(WorkloadKeySchema, registration.jobKey), moduleId);
    if (issue !== undefined) {
      throw invalidManifest(issue);
    }
    return registration;
  });
  assertUnique(
    declared.map(({ jobKey }) => jobKey),
    'system workload key',
  );
  return declared;
};

/**
 * The serialized `internalWorkloads` of the module's own internal workload keys, each once, in its own namespace and
 * never one of its system workloads.
 */
const serializedInternalWorkloads = (
  keys: readonly string[] | undefined,
  moduleId: string,
  systemWorkloads: readonly SystemWorkloadRegistration[],
): { readonly internalWorkloads: readonly string[] } | undefined => {
  if (keys === undefined) {
    return undefined;
  }
  const declared = keys.map((candidate) => {
    const key = exactDecode(WorkloadKeySchema, candidate);
    if (!workloadKeyBelongsToModule(key, moduleId)) {
      throw invalidManifest(`internal workload ${key} must belong to module ${moduleId}`);
    }
    if (systemWorkloads.some(({ jobKey }) => jobKey === key)) {
      throw invalidManifest(`internal workload ${key} must not also be a system workload`);
    }
    return key;
  });
  assertUnique(declared, 'internal workload key');
  return { internalWorkloads: Object.freeze(declared) };
};

const serializedExecutorEnrollments = (declarations: readonly OntosExecutorEnrollmentInput[] | undefined) =>
  declarations === undefined
    ? undefined
    : {
        executorEnrollments: freezePlain(exactDecode(OntosExecutorEnrollmentsSchema, declarations)),
      };

const snapshotOperationBinding = (binding: OntosAuthoredOperationContract): OntosAuthoredOperationContract => {
  const snapshot = { ...binding };
  if (binding.integrationWorkloads !== undefined) {
    snapshot.integrationWorkloads = Object.freeze([...binding.integrationWorkloads]);
  }
  return Object.freeze(snapshot);
};
const withOptionalListRead = <Base extends object, ListRead>(base: Base, listRead: ListRead | undefined) =>
  listRead === undefined ? base : { ...base, listRead };

const withOptionalOwnerVisibility = <Base extends object, OwnerVisibility>(
  base: Base,
  ownerVisibility: OwnerVisibility | undefined,
) => (ownerVisibility === undefined ? base : { ...base, ownerVisibility });

const withOptionalRelations = <Base extends object, Relations>(base: Base, relations: Relations | undefined) =>
  relations === undefined ? base : { ...base, relations };

const withOptionalReadScope = <Base extends object>(
  base: Base,
  legalEntityScope: (typeof LEGAL_ENTITY_SCOPES)[number] | undefined,
) => (legalEntityScope === undefined ? base : { ...base, legalEntityScope });

/**
 * The governed read kinds a unit's staff visibility may be decided under: a read that lists its
 * records or, for a unit its owner lists nowhere, the detail read that opens one record. An export or
 * report read never decides it.
 */
const STAFF_LIST_READ_KINDS: ReadonlySet<string> = new Set(['detail', 'list', 'search']);

/**
 * The first mapped field that names no property of the read's result, when the read declares field read
 * groups: such a field's governing groups cannot be proved from the result its groups govern, so it is
 * refused rather than trusted with whatever gates the author named. A read without field read groups
 * hides no field and needs no proof.
 */
const unresolvedStaffSearchFields = (
  groups: readonly AccessFieldGroup[],
  resultSchema: { readonly ast: SchemaAST.AST },
  fields: Parameters<typeof mappedStaffSearchFields>[0],
): readonly string[] => {
  const [group] = groups;
  return group === undefined
    ? []
    : mappedStaffSearchFields(fields).filter(
        // The path check alone: whether the result names the field at all, required or optional.
        (field) => fieldWriteGroupSchemaIssue([{ ...group, fields: [field] }], resultSchema) !== undefined,
      );
};

/**
 * Resolves an owner's list read binding against the read's registered descriptor (decision 2): a
 * genuine read registration of this module, a LIST-equivalent read, governed by its own `read`
 * declaration, with the company scope of the unit, whose result names every mapped field when it
 * declares field read groups. The access declaration and field read groups are the descriptor's own,
 * never copied by the author.
 */
const resolveStaffSearchListRead = (
  listRead: OntosStaffSearchListReadInput,
  registration: Pick<OntosStaffSearchRegistrationInput, 'declaration' | 'fields' | 'unit'>,
  moduleId: string,
): NonNullable<(typeof OntosStaffSearchRegistrationSchema.Encoded)['listRead']> => {
  const { legalEntityScope } = registration.declaration;
  const { resourceType } = registration.unit;
  assertExactKeys(listRead, ['fieldGates', 'read'], 'staff search list read');
  const { read } = listRead;
  const label = `staff search unit ${resourceType}`;
  if (!isReadRegistration(read)) {
    throw invalidManifest(`${label} must bind a real Read registration created by defineRead`);
  }
  const descriptor: {
    readonly accessDeclaration?: AccessDeclaration | undefined;
    readonly accessFieldGroups?: readonly AccessFieldGroup[] | undefined;
    readonly accessKind?: string | undefined;
    readonly legalEntityScope?: string | undefined;
    readonly owningModuleKey: string;
    readonly readKey: string;
    readonly resultSchema: { readonly ast: SchemaAST.AST };
  } = governedReadRegistration(read).descriptor;
  assertOwner(descriptor.owningModuleKey, moduleId, `${label} list read`);
  if (descriptor.accessKind === undefined || !STAFF_LIST_READ_KINDS.has(descriptor.accessKind)) {
    throw invalidManifest(`${label} binds read ${descriptor.readKey}, which does not list records`);
  }
  if (descriptor.accessDeclaration === undefined) {
    throw invalidManifest(`${label} binds read ${descriptor.readKey}, which declares no governed access`);
  }
  // A required read over records that record no company: its entries name none (`unrecorded-legal-entity`).
  const readScope =
    descriptor.legalEntityScope === 'required' && legalEntityScope === 'forbidden' ? 'required' : undefined;
  if (readScope === undefined && descriptor.legalEntityScope !== legalEntityScope) {
    throw invalidManifest(
      `${label} declares the ${legalEntityScope} company scope against the ${String(descriptor.legalEntityScope)} scope of its list read ${descriptor.readKey}`,
    );
  }
  const groups = descriptor.accessFieldGroups ?? [];
  // A mapped field the read does not return as a path cannot be proved ungoverned: it is coherent only when every
  // field read group of the read gates it, so a caller denied any of them never matches or sees it.
  const gatedByEveryGroup = (field: string) =>
    listRead.fieldGates.some(
      ({ field: gated, gates }) => gated === field && groups.every(({ key }) => gates.includes(key)),
    );
  const unresolved = unresolvedStaffSearchFields(groups, descriptor.resultSchema, registration.fields).find(
    (field) => !gatedByEveryGroup(field),
  );
  if (unresolved !== undefined) {
    throw invalidManifest(
      `${label} maps field ${unresolved}, which its list read ${descriptor.readKey} does not return, so its field read gates cannot be proved`,
    );
  }
  return withOptionalReadScope(
    {
      accessDeclaration: descriptor.accessDeclaration,
      accessFieldGroups: descriptor.accessFieldGroups ?? [],
      fieldGates: listRead.fieldGates.map((gate) => {
        assertExactKeys(gate, ['field', 'gates'], 'staff search field gate');
        return { field: gate.field, gates: [...gate.gates] };
      }),
      readKey: descriptor.readKey,
    },
    readScope,
  );
};

/**
 * The deployment form of staff search registrations of module `moduleId`, each unit a resource type of `resourceTypes`:
 * each owner registration with its list read resolved against the read's registered descriptor, decoded strictly and
 * checked for ownership, uniqueness, company scope and field gate coverage.
 */
const projectStaffSearch = (
  moduleId: string,
  staffSearch: readonly OntosStaffSearchRegistrationInput[],
  resourceTypes: ReadonlySet<string>,
): readonly OntosStaffSearchRegistration[] => {
  const registrations = staffSearch.map((registration) => {
    assertExactKeys(
      registration,
      ['declaration', 'fields', 'listRead', 'ownerVisibility', 'relations', 'unit'],
      'staff search registration',
    );
    const { listRead, ownerVisibility, ...unbound } = registration;
    return exactDecode(
      OntosStaffSearchRegistrationSchema,
      withOptionalOwnerVisibility(
        withOptionalListRead(
          unbound,
          listRead === undefined ? undefined : resolveStaffSearchListRead(listRead, registration, moduleId),
        ),
        ownerVisibility === undefined ? undefined : { sqlFunction: ownerVisibility.sqlFunction },
      ),
    );
  });
  const issue = staffSearchRegistrationsIssue(registrations, moduleId, resourceTypes);
  if (issue !== undefined) {
    throw invalidManifest(issue);
  }
  return Object.freeze(
    registrations.map(({ declaration, fields, listRead, ownerVisibility, relations, unit }) =>
      freezePlain(
        withOptionalRelations(
          withOptionalOwnerVisibility(
            withOptionalListRead(
              {
                declaration: { ...declaration, dimensions: [...declaration.dimensions] },
                fields: {
                  ...fields,
                  body: [...fields.body],
                  identifiers: [...fields.identifiers],
                  secondary: [...fields.secondary],
                },
                unit: { ...unit },
              },
              listRead === undefined
                ? undefined
                : withOptionalReadScope(
                    {
                      accessDeclaration: listRead.accessDeclaration,
                      accessFieldGroups: [...listRead.accessFieldGroups],
                      fieldGates: listRead.fieldGates.map(({ field, gates }) => ({ field, gates: [...gates] })),
                      readKey: listRead.readKey,
                    },
                    listRead.legalEntityScope,
                  ),
            ),
            ownerVisibility === undefined ? undefined : { ...ownerVisibility },
          ),
          relations === undefined ? undefined : relations.map((target) => ({ ...target })),
        ),
      ),
    ),
  );
};

/**
 * The deployment form of a module's staff search registrations: each owner registration with its list
 * read resolved against the read's registered descriptor, decoded strictly and checked for ownership,
 * uniqueness, declared resource type, company scope and field gate coverage. The contract generator
 * publishes exactly this; `defineOntosModuleManifest` refuses a manifest it cannot project. Absent when
 * the module declares no staff search participation.
 */
export const projectOntosStaffSearchRegistrations = (manifest: {
  readonly module: Pick<OntosModuleIdentity, 'id'>;
  readonly publicSurface: Pick<OntosAuthoredPublicSurface, 'resourceTypes' | 'staffSearch'>;
}): readonly OntosStaffSearchRegistration[] | undefined => {
  const { resourceTypes, staffSearch } = manifest.publicSurface;
  return staffSearch === undefined
    ? undefined
    : projectStaffSearch(manifest.module.id, staffSearch, new Set(resourceTypes.map(({ key }) => key)));
};

/**
 * The deployment form of the staff search registrations an owner's API and worker hosts bind their staff writers to,
 * read from the owner's UI-free registration module (`src/search/staff-search.registrations.ts`), never from its
 * manifest. It is the projection `projectOntosStaffSearchRegistrations` publishes for these registrations: every check
 * applies except that each unit is a declared resource type of the module, which `defineOntosModuleManifest` refuses
 * when the manifest holding these registrations is defined.
 */
export const projectOntosStaffSearchHostRegistrations = (
  moduleId: string,
  staffSearch: readonly OntosStaffSearchRegistrationInput[],
): readonly OntosStaffSearchRegistration[] =>
  projectStaffSearch(moduleId, staffSearch, new Set(staffSearch.map(({ unit }) => unit.resourceType)));

const decodeRegisteredWorkloadCalls = (calls: OntosModuleManifestInput['registeredWorkloadCalls']) =>
  calls === undefined ? undefined : exactDecode(OntosRegisteredWorkloadCallsSchema, calls);

/**
 * Defines the owner-authored contract. Executable values remain direct references in this
 * in-process value and are never part of the serializable deployment contract.
 */
/** Every declared record page is one page of the module whose route takes exactly the record parameter. */
const assertRecordPages = (resources: readonly OntosResourceType[], pages: OntosShellContributions['pages']): void => {
  for (const resource of resources) {
    const issue = resource.recordPage === undefined ? undefined : shellRecordPageIssue(resource.recordPage, pages);
    if (issue !== undefined) {
      throw invalidManifest(`resource type ${resource.key} ${issue}`);
    }
  }
};

export const defineOntosModuleManifest = <const Input extends OntosModuleManifestInput>(
  input: Input,
): OntosModuleManifest<Input> & { readonly originatorActions: readonly string[] } => {
  validateOntosModuleManifestFields(input, input.publicSurface);
  exactDecode(OntosModuleIdentitySchema, input.module);
  exactDecode(OntosModuleActivationSchema, input.activation);
  if (input.module.kind !== 'business_module') {
    throw invalidManifest('V0 MicroVertical deployments may define only one business_module');
  }
  validateActivationDeclaration(input.module.id, input.activation);
  const originatorActions = (input.originatorActions ?? []).map((key) => exactDecode(OntosModuleIdSchema, key));
  assertUnique(originatorActions, 'originator Action key');
  const registeredWorkloadCalls = decodeRegisteredWorkloadCalls(input.registeredWorkloadCalls);
  const systemWorkloads = declaredSystemWorkloads(input.systemWorkloads, input.module.id);
  const internalWorkloads = serializedInternalWorkloads(input.internalWorkloads, input.module.id, systemWorkloads);

  validateOntosModuleExecutableReferences(
    input.publicSurface.actions,
    Object.values(input.publicSurface.api),
    Object.values(input.publicSurface.components),
    input.publicSurface.events.map(({ payloadSchema }) => payloadSchema),
    input.module.id,
  );
  const actionKeys = input.publicSurface.actions.map(({ descriptor }) => descriptor.actionKey);
  assertUnique(actionKeys, 'Action key');
  projectOntosModuleOperationContracts(input);

  const businessPermissions = (input.publicSurface.businessPermissions ?? []).map(defineBusinessPermission);
  assertUnique(
    businessPermissions.map(({ key }) => key),
    'business permission code',
  );

  const resources = input.publicSurface.resourceTypes.map((resource) => exactDecode(OntosResourceTypeSchema, resource));
  const resourceKeys = resources.map(({ key }) => key);
  assertUnique(resourceKeys, 'resource type key');
  for (const resource of resources) {
    assertOwner(resource.owningModuleId, input.module.id, 'resource type');
  }
  const resourceSet = new Set(resourceKeys);

  const events = input.publicSurface.events.map((event) => {
    assertExactKeys(
      event,
      ['key', 'owningModuleId', 'payloadSchema', 'referencesResourceTypes', 'tense', 'visibility'],
      'public event',
    );
    const descriptor = exactDecode(OntosPublicEventContractSchema, {
      key: event.key,
      owningModuleId: event.owningModuleId,
      payloadContract: event.key,
      referencesResourceTypes: event.referencesResourceTypes,
      tense: event.tense,
      visibility: event.visibility,
    });
    assertOwner(descriptor.owningModuleId, input.module.id, 'public event');
    for (const resourceType of descriptor.referencesResourceTypes) {
      if (!resourceSet.has(resourceType)) {
        throw invalidManifest(`public event references undeclared resource type ${resourceType}`);
      }
    }
    return Object.freeze({
      ...event,
      referencesResourceTypes: Object.freeze([...event.referencesResourceTypes]),
    });
  });
  assertUnique(
    events.map(({ key }) => key),
    'public event key',
  );

  // External identity providers stay as authored (spread with the public surface); they only have to decode.
  assertUnique(
    (input.publicSurface.externalIdentityProviders ?? []).map(
      (provider) => exactDecode(OntosExternalIdentityProviderSchema, provider).authenticationNamespaceId,
    ),
    'external identity provider namespace',
  );

  const apiCookieTransport = input.publicSurface.apiCookieTransport?.map((policy) =>
    exactDecode(OntosApiCookieTransportSchema, policy),
  );
  assertUnique(
    (apiCookieTransport ?? []).map(({ realmPrefix }) => realmPrefix),
    'API cookie realm',
  );

  const search = input.publicSurface.search.map((descriptor) => exactDecode(OntosSearchDescriptorSchema, descriptor));
  assertUnique(
    search.map(({ key }) => key),
    'search descriptor key',
  );
  for (const descriptor of search) {
    validateSearchDescriptorReferences(descriptor, input.module.id, resourceSet);
  }

  // Projected once to validate it: the deployment form of every registration resolves its list read.
  projectOntosStaffSearchRegistrations(input);
  const { staffSearch } = input.publicSurface;

  const reports = input.publicSurface.reports.map((descriptor) => exactDecode(OntosReportDescriptorSchema, descriptor));
  assertUnique(
    reports.map(({ key }) => key),
    'report descriptor key',
  );
  for (const descriptor of reports) {
    assertOwner(descriptor.owningModuleId, input.module.id, 'report descriptor');
    for (const resourceType of descriptor.resourceTypes) {
      if (!resourceSet.has(resourceType)) {
        throw invalidManifest(`report descriptor references undeclared resource type ${resourceType}`);
      }
    }
  }

  assertUnique(Object.keys(input.publicSurface.api), 'API key');
  assertUnique(Object.keys(input.publicSurface.components), 'component key');
  const componentKeys = new Set(Object.keys(input.publicSurface.components).map((key) => `${input.module.id}.${key}`));
  const apiKeys = new Set(Object.keys(input.publicSurface.api).map((key) => `${input.module.id}.${key}`));
  const shellContributions = validateShellContributions(input.publicSurface.shellContributions, {
    actionKeys: new Set(actionKeys),
    apiKeys,
    componentKeys,
    moduleId: input.module.id,
    reportKeys: new Set(reports.map(({ key }) => key)),
    resourceTypeKeys: resourceSet,
    searchKeys: new Set(search.map(({ key }) => key)),
  });
  const presentationIssue = shellSearchPresentationBindingIssue(shellContributions, {
    moduleId: input.module.id,
    resourceTypeKeys: resourceSet,
    search,
  });
  if (presentationIssue !== undefined) {
    throw invalidManifest(presentationIssue);
  }

  assertRecordPages(resources, shellContributions.pages);

  const publicSurface = {
    ...input.publicSurface,
    actions: Object.freeze([...input.publicSurface.actions]),
    api: Object.freeze({ ...input.publicSurface.api }),
    businessPermissions: Object.freeze(businessPermissions),
    components: Object.freeze({ ...input.publicSurface.components }),
    events: Object.freeze(events),
    reports: Object.freeze(
      reports.map((value) =>
        freezePlain({
          ...value,
          dimensions: [...value.dimensions],
          resourceTypes: [...value.resourceTypes],
        }),
      ),
    ),
    resourceTypes: Object.freeze(
      resources.map((value) => freezePlain({ ...value, capabilities: { ...value.capabilities } })),
    ),
    search: Object.freeze(search.map((value) => freezePlain({ ...value }))),
    shellContributions: freezePlain({
      mediaAttachments: [...shellContributions.mediaAttachments],
      navigation: [...shellContributions.navigation],
      pages: [...shellContributions.pages],
      publicComponents: [...shellContributions.publicComponents],
      reports: [...shellContributions.reports],
      resourceDetails: [...shellContributions.resourceDetails],
      search: [...shellContributions.search],
      timelines: [...shellContributions.timelines],
    }),
  };
  if (input.publicSurface.operationContracts !== undefined) {
    Object.assign(publicSurface, {
      operationContracts: Object.freeze(input.publicSurface.operationContracts.map(snapshotOperationBinding)),
    });
  }
  if (apiCookieTransport !== undefined) {
    Object.assign(publicSurface, {
      apiCookieTransport: Object.freeze(apiCookieTransport.map((policy) => freezePlain(policy))),
    });
  }
  if (staffSearch !== undefined) {
    Object.assign(publicSurface, {
      staffSearch: Object.freeze(
        staffSearch.map(({ declaration, fields, listRead, ownerVisibility, relations, unit }) =>
          Object.freeze(
            withOptionalRelations(
              withOptionalOwnerVisibility(
                withOptionalListRead(
                  {
                    declaration: freezePlain({ ...declaration, dimensions: [...declaration.dimensions] }),
                    fields: freezePlain({
                      ...fields,
                      body: [...fields.body],
                      identifiers: [...fields.identifiers],
                      secondary: [...fields.secondary],
                    }),
                    unit: freezePlain({ ...unit }),
                  },
                  listRead === undefined
                    ? undefined
                    : Object.freeze({
                        fieldGates: Object.freeze(
                          listRead.fieldGates.map(({ field, gates }) => freezePlain({ field, gates: [...gates] })),
                        ),
                        read: listRead.read,
                      }),
                ),
                ownerVisibility === undefined ? undefined : Object.freeze({ sqlFunction: ownerVisibility.sqlFunction }),
              ),
              relations === undefined
                ? undefined
                : Object.freeze(relations.map((target) => freezePlain({ ...target }))),
            ),
          ),
        ),
      ),
    });
  }
  const manifest = {
    ...input,
    activation: freezePlain(
      input.activation.installsWith === undefined
        ? { ...input.activation, supportedStates: [...input.activation.supportedStates] }
        : {
            ...input.activation,
            installsWith: Object.freeze([...input.activation.installsWith]),
            supportedStates: [...input.activation.supportedStates],
          },
    ),
    module: freezePlain({ ...input.module }),
    originatorActions: Object.freeze(originatorActions),
    publicSurface: Object.freeze(publicSurface),
  };
  if (input.requirements !== undefined) {
    Object.assign(manifest, { requirements: copyOntosModuleRequirements(input.requirements) });
  }
  if (registeredWorkloadCalls !== undefined) {
    Object.assign(manifest, {
      registeredWorkloadCalls: Object.freeze(registeredWorkloadCalls.map((call) => freezePlain({ ...call }))),
    });
  }
  Object.assign(manifest, serializedExecutorEnrollments(input.executorEnrollments));
  if (input.systemWorkloads !== undefined) {
    Object.assign(manifest, { systemWorkloads: Object.freeze(systemWorkloads) });
  }
  Object.assign(manifest, internalWorkloads);
  return Object.freeze(manifest);
};

export const decodeOntosModuleDeploymentContract = <Value>(value: Value): OntosModuleDeploymentContract =>
  exactDecode(OntosModuleDeploymentContractSchema, value);

export { resolveReceiverExecutorEnrollment } from './executor-enrollment.ts';
