import { Result, Schema } from 'effect';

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

export const ShellResourceDetailContributionSchema = Schema.Struct({
  accessDeclaration,
  apiKey,
  contributionKey,
  entrypoint: readableApiEntrypoint,
  resourceType: stableKey,
}).check(protectedDeclaration);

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
    pageKey: contributionKey,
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
  const candidates = pages.filter((page) => page.contributionKey === recordPage.pageKey);
  const [page] = candidates;
  if (candidates.length !== 1 || page === undefined) {
    return `record page ${recordPage.pageKey} is not a page contribution of the module`;
  }
  const parameters = routeParameterNames(page.routePath);
  const expected = recordPage.parameter.in === 'path' ? [recordPage.parameter.name] : [];
  return parameters.length === expected.length && parameters.every((name, index) => name === expected[index])
    ? undefined
    : `record page ${recordPage.pageKey} route ${page.routePath} does not take exactly its record parameter`;
};

/** The Shell location (path without the locale, and query) that opens the record on its page; none for an ID the page cannot take. */
export const shellRecordPageLocation = (
  recordPage: Extract<ShellRecordPage, { readonly pageKey: string }>,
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
