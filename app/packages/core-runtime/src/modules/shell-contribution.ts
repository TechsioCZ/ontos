import { DateTime, Result, Schema } from 'effect';

import { AccessDeclarationSchema, accessCarrierIssue } from '../authorization/access-declaration.ts';
import type { AccessDeclarationInput } from '../authorization/access-declaration.ts';
import type { ModuleEntrypointDescriptor } from './module-entrypoint.ts';
import { ModuleEntrypointSchema } from './module-entrypoint.ts';

const accessDeclaration = Schema.optionalKey(AccessDeclarationSchema);
/** O62: a protected Shell carrier must declare its access; an unprotected one carries none. */
const protectedDeclaration = Schema.makeFilter(
  (descriptor: {
    readonly accessDeclaration?: AccessDeclarationInput;
    readonly entrypoint: ModuleEntrypointDescriptor;
  }) => accessCarrierIssue(descriptor),
);

const stableKey = Schema.String.check(
  Schema.isMinLength(3),
  Schema.isMaxLength(200),
  Schema.isPattern(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u),
);
const actionKey = stableKey.pipe(Schema.brand('ActionKey'));
const apiKey = stableKey.pipe(Schema.brand('ApiKey'));
const componentKey = stableKey.pipe(Schema.brand('ComponentKey'));
const contributionKey = stableKey.pipe(Schema.brand('ContributionKey'));
const groupKey = stableKey.pipe(Schema.brand('GroupKey'));
const pageKey = stableKey.pipe(Schema.brand('PageKey'));
const reportKey = stableKey.pipe(Schema.brand('ReportKey'));
const searchKey = stableKey.pipe(Schema.brand('SearchKey'));
const order = Schema.Finite.check(Schema.isInt(), Schema.isBetween({ maximum: 10_000, minimum: 0 }));
const expose = Schema.String.check(
  Schema.isMaxLength(200),
  Schema.isPattern(/^\.\/[A-Za-z][A-Za-z0-9._-]*(?:\/[A-Za-z][A-Za-z0-9._-]*)*$/u),
);
const routeParameterPattern = /^:(?<name>[a-z][A-Za-z0-9]*)$/u;
const routeLocalePrefixPattern = /^[a-z]{2}(?:-[a-z]{2})?$/u;
const routePath = Schema.String.check(
  Schema.isMinLength(2),
  Schema.isMaxLength(200),
  Schema.isPattern(/^(?:\/[a-z][a-z0-9-]*|\/:[a-z][A-Za-z0-9]*)+$/u),
  Schema.isPattern(/^(?!.*(?:--|-\/|-$))/u),
).pipe(
  Schema.check(
    Schema.makeFilter((value) => {
      const segments = value.slice(1).split('/');
      if (routeLocalePrefixPattern.test(segments[0] ?? '')) {
        return 'page contribution routePath must not include a locale prefix';
      }
      const parameterNames = segments.flatMap((segment) => {
        const name = routeParameterPattern.exec(segment)?.groups?.['name'];
        return name === undefined ? [] : [name];
      });
      if (parameterNames.some((name) => name === 'constructor' || name === 'prototype')) {
        return 'page contribution routePath must not use reserved parameter names';
      }
      return new Set(parameterNames).size === parameterNames.length
        ? undefined
        : 'page contribution routePath must not repeat a parameter name';
    }),
  ),
);

/** Native Shell screens and ingress prefixes are never installable module page roots. */
const reservedShellRouteRoots = new Set([
  '',
  '.well-known',
  'api',
  'assets',
  'bundles',
  'locales',
  'login',
  'module-api',
  'modules',
  'resources',
  'search',
  'settings',
  'shell-super-app-api',
  'sign-in',
  'sign-out',
  'static',
]);

/** A parameter root intersects reserved Shell prefixes; an empty root selects the home screen. */
export const isReservedShellRouteRoot = (root: string | undefined): boolean =>
  root === undefined || root.startsWith(':') || reservedShellRouteRoots.has(root);

/** Validated templates have equal native precedence and intersect exactly when these keys agree. */
const pageRouteIdentity = (path: string): string =>
  path
    .split('/')
    .map((segment) => (segment.startsWith(':') ? ':parameter' : segment))
    .join('/');

/** Linear validation across the complete approved inventory, independent of request-time matching. */
export const shellPageRouteCatalogIssue = (pages: readonly { readonly routePath: string }[]): string | undefined => {
  const claimed = new Map<string, string>();
  for (const { routePath: path } of pages) {
    if (isReservedShellRouteRoot(path.slice(1).split('/')[0])) {
      return `page contribution ${path} intersects a reserved Shell route`;
    }
    const identity = pageRouteIdentity(path);
    const previous = claimed.get(identity);
    if (previous !== undefined) {
      return `ambiguous Shell page routes ${previous} and ${path}`;
    }
    claimed.set(identity, path);
  }
  return undefined;
};

const allowsRead = (access: string): boolean => access === 'read' || access === 'historical_read';

const pageEntrypoint = ModuleEntrypointSchema.pipe(
  Schema.check(
    Schema.makeFilter((entrypoint) =>
      entrypoint.scope === 'tenant' && entrypoint.role === 'page' && allowsRead(entrypoint.access)
        ? undefined
        : 'page contribution entrypoint must be a readable tenant page',
    ),
  ),
);
const componentEntrypoint = ModuleEntrypointSchema.pipe(
  Schema.check(
    Schema.makeFilter((entrypoint) =>
      entrypoint.scope === 'tenant' && entrypoint.role === 'public_component' && allowsRead(entrypoint.access)
        ? undefined
        : 'component contribution entrypoint must be a readable tenant public component',
    ),
  ),
);
const searchEntrypoint = ModuleEntrypointSchema.pipe(
  Schema.check(
    Schema.makeFilter((entrypoint) =>
      entrypoint.scope === 'tenant' && entrypoint.role === 'search' && allowsRead(entrypoint.access)
        ? undefined
        : 'search contribution entrypoint must be a readable tenant search entrypoint',
    ),
  ),
);
const reportEntrypoint = ModuleEntrypointSchema.pipe(
  Schema.check(
    Schema.makeFilter((entrypoint) =>
      entrypoint.scope === 'tenant' && entrypoint.role === 'report' && entrypoint.access !== 'background'
        ? undefined
        : 'report contribution entrypoint must be a tenant report with compatible access',
    ),
  ),
);
const readableApiEntrypoint = ModuleEntrypointSchema.pipe(
  Schema.check(
    Schema.makeFilter((entrypoint) =>
      entrypoint.scope === 'tenant' && entrypoint.role === 'api' && allowsRead(entrypoint.access)
        ? undefined
        : 'resource contribution entrypoint must be a readable tenant API',
    ),
  ),
);
const writableApiEntrypoint = ModuleEntrypointSchema.pipe(
  Schema.check(
    Schema.makeFilter((entrypoint) =>
      entrypoint.scope === 'tenant' && entrypoint.role === 'api' && entrypoint.access === 'write'
        ? undefined
        : 'media contribution entrypoint must be a writable tenant API',
    ),
  ),
);

export const ShellNavigationContributionSchema = Schema.Struct({
  accessDeclaration,
  contributionKey,
  entrypoint: pageEntrypoint,
  groupKey,
  order,
  pageKey,
}).check(protectedDeclaration);

export const ShellPageContributionSchema = Schema.Struct({
  accessDeclaration,
  componentKey,
  contributionKey,
  entrypoint: pageEntrypoint,
  expose,
  routePath,
}).check(protectedDeclaration);

export const ShellPublicComponentContributionSchema = Schema.Struct({
  accessDeclaration,
  componentKey,
  contributionKey,
  entrypoint: componentEntrypoint,
  expose,
}).check(protectedDeclaration);

export const ShellSearchContributionSchema = Schema.Struct({
  accessDeclaration,
  contributionKey,
  entrypoint: searchEntrypoint,
  searchKey,
}).check(protectedDeclaration);

/** The inputs that name the record itself: its ref or its ID, alone or as a one-item list. */
const ShellRecordSelectorSchema = Schema.Literals(['id', 'ids', 'ref', 'refs']);
const isRecordSelector = Schema.is(ShellRecordSelectorSchema);
const ShellRecordInstantSchema = Schema.Literal('now');
const isRecordInstant = Schema.is(ShellRecordInstantSchema);
const ShellRecordFixedValueSchema = Schema.Struct({
  value: Schema.Union([Schema.Boolean, Schema.String.check(Schema.isMaxLength(100))]),
});
const isRecordFixedValue = Schema.is(ShellRecordFixedValueSchema);

/**
 * What one input field of a record's detail read receives: the record's ref, its ID, a one-item list of either, the
 * current instant, or a fixed value.
 */
export const ShellRecordViewInputSchema = Schema.Union([
  ShellRecordSelectorSchema,
  ShellRecordInstantSchema,
  ShellRecordFixedValueSchema,
]);
export type ShellRecordViewInput = typeof ShellRecordViewInputSchema.Type;

const recordViewField = Schema.String.check(Schema.isPattern(/^[a-z][A-Za-z0-9]*$/u), Schema.isMaxLength(100));
/** A dotted path into a read's answer; `0` and `last` select the first and the last item of a list. */
const recordViewPath = Schema.String.check(
  Schema.isMaxLength(200),
  Schema.isPattern(/^[a-z][A-Za-z0-9]*(?:\.(?:[a-z][A-Za-z0-9]*|0))*$/u),
);

/**
 * How the Shell's record view asks the owner's detail read for one record and reads its answer: the read's input,
 * where the record sits in the answer (absent: the answer itself) and which of its fields is the title (absent: the
 * resource type's label). The view shows every other plain field of the record the read returned to the caller.
 */
export const ShellRecordViewSchema = Schema.Struct({
  record: Schema.optionalKey(recordViewPath),
  request: Schema.Record(recordViewField, ShellRecordViewInputSchema).check(
    Schema.makeFilter((request) =>
      Object.values(request).filter((input) => isRecordSelector(input)).length === 1
        ? undefined
        : 'a record view request names the record in exactly one input field',
    ),
  ),
  title: Schema.optionalKey(recordViewPath),
});
export type ShellRecordView = typeof ShellRecordViewSchema.Type;

/** The record the view opens, as the record view asks the owner's detail read for it. */
export interface ShellRecordViewTarget {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly tenantId: string;
}

/** The input of the owner's detail read for one record, as its record view declares it. */
export const recordViewRequest = (
  view: ShellRecordView,
  target: ShellRecordViewTarget,
  now: DateTime.Utc,
): Schema.JsonObject => {
  const ref = {
    moduleId: target.moduleId,
    resourceId: target.resourceId,
    resourceType: target.resourceType,
    tenantId: target.tenantId,
  };
  const selected = {
    id: target.resourceId,
    ids: [target.resourceId],
    ref,
    refs: [ref],
  } satisfies Record<typeof ShellRecordSelectorSchema.Type, Schema.Json>;
  const inputValue = (input: ShellRecordViewInput): Schema.Json => {
    if (isRecordFixedValue(input)) {
      return input.value;
    }
    return isRecordInstant(input) ? DateTime.formatIso(now) : selected[input];
  };
  return Object.fromEntries(Object.entries(view.request).map(([field, input]) => [field, inputValue(input)]));
};

/**
 * A record view of one resource type: the owner's detail read (`apiKey`, a read under `/reads/<api>` of the module's
 * BFF), asked as the caller under the read's own access declaration, and how the view asks it.
 */
export const ShellResourceDetailContributionSchema = Schema.Struct({
  accessDeclaration,
  apiKey,
  contributionKey,
  entrypoint: readableApiEntrypoint,
  resourceType: stableKey,
  view: ShellRecordViewSchema,
}).check(protectedDeclaration);

/** A placeholder record the record view's input is proved against when it is declared. */
const PLACEHOLDER_ID = '00000000-0000-4000-8000-000000000000';

/**
 * The record view contribution of a resource type, read by the owner's own detail read: its access declaration and
 * entrypoint are the read's, so opening a record decides exactly what the read decides. A view whose input the read
 * does not accept is refused when it is declared, never when a record is opened.
 */
export const shellRecordViewContribution = (
  read: {
    readonly descriptor: {
      readonly accessDeclaration?: AccessDeclarationInput;
      readonly entrypoint: ModuleEntrypointDescriptor;
      readonly inputSchema: Schema.Decoder<unknown>;
      readonly owningModuleKey: string;
      readonly readKey: string;
    };
  },
  resourceType: string,
  view: ShellRecordView,
): typeof ShellResourceDetailContributionSchema.Type => {
  const { accessDeclaration: declaration, entrypoint, inputSchema, owningModuleKey, readKey } = read.descriptor;
  const readPrefix = `${owningModuleKey}.api.`;
  Result.getOrThrow(
    Schema.decodeUnknownResult(inputSchema)(
      recordViewRequest(
        view,
        { moduleId: owningModuleKey, resourceId: PLACEHOLDER_ID, resourceType, tenantId: PLACEHOLDER_ID },
        DateTime.makeUnsafe(0),
      ),
    ),
  );
  return Result.getOrThrow(
    Schema.decodeUnknownResult(ShellResourceDetailContributionSchema)({
      accessDeclaration: declaration,
      apiKey: `${owningModuleKey}.${readKey.slice(readPrefix.length)}`,
      contributionKey: `${owningModuleKey}.detail.${resourceType.split('.').at(-1) ?? resourceType}`,
      entrypoint,
      resourceType,
      view,
    }),
  );
};

export const ShellTimelineContributionSchema = Schema.Struct({
  accessDeclaration,
  apiKey,
  contributionKey,
  entrypoint: readableApiEntrypoint,
  resourceType: stableKey,
}).check(protectedDeclaration);

export const ShellReportContributionSchema = Schema.Struct({
  accessDeclaration,
  contributionKey,
  entrypoint: reportEntrypoint,
  reportKey,
}).check(protectedDeclaration);

export const ShellMediaAttachmentContributionSchema = Schema.Struct({
  accessDeclaration,
  actionKey,
  apiKey,
  contributionKey,
  entrypoint: writableApiEntrypoint,
  resourceType: stableKey,
}).check(protectedDeclaration);

/**
 * Where a record of one resource type opens: a page of the owning module that selects the record by its ID, in a
 * route parameter or a query parameter, or no page at all, with the reason. `company-prefixed` IDs carry their
 * company as a `<company>.` prefix the page does not take.
 */
export const ShellRecordPageSchema = Schema.Union([
  Schema.Struct({
    page: stableKey,
    parameter: Schema.Struct({
      in: Schema.Literals(['path', 'query']),
      name: Schema.String.check(Schema.isPattern(/^[a-z][A-Za-z0-9]*$/u)),
      recordId: Schema.optionalKey(Schema.Literal('company-prefixed')),
    }),
  }),
  Schema.Struct({ none: Schema.String.check(Schema.isMinLength(10), Schema.isMaxLength(300)) }),
]);
export type ShellRecordPage = typeof ShellRecordPageSchema.Type;

const routeParameterNames = (path: string): readonly string[] =>
  path
    .slice(1)
    .split('/')
    .flatMap((segment) => {
      const name = routeParameterPattern.exec(segment)?.groups?.['name'];
      return name === undefined ? [] : [name];
    });

/** Why a record page does not resolve to exactly one same-module page whose route takes exactly its parameter. */
export const shellRecordPageIssue = (
  recordPage: ShellRecordPage,
  pages: readonly { readonly contributionKey: string; readonly routePath: string }[],
): string | undefined => {
  if ('none' in recordPage) {
    return undefined;
  }
  const candidates = pages.filter((page) => page.contributionKey === recordPage.page);
  const [page] = candidates;
  if (candidates.length !== 1 || page === undefined) {
    return `record page ${recordPage.page} is not a page contribution of the module`;
  }
  const parameters = routeParameterNames(page.routePath);
  const expected = recordPage.parameter.in === 'path' ? [recordPage.parameter.name] : [];
  return parameters.length === expected.length && parameters.every((name, index) => name === expected[index])
    ? undefined
    : `record page ${recordPage.page} route ${page.routePath} does not take exactly its record parameter`;
};

/** The Shell location (path without the locale, and query) that opens the record on its page; none for an ID the page cannot take. */
export const shellRecordPageLocation = (
  recordPage: Extract<ShellRecordPage, { readonly page: string }>,
  pageRoute: string,
  resourceId: string,
): { readonly path: string; readonly search?: Readonly<Record<string, string>> } | undefined => {
  const { parameter } = recordPage;
  const separator = resourceId.indexOf('.');
  const id = parameter.recordId === 'company-prefixed' ? resourceId.slice(separator + 1) : resourceId;
  if (id.length === 0 || (parameter.recordId === 'company-prefixed' && separator < 1)) {
    return undefined;
  }
  return parameter.in === 'path'
    ? { path: pageRoute.replace(`/:${parameter.name}`, `/${encodeURIComponent(id)}`) }
    : { path: pageRoute, search: { [parameter.name]: id } };
};

export const OntosShellContributionsSchema = Schema.Struct({
  mediaAttachments: Schema.Array(ShellMediaAttachmentContributionSchema),
  navigation: Schema.Array(ShellNavigationContributionSchema),
  pages: Schema.Array(ShellPageContributionSchema),
  publicComponents: Schema.Array(ShellPublicComponentContributionSchema),
  reports: Schema.Array(ShellReportContributionSchema),
  resourceDetails: Schema.Array(ShellResourceDetailContributionSchema),
  search: Schema.Array(ShellSearchContributionSchema),
  timelines: Schema.Array(ShellTimelineContributionSchema),
});

export type OntosShellContributions = Schema.Schema.Type<typeof OntosShellContributionsSchema>;

export interface ShellContributionReferenceSets {
  readonly actionKeys: ReadonlySet<string>;
  readonly apiKeys: ReadonlySet<string>;
  readonly componentKeys: ReadonlySet<string>;
  readonly moduleId: string;
  readonly reportKeys: ReadonlySet<string>;
  readonly resourceTypeKeys: ReadonlySet<string>;
  readonly searchKeys: ReadonlySet<string>;
}

const referenceIssue = (set: ReadonlySet<string>, key: string, label: string): string | undefined =>
  set.has(key) ? undefined : `${label} references undeclared manifest key ${key}`;

const validatePageReferences = (
  contributions: OntosShellContributions,
  references: ShellContributionReferenceSets,
): string | undefined => {
  const pageKeys = new Set(contributions.pages.map(({ contributionKey: key }) => key));
  for (const contribution of contributions.navigation) {
    const issue = referenceIssue(pageKeys, contribution.pageKey, 'navigation contribution');
    if (issue !== undefined) {
      return issue;
    }
  }
  for (const contribution of [...contributions.pages, ...contributions.publicComponents]) {
    const issue = referenceIssue(references.componentKeys, contribution.componentKey, 'component contribution');
    if (issue !== undefined) {
      return issue;
    }
  }

  return undefined;
};

const validateDiscoveryReferences = (
  contributions: OntosShellContributions,
  references: ShellContributionReferenceSets,
): string | undefined => {
  for (const contribution of contributions.search) {
    const issue = referenceIssue(references.searchKeys, contribution.searchKey, 'search contribution');
    if (issue !== undefined) {
      return issue;
    }
  }
  for (const contribution of contributions.reports) {
    const issue = referenceIssue(references.reportKeys, contribution.reportKey, 'report contribution');
    if (issue !== undefined) {
      return issue;
    }
  }

  return undefined;
};

const validateResourceReferences = (
  contributions: OntosShellContributions,
  references: ShellContributionReferenceSets,
): string | undefined => {
  for (const contribution of [...contributions.resourceDetails, ...contributions.timelines]) {
    const apiIssue = referenceIssue(references.apiKeys, contribution.apiKey, 'resource contribution');
    if (apiIssue !== undefined) {
      return apiIssue;
    }
    const resourceIssue = referenceIssue(
      references.resourceTypeKeys,
      contribution.resourceType,
      'resource contribution',
    );
    if (resourceIssue !== undefined) {
      return resourceIssue;
    }
  }

  return undefined;
};

const validateMediaReferences = (
  contributions: OntosShellContributions,
  references: ShellContributionReferenceSets,
): string | undefined => {
  for (const contribution of contributions.mediaAttachments) {
    const actionIssue = referenceIssue(references.actionKeys, contribution.actionKey, 'media contribution');
    if (actionIssue !== undefined) {
      return actionIssue;
    }
    const apiIssue = referenceIssue(references.apiKeys, contribution.apiKey, 'media contribution');
    if (apiIssue !== undefined) {
      return apiIssue;
    }
    const resourceIssue = referenceIssue(references.resourceTypeKeys, contribution.resourceType, 'media contribution');
    if (resourceIssue !== undefined) {
      return resourceIssue;
    }
  }
  return undefined;
};

const validateReferences = (
  contributions: OntosShellContributions,
  references: ShellContributionReferenceSets,
): string | undefined => {
  const all = [
    ...contributions.mediaAttachments,
    ...contributions.navigation,
    ...contributions.pages,
    ...contributions.publicComponents,
    ...contributions.reports,
    ...contributions.resourceDetails,
    ...contributions.search,
    ...contributions.timelines,
  ];
  const contributionKeys = all.map(({ contributionKey: key }) => key);
  if (new Set(contributionKeys).size !== contributionKeys.length) {
    return 'duplicate Shell contribution key';
  }
  for (const contribution of all) {
    if (
      contribution.entrypoint.moduleKey !== references.moduleId ||
      !contribution.entrypoint.entrypointKey.startsWith(`${references.moduleId}.`)
    ) {
      return 'Shell contribution entrypoint owner must match the manifest module';
    }
  }
  return (
    validatePageReferences(contributions, references) ??
    validateDiscoveryReferences(contributions, references) ??
    validateResourceReferences(contributions, references) ??
    validateMediaReferences(contributions, references)
  );
};

export const validateShellContributions = <Input>(
  input: Input,
  references: ShellContributionReferenceSets,
): OntosShellContributions => {
  const schema = OntosShellContributionsSchema.pipe(
    Schema.check(Schema.makeFilter((contributions) => validateReferences(contributions, references))),
  );
  return Result.getOrThrow(Schema.decodeUnknownResult(schema, { onExcessProperty: 'error' })(input));
};
