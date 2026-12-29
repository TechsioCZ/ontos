import { DateTime, Result, Schema } from 'effect';

import { AccessDeclarationSchema, accessCarrierIssue } from '../authorization/access-declaration.ts';
import type { AccessDeclarationInput } from '../authorization/access-declaration.ts';
import {
  CoreSearchPresentationDeclarationSchema,
  CoreSearchPresentationMetadataSchema,
  CoreShellIconSchema,
  CoreShellLabelSchema,
  CoreShellPageRoutePathSchema,
  coreShellRouteParameterNames,
} from '../search/search-contract.ts';
import type { CoreSearchPresentationMetadata } from '../search/search-contract.ts';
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
const routeParameterName = Schema.String.check(Schema.isPattern(/^[a-z][A-Za-z0-9]*$/u));
const routePath = CoreShellPageRoutePathSchema;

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

const directoryPath = routePath.check(
  Schema.makeFilter((path) => (!path.includes(':') && path.length <= 195) || 'A view needs a concrete path'),
);

/** Named views use the exact same remote, page gate, company requirement and navigation decision. */
const pageView = Schema.Struct({
  detail: Schema.Boolean,
  icon: CoreShellIconSchema,
  key: stableKey,
  label: CoreShellLabelSchema,
  order,
  redirectFrom: directoryPath.pipe(Schema.NonEmptyArray, Schema.optionalKey),
  routePath: directoryPath,
});
interface PagePaths {
  readonly entrypointOnly?: true;
  readonly redirectFrom?: readonly string[];
  readonly routePath: string;
  readonly views?: readonly (typeof pageView.Type)[];
}
interface ShellPageRoute {
  readonly redirectTo?: string;
  readonly routePath: string;
  readonly view?: string;
}

/** An old address can only lead to its own current destination, never to an arbitrary next URL. */
const addresses = (path: string, previous: readonly string[] = []): readonly ShellPageRoute[] => [
  { routePath: path },
  ...previous.map((from) => ({ redirectTo: path, routePath: from })),
];
export const shellPageRoutes = (page: PagePaths): readonly ShellPageRoute[] => {
  if (page.entrypointOnly === true) {
    return [];
  }
  return [
    ...addresses(page.routePath, page.redirectFrom),
    ...(page.views ?? []).flatMap(({ detail, key, redirectFrom, routePath: path }) => {
      const routes = addresses(path, redirectFrom);
      const members = detail
        ? addresses(
            `${path}/:id`,
            redirectFrom?.map((from) => `${from}/:id`),
          )
        : [];
      return [...routes, ...members].map((route) => ({ ...route, view: key }));
    }),
  ];
};

// Compare only same-namespace templates of the same depth. A static sibling must not capture
// even one bookmarked ID on either side of a move, regardless of registration order.
const bookmarkOverlap = (paths: Iterable<string>, moves: ReadonlySet<string>): string | undefined => {
  const templates = Array.from(paths, (path) => ({ parts: path.slice(1).split('/'), path }));
  const buckets = Map.groupBy(templates, ({ parts }) => parts[0]);
  for (const bucket of buckets.values()) {
    for (const { parts, path } of bucket) {
      if (!moves.has(path)) {
        continue;
      }
      const conflict = bucket.find(
        (other) =>
          path !== other.path &&
          parts.length === other.parts.length &&
          parts.every(
            (segment, i) =>
              segment === other.parts[i] || segment.startsWith(':') || other.parts[i]?.startsWith(':') === true,
          ),
      );
      if (conflict !== undefined) {
        return `Shell bookmark ${path} intersects ${conflict.path}`;
      }
    }
  }
  return undefined;
};

/** Check the complete approved inventory, including old names and implicit detail templates. */
export const shellPageRouteCatalogIssue = (pages: readonly PagePaths[]): string | undefined => {
  const claimed = new Map<string, string>();
  const moves = new Set<string>();
  for (const { redirectTo, routePath: path } of pages.flatMap(shellPageRoutes)) {
    if (isReservedShellRouteRoot(path.slice(1).split('/')[0])) {
      return `page contribution ${path} intersects a reserved Shell route`;
    }
    const identity = pageRouteIdentity(path);
    const previous = claimed.get(identity);
    if (previous !== undefined) {
      return `ambiguous Shell page routes ${previous} and ${path}`;
    }
    claimed.set(identity, path);
    if (redirectTo !== undefined) {
      moves.add(path);
      moves.add(redirectTo);
    }
  }
  return moves.size === 0 ? undefined : bookmarkOverlap(claimed.values(), moves);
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

/** Czech and English text the Shell shows for a contribution; the Shell never names a module's destinations. */
export const ShellContributionLabelSchema = CoreShellLabelSchema;

/** Iconify utility class of the destination, e.g. `icon-[mdi--home-outline]`. */
export const ShellContributionIconSchema = CoreShellIconSchema;

/** Platform capabilities the Shell decides per person; a destination needing one is listed only with it. */
export const SHELL_NAVIGATION_CAPABILITIES = ['people_administration'] as const;

/**
 * A sidebar destination. `groupKey` places it in a Shell navigation section (`shell.navigation.<section>`); the Shell
 * owns the sections, the module owns its label, icon and order within them.
 */
export const ShellNavigationContributionSchema = Schema.Struct({
  accessDeclaration,
  contributionKey,
  entrypoint: pageEntrypoint,
  groupKey,
  /** Rank as the place to begin on the Shell Home (lower first); absent when the destination is no starting point. */
  homeStart: Schema.optionalKey(order),
  icon: ShellContributionIconSchema,
  label: ShellContributionLabelSchema,
  order,
  pageKey,
  requiresCapability: Schema.optionalKey(Schema.Literals(SHELL_NAVIGATION_CAPABILITIES)),
}).check(protectedDeclaration);

/**
 * A page contribution may opt in, one page at a time, to being opened by a tenant-authenticated session that has not
 * selected a company. The only opt-in value is `optional`; an absent key keeps the existing company requirement, so a
 * contribution that does not declare it is byte-identical to before. The Shell still admits a tenant-only request
 * only after a genuine tenant membership and the owning module's tenant `module.access` permission.
 */
export const ShellPageContributionSchema = Schema.Struct({
  accessDeclaration,
  componentKey,
  contributionKey,
  entrypoint: pageEntrypoint,
  /** Keep a governed renderer available by entrypoint without claiming a staff URL. */
  entrypointOnly: Schema.optionalKey(Schema.Literal(true)),
  expose,
  legalEntityScope: Schema.optionalKey(Schema.Literal('optional')),
  redirectFrom: routePath.pipe(Schema.NonEmptyArray, Schema.optionalKey),
  /** Owner-local SSR transport, never used to build a staff link. */
  rendererPath: Schema.optionalKey(routePath),
  /** This page mounts in the browser and publishes no server-rendered fragment. */
  rendering: Schema.optionalKey(Schema.Literal('browser')),
  routePath,
  views: Schema.optionalKey(
    Schema.NonEmptyArray(pageView).check(
      Schema.isMaxLength(20),
      Schema.makeFilter(
        (views) => new Set(views.map(({ key }) => key)).size === views.length || 'A page view needs its own key',
      ),
    ),
  ),
}).check(
  protectedDeclaration,
  Schema.makeFilter((page): string | undefined => {
    if (
      page.entrypointOnly === true &&
      (page.redirectFrom !== undefined ||
        page.views !== undefined ||
        isReservedShellRouteRoot(page.routePath.split('/')[1]))
    ) {
      return 'An entrypoint-only page cannot publish addresses or use a reserved renderer root';
    }
    const parameters = coreShellRouteParameterNames(page.routePath).join('/');
    for (const path of [page.rendererPath, ...(page.redirectFrom ?? [])]) {
      if (
        path !== undefined &&
        (isReservedShellRouteRoot(path.split('/')[1]) || coreShellRouteParameterNames(path).join('/') !== parameters)
      ) {
        return 'Renderer and previous addresses must preserve the page parameters and avoid reserved roots';
      }
    }
    return undefined;
  }),
);

/**
 * Offers a public component as the Home summary. The Shell renders the lowest `order` the person can open whose
 * `requiresModules` (modules whose data it shows, including its own) are all in the person's navigation.
 */
export const ShellHomePlacementSchema = Schema.Struct({
  order,
  requiresModules: Schema.Array(stableKey).check(Schema.isMinLength(1)),
});

/**
 * Offers a public component on the Shell's Integrace card of every integration created for one connector partner. The
 * Shell renders it for that partner's integrations only, keyed by the partner kind it stores on the integration
 * Principal, and never names the module that offers it.
 */
export const ShellIntegrationPlacementSchema = Schema.Struct({
  connectorPartner: stableKey,
});

export const ShellPublicComponentContributionSchema = Schema.Struct({
  accessDeclaration,
  componentKey,
  contributionKey,
  entrypoint: componentEntrypoint,
  expose,
  home: Schema.optionalKey(ShellHomePlacementSchema),
  integration: Schema.optionalKey(ShellIntegrationPlacementSchema),
}).check(protectedDeclaration);

export const ShellSearchContributionSchema = Schema.Struct({
  accessDeclaration,
  contributionKey,
  entrypoint: searchEntrypoint,
  /** Optional bounded presentation; absent keeps the existing search result usable without a declared destination. */
  presentation: Schema.optionalKey(CoreSearchPresentationDeclarationSchema),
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
      name: routeParameterName,
      recordId: Schema.optionalKey(Schema.Literal('company-prefixed')),
    }),
  }),
  Schema.Struct({ none: Schema.String.check(Schema.isMinLength(10), Schema.isMaxLength(300)) }),
]);
export type ShellRecordPage = typeof ShellRecordPageSchema.Type;

/** Why a record page does not resolve to exactly one same-module page whose route takes exactly its parameter. */
export const shellRecordPageIssue = (
  recordPage: ShellRecordPage,
  pages: readonly { readonly contributionKey: string; readonly entrypointOnly?: true; readonly routePath: string }[],
): string | undefined => {
  if ('none' in recordPage) {
    return undefined;
  }
  const candidates = pages.filter((page) => page.contributionKey === recordPage.page);
  const [page] = candidates;
  if (candidates.length !== 1 || page === undefined || page.entrypointOnly === true) {
    return `record page ${recordPage.page} is not a page contribution of the module`;
  }
  const parameters = coreShellRouteParameterNames(page.routePath);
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

/** Structural view of the manifest's declared search descriptor used by presentation binding validation. */
export interface ShellSearchPresentationDescriptor {
  readonly accessFiltering: 'legal_entity_scope' | 'resource_permission' | 'tenant_scope';
  readonly key: string;
  readonly owningModuleId: string;
  readonly resourceType: string;
}

export interface ShellSearchPresentationReferences {
  readonly moduleId: string;
  readonly resourceTypeKeys: ReadonlySet<string>;
  readonly search: readonly ShellSearchPresentationDescriptor[];
}

const referenceIssue = (set: ReadonlySet<string>, key: string, label: string): string | undefined =>
  set.has(key) ? undefined : `${label} references undeclared manifest key ${key}`;

const validatePageReferences = (
  contributions: OntosShellContributions,
  references: ShellContributionReferenceSets,
): string | undefined => {
  const pageKeys = new Set(
    contributions.pages.flatMap((page) => (page.entrypointOnly === true ? [] : [page.contributionKey])),
  );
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

/** Two declarations of one key are the same presentation when every field the metadata schema declares agrees. */
const samePresentationMetadata = Schema.toEquivalence(CoreSearchPresentationMetadataSchema);

/** Whether an earlier declaration claimed this key with a different label, icon or order. */
const disagreesWithEarlier = (
  earlier: readonly CoreSearchPresentationMetadata[],
  metadata: CoreSearchPresentationMetadata,
): boolean => earlier.some((claimed) => claimed.key === metadata.key && !samePresentationMetadata(claimed, metadata));

/**
 * Page and metadata references that need no search descriptor: exact same-owner page contribution,
 * exact existing `:parameter` (and no other placeholder) for a path selector, or a concrete page
 * route for a query selector.
 */
export const shellSearchPresentationPageIssue = (contributions: OntosShellContributions): string | undefined => {
  const pages = new Map(
    contributions.pages.flatMap((page) =>
      page.entrypointOnly === true ? [] : [[String(page.contributionKey), page] as const],
    ),
  );
  const earlierFamilies: CoreSearchPresentationMetadata[] = [];
  const earlierGroups: CoreSearchPresentationMetadata[] = [];
  for (const { presentation } of contributions.search) {
    if (presentation !== undefined) {
      if (disagreesWithEarlier(earlierFamilies, presentation.family)) {
        return `search presentation family label/icon/order must agree across contributions for key ${presentation.family.key}`;
      }
      if (disagreesWithEarlier(earlierGroups, presentation.group)) {
        return `search presentation group label/icon/order must agree across contributions for key ${presentation.group.key}`;
      }
      earlierFamilies.push(presentation.family);
      earlierGroups.push(presentation.group);
      for (const agendaPageKey of presentation.agendaPageKeys ?? []) {
        if (!pages.has(agendaPageKey)) {
          return `search presentation agenda references undeclared page contribution ${agendaPageKey}`;
        }
      }
      const { record } = presentation;
      if (record !== undefined) {
        const page = pages.get(record.pageKey);
        if (page === undefined) {
          return `search presentation record references undeclared page contribution ${record.pageKey}`;
        }
        const parameterNames = coreShellRouteParameterNames(page.routePath);
        if (record.selector.kind === 'path') {
          if (parameterNames.length !== 1 || parameterNames[0] !== record.selector.parameterName) {
            return `search presentation path selector must bind the only existing route parameter of ${page.routePath}`;
          }
        } else if (parameterNames.length > 0) {
          return `search presentation query selector requires a concrete page route ${page.routePath}`;
        }
      }
    }
  }
  return undefined;
};

export const shellSearchPresentationBindingIssue = (
  contributions: OntosShellContributions,
  references: ShellSearchPresentationReferences,
): string | undefined => {
  const descriptors = new Map<string, ShellSearchPresentationDescriptor>();
  for (const descriptor of references.search) {
    if (descriptors.has(descriptor.key)) {
      return `duplicate search descriptor key ${descriptor.key}`;
    }
    descriptors.set(descriptor.key, descriptor);
  }
  for (const { presentation, searchKey: contributionSearchKey } of contributions.search) {
    if (presentation !== undefined) {
      const descriptor = descriptors.get(contributionSearchKey);
      if (descriptor === undefined) {
        return `search presentation references undeclared search descriptor ${contributionSearchKey}`;
      }
      if (descriptor.owningModuleId !== references.moduleId) {
        return 'search presentation search descriptor owner must match the manifest module';
      }
      if (!references.resourceTypeKeys.has(descriptor.resourceType)) {
        return `search presentation references undeclared resource type ${descriptor.resourceType}`;
      }
      const expectedScope = descriptor.accessFiltering === 'tenant_scope' ? 'tenant' : 'company';
      if (presentation.scope !== expectedScope) {
        return `search presentation scope must match ${descriptor.accessFiltering} search access`;
      }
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
    validateMediaReferences(contributions, references) ??
    shellSearchPresentationPageIssue(contributions)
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
