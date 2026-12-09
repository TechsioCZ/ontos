import { Option, Schema } from 'effect';
import { LanguageVariant, SyntaxKind, createScanner } from 'tsrs/ast';

import {
  ASSORTMENT_REQUEST_IDENTITY,
  gatewayScopeGrantRoleForAudience,
  PARTY_REGISTRY_REQUEST_IDENTITY,
} from '../../../packages/core-runtime/src/db/database-identities.ts';

import {
  GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_END,
  GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
  GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_END,
  GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START,
  insertSortedSlot,
  raiseScaffoldFailure,
  readGeneratedSlotEntries,
  removeGeneratedSlotEntry,
  replaceGeneratedSlotEntry,
} from '../shared.mts';

/**
 * The one host-wiring plan for gateway assertion redemption at a canonical (module-contract) API root, shared by
 * the Action HTTP and the Action boundary generators so first generation and a no-ledger to ledger upgrade agree.
 * A ledger-backed owner's root supplies the generated redemption layer with its dedicated redemption database:
 * `GatewayAssertionRedemptionDatabaseLive` over `PgClient.layerFrom(gatewayAssertionRedemptionPgClient)`, the
 * Reactivity layer and the audience's request `DatabaseConfig`, exactly once. A no-ledger owner keeps the
 * service-only fail-closed seam and gets no pool. A root whose owner already provides that database outside the
 * generated slots keeps its own wiring.
 */
export const RedemptionHostWiringSchema = Schema.Literals(['ledger', 'seam']);
export type RedemptionHostWiring = typeof RedemptionHostWiringSchema.Type;

export interface ClientExportToken {
  readonly kind: SyntaxKind;
  readonly text: string;
  readonly value: string;
}

export const scanClientExport = (source: string): readonly ClientExportToken[] => {
  const scanner = createScanner(true, LanguageVariant.Standard, source);
  const tokens: ClientExportToken[] = [];
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    tokens.push({ kind, text: scanner.getTokenText(), value: scanner.getTokenValue() });
  }
  return tokens;
};

export const clientTokenKind = (tokens: readonly ClientExportToken[], index: number): SyntaxKind | undefined =>
  tokens.at(index)?.kind;

const PRINCIPAL_MODULE = './auth/action-principal.ts';
const REDEMPTION_MODULE = './auth/gateway-assertion-redemption.ts';
const PG_CLIENT_MODULE = '@effect/sql-pg';
const REACTIVITY_MODULE = 'effect/reactivity';
const REDEMPTION_LIVE = 'GatewayAssertionRedemptionLive';
const GOVERNED_REDEMPTION_LIVE = 'GovernedGatewayAssertionRedemptionLive';

const SupportKindSchema = Schema.Literals(['pg', 'principal', 'reactivity', 'redemption']);
type SupportKind = typeof SupportKindSchema.Type;

interface SupportModule {
  /** Each name the module may import, with the binding the canonical root gives it. */
  readonly bindings: ReadonlyMap<string, string>;
  readonly kind: SupportKind;
  /** The name every import of this module must include. */
  readonly required: string;
}

const SUPPORT_MODULES: ReadonlyMap<string, SupportModule> = new Map([
  [
    PRINCIPAL_MODULE,
    {
      bindings: new Map([['ActionPrincipalVerifierLive', 'GovernedActionPrincipalVerifierLive']]),
      kind: 'principal',
      required: 'ActionPrincipalVerifierLive',
    },
  ],
  [
    REDEMPTION_MODULE,
    {
      bindings: new Map([
        ['GatewayAssertionRedemptionDatabaseLive', 'GatewayAssertionRedemptionDatabaseLive'],
        [REDEMPTION_LIVE, GOVERNED_REDEMPTION_LIVE],
        ['gatewayAssertionRedemptionPgClient', 'gatewayAssertionRedemptionPgClient'],
      ]),
      kind: 'redemption',
      required: REDEMPTION_LIVE,
    },
  ],
  [PG_CLIENT_MODULE, { bindings: new Map([['PgClient', 'GovernedPgClient']]), kind: 'pg', required: 'PgClient' }],
  [
    REACTIVITY_MODULE,
    { bindings: new Map([['Reactivity', 'GovernedReactivity']]), kind: 'reactivity', required: 'Reactivity' },
  ],
] satisfies readonly (readonly [string, SupportModule])[]);

export const PRINCIPAL_SUPPORT_IMPORT = `import { ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive } from '${PRINCIPAL_MODULE}';`;
const REDEMPTION_SEAM_IMPORT = `import { ${REDEMPTION_LIVE} as ${GOVERNED_REDEMPTION_LIVE} } from '${REDEMPTION_MODULE}';`;
const REDEMPTION_LEDGER_IMPORT = `import { GatewayAssertionRedemptionDatabaseLive, ${REDEMPTION_LIVE} as ${GOVERNED_REDEMPTION_LIVE}, gatewayAssertionRedemptionPgClient } from '${REDEMPTION_MODULE}';`;
const PG_CLIENT_SUPPORT_IMPORT = `import { PgClient as GovernedPgClient } from '${PG_CLIENT_MODULE}';`;
const REACTIVITY_SUPPORT_IMPORT = `import { Reactivity as GovernedReactivity } from '${REACTIVITY_MODULE}';`;
export const DEFAULT_REDEMPTION_SUPPORT_IMPORT = REDEMPTION_SEAM_IMPORT;

/** The redemption layer as the slot supplies it: bare (seam, or a database the owner provides) or with its pool. */
const BARE_REDEMPTION = GOVERNED_REDEMPTION_LIVE;
const LEDGER_REDEMPTION = `${GOVERNED_REDEMPTION_LIVE}.pipe(GovernedReadLayer.provide(GatewayAssertionRedemptionDatabaseLive), GovernedReadLayer.provide(GovernedPgClient.layerFrom(gatewayAssertionRedemptionPgClient)), GovernedReadLayer.provide(GovernedReadLayer.mergeAll(GovernedDatabaseConfigLive, GovernedReactivity.layer)))`;
const GOVERNED_DATABASE_CONFIG = /\bDatabaseConfigLive\s+as\s+GovernedDatabaseConfigLive\b/u;
const CORE_RUNTIME_MODULE = '@app/core-runtime';
const REDEMPTION_DATABASE_LIVE = 'GatewayAssertionRedemptionDatabaseLive';
const REDEMPTION_PG_CLIENT = 'gatewayAssertionRedemptionPgClient';
const SHARED_DATABASE_CONFIG = 'DatabaseConfigLive';

/**
 * The exported Core request identities whose own login redeems an audience's assertions; any other audience redeems
 * on the shared runtime login, whose request configuration is Core's `DatabaseConfigLive`.
 */
const REQUEST_IDENTITY_EXPORTS: ReadonlyMap<string, string> = new Map([
  [ASSORTMENT_REQUEST_IDENTITY.role, 'ASSORTMENT_REQUEST_IDENTITY'],
  [PARTY_REGISTRY_REQUEST_IDENTITY.role, 'PARTY_REGISTRY_REQUEST_IDENTITY'],
]);

/**
 * The request DatabaseConfig the audience's redemption pool must use: the name of its dedicated Core request identity
 * (`makeDatabaseConfigLive(<identity>)`), or null for the shared runtime's `DatabaseConfigLive`.
 */
export const requestDatabaseIdentityFor = (appId: string): string | null =>
  Option.match(gatewayScopeGrantRoleForAudience(appId), {
    onNone: () => null,
    onSome: (role) =>
      REQUEST_IDENTITY_EXPORTS.get(role) ??
      raiseScaffoldFailure(`the redeeming login ${role} of audience ${appId} has no exported Core request identity`),
  });

/** The owner whose API root is wired: its slug names it in a refusal, its audience selects the request config. */
export interface RedemptionHostOwner {
  readonly appId: string;
  readonly slug: string;
}

const PrincipalBindingSchema = Schema.Literals(['action', 'legacy']);
type PrincipalBinding = typeof PrincipalBindingSchema.Type;

/** The canonical support entry of one principal: the legacy Read-only principal, or the Action-bound principal. */
export const supportEntry = (principal: PrincipalBinding, redemption: string): string =>
  principal === 'legacy'
    ? `GovernedReadLayer.provide(GovernedReadLayer.mergeAll(GovernedActionPrincipalVerifierLive, ${redemption})),`
    : `GovernedReadLayer.provide(GovernedReadLayer.mergeAll(GovernedActionPrincipalVerifierLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)), ${redemption})),`;

const supportMembers = (tokens: readonly ClientExportToken[]): readonly (readonly ClientExportToken[])[] => {
  const entries: ClientExportToken[][] = [[]];
  for (const token of tokens) {
    if (token.kind === SyntaxKind.CommaToken) {
      entries.push([]);
    } else {
      entries.at(-1)?.push(token);
    }
  }
  if (entries.at(-1)?.length === 0) {
    entries.pop();
  }
  return entries;
};

const supportSpecifier = (
  tokens: readonly ClientExportToken[],
): { readonly binding: string; readonly imported: string } | undefined => {
  const [imported] = tokens;
  const binding = tokens.length === 1 ? imported : tokens[2];
  return imported?.kind === SyntaxKind.Identifier &&
    binding?.kind === SyntaxKind.Identifier &&
    (tokens.length === 1 || (tokens.length === 3 && tokens[1]?.kind === SyntaxKind.AsKeyword))
    ? { binding: binding.text, imported: imported.text }
    : undefined;
};

/** The support module one generated import names, when it is one canonical named import of that module. */
const decodeSupportImport = (entry: string): Option.Option<SupportKind> => {
  const tokens = scanClientExport(entry);
  const module = tokens.at(-2);
  if (
    clientTokenKind(tokens, 0) !== SyntaxKind.ImportKeyword ||
    clientTokenKind(tokens, 1) !== SyntaxKind.OpenBraceToken ||
    clientTokenKind(tokens, -4) !== SyntaxKind.CloseBraceToken ||
    clientTokenKind(tokens, -3) !== SyntaxKind.FromKeyword ||
    clientTokenKind(tokens, -1) !== SyntaxKind.SemicolonToken ||
    module?.kind !== SyntaxKind.StringLiteral ||
    module.text.slice(1, -1) !== module.value
  ) {
    return Option.none();
  }
  const supported = SUPPORT_MODULES.get(module.value);
  if (supported === undefined) {
    return Option.none();
  }
  const seen = new Set<string>();
  for (const member of supportMembers(tokens.slice(2, -4))) {
    const specifier = supportSpecifier(member);
    if (
      specifier === undefined ||
      supported.bindings.get(specifier.imported) !== specifier.binding ||
      seen.has(specifier.imported)
    ) {
      return Option.none();
    }
    seen.add(specifier.imported);
  }
  return seen.has(supported.required) ? Option.some(supported.kind) : Option.none();
};

const comparableTokens = (source: string): readonly ClientExportToken[] =>
  scanClientExport(source).filter(
    (token, index, tokens) =>
      token.kind !== SyntaxKind.CommaToken ||
      ![SyntaxKind.CloseParenToken, SyntaxKind.CloseBraceToken, SyntaxKind.CloseBracketToken].includes(
        tokens[index + 1]?.kind ?? SyntaxKind.Unknown,
      ),
  );

/** Whether two slot entries are the same code, whatever the formatter did to their whitespace and trailing commas. */
export const sameSupportEntry = (entry: string, canonical: string): boolean => {
  const actual = comparableTokens(entry);
  const expected = comparableTokens(canonical);
  return (
    actual.length === expected.length &&
    actual.every(
      (token, index) =>
        token.kind === expected[index]?.kind &&
        token.value === expected[index]?.value &&
        token.text === expected[index]?.text,
    )
  );
};

const SUPPORT_VARIANTS: readonly { readonly principal: PrincipalBinding; readonly redemption: string }[] = [
  { principal: 'action', redemption: BARE_REDEMPTION },
  { principal: 'legacy', redemption: BARE_REDEMPTION },
  { principal: 'action', redemption: LEDGER_REDEMPTION },
  { principal: 'legacy', redemption: LEDGER_REDEMPTION },
];

/** The principal and redemption term of one support layer entry, when it is canonical. */
export const supportVariant = (
  entry: string,
): { readonly principal: PrincipalBinding; readonly redemption: string } | undefined =>
  SUPPORT_VARIANTS.find(({ principal, redemption }) => sameSupportEntry(entry, supportEntry(principal, redemption)));

/** The decoded support slots of a canonical root, or a refusal when either slot holds unsupported content. */
export const readSupportSlots = (content: string, slug: string) => {
  const imports = readGeneratedSlotEntries(
    content,
    GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
    GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_END,
  ).map((entry) => ({ entry, kind: decodeSupportImport(entry) }));
  const kinds = imports.flatMap(({ kind }) => Option.toArray(kind));
  const layers = readGeneratedSlotEntries(
    content,
    GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START,
    GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_END,
  ).map((entry) => ({ entry, variant: supportVariant(entry) }));
  if (
    imports.some(({ kind }) => Option.isNone(kind)) ||
    new Set(kinds).size !== kinds.length ||
    layers.some(({ variant }) => variant === undefined) ||
    layers.filter(({ variant }) => variant?.principal === 'legacy').length > 1 ||
    layers.filter(({ variant }) => variant?.principal === 'action').length > 1
  ) {
    return raiseScaffoldFailure(`vertical ${slug} API root has unsupported Action runtime support content`);
  }
  return { imports, kinds: new Set(kinds), layers };
};

const importOf = (slots: ReturnType<typeof readSupportSlots>, kind: SupportKind): string | undefined =>
  slots.imports.find((candidate) => Option.contains(candidate.kind, kind))?.entry;

const setImport = (content: string, current: string | undefined, wanted: string | undefined): string => {
  if (current !== undefined && wanted !== undefined) {
    return sameSupportEntry(current, wanted)
      ? content
      : replaceGeneratedSlotEntry(
          content,
          GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
          GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_END,
          current,
          wanted,
        );
  }
  if (wanted !== undefined) {
    return insertSortedSlot(
      content,
      GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
      GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_END,
      [wanted],
      () => true,
    );
  }
  return current === undefined
    ? content
    : removeGeneratedSlotEntry(
        content,
        GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
        GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_END,
        (entry) => entry === current,
        'redemption support import',
      );
};

/** The code of a root: its tokens without comments, and the local bindings of its named value imports by module. */
interface RootCode {
  /** By module, each imported name with every local binding the root gives it. */
  readonly imports: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
  /** The tokens outside every import declaration. */
  readonly tokens: readonly ClientExportToken[];
}

const importDeclarationEnd = (tokens: readonly ClientExportToken[], start: number): number => {
  const semicolon = tokens.findIndex((token, index) => index > start && token.kind === SyntaxKind.SemicolonToken);
  return semicolon === -1 ? tokens.length : semicolon + 1;
};

/** The named value bindings of one import declaration (`import type` and namespace imports bind no value here). */
const importBindings = (
  declaration: readonly ClientExportToken[],
): { readonly bindings: ReadonlyMap<string, string>; readonly module: string } | undefined => {
  const open = declaration.findIndex(({ kind }) => kind === SyntaxKind.OpenBraceToken);
  const close = declaration.findIndex(({ kind }) => kind === SyntaxKind.CloseBraceToken);
  const module = declaration.find(({ kind }) => kind === SyntaxKind.StringLiteral);
  if (open !== 1 || close < open || module === undefined) {
    return undefined;
  }
  const bindings = new Map<string, string>();
  for (const member of supportMembers(declaration.slice(open + 1, close))) {
    const specifier = member[0]?.kind === SyntaxKind.TypeKeyword ? undefined : supportSpecifier(member);
    if (specifier !== undefined) {
      bindings.set(specifier.imported, specifier.binding);
    }
  }
  return { bindings, module: module.value };
};

const rootCode = (content: string): RootCode => {
  const all = scanClientExport(content);
  const imports = new Map<string, Map<string, Set<string>>>();
  const tokens: ClientExportToken[] = [];
  let index = 0;
  while (index < all.length) {
    const token = all[index];
    if (token?.kind === SyntaxKind.ImportKeyword && all[index + 1]?.kind !== SyntaxKind.OpenParenToken) {
      const end = importDeclarationEnd(all, index);
      const declaration = importBindings(all.slice(index, end));
      if (declaration !== undefined) {
        const bindings = imports.get(declaration.module) ?? new Map<string, Set<string>>();
        for (const [imported, binding] of declaration.bindings) {
          bindings.set(imported, new Set([...(bindings.get(imported) ?? []), binding]));
        }
        imports.set(declaration.module, bindings);
      }
      index = end;
    } else {
      if (token !== undefined) {
        tokens.push(token);
      }
      index += 1;
    }
  }
  return { imports, tokens };
};

const localNames = (code: RootCode, module: string, imported: string): readonly string[] => [
  ...(code.imports.get(module)?.get(imported) ?? []),
];

const imports = (code: RootCode, module: string, imported: string): boolean =>
  localNames(code, module, imported).length > 0;

/** How often the code holds exactly this sequence of identifiers and punctuation. */
const sequenceCount = (code: RootCode, sequence: readonly string[]): number =>
  code.tokens.filter((_, start) => sequence.every((text, offset) => code.tokens[start + offset]?.text === text)).length;

/** How often the code holds the sequence with its first slot any local binding of `first` and its last of `last`. */
const boundSequenceCount = (
  code: RootCode,
  first: readonly string[],
  middle: readonly string[],
  last: readonly string[],
  end: readonly string[],
): number =>
  first.reduce(
    (total, head) => total + last.reduce((sum, tail) => sum + sequenceCount(code, [head, ...middle, tail, ...end]), 0),
    0,
  );

/** Whether the code uses any local binding of the import. */
const uses = (code: RootCode, module: string, imported: string): boolean =>
  localNames(code, module, imported).some((name) => sequenceCount(code, [name]) > 0);

/** How many redemption pools the root composes: `PgClient.layerFrom(gatewayAssertionRedemptionPgClient)` in code. */
const redemptionPools = (code: RootCode): number =>
  boundSequenceCount(
    code,
    localNames(code, PG_CLIENT_MODULE, 'PgClient'),
    ['.', 'layerFrom', '('],
    localNames(code, REDEMPTION_MODULE, REDEMPTION_PG_CLIENT),
    [')'],
  );

/** Whether the code composes the audience's request DatabaseConfig: shared `DatabaseConfigLive` or its identity's. */
const composesRequestConfig = (code: RootCode, identity: string | null): boolean =>
  identity === null
    ? uses(code, CORE_RUNTIME_MODULE, SHARED_DATABASE_CONFIG)
    : boundSequenceCount(
        code,
        localNames(code, CORE_RUNTIME_MODULE, 'makeDatabaseConfigLive'),
        ['('],
        localNames(code, CORE_RUNTIME_MODULE, identity),
        [')'],
      ) > 0;

/**
 * Whether the root composes the redemption database a ledger-backed facade requires, in code rather than in a
 * comment or a string: `GatewayAssertionRedemptionDatabaseLive` and `gatewayAssertionRedemptionPgClient` imported
 * from the facade, exactly one `PgClient.layerFrom(gatewayAssertionRedemptionPgClient)` pool, `Reactivity.layer` and
 * the audience's request DatabaseConfig.
 */
const composesRedemptionDatabase = (code: RootCode, owner: RedemptionHostOwner): boolean =>
  uses(code, REDEMPTION_MODULE, REDEMPTION_DATABASE_LIVE) &&
  redemptionPools(code) === 1 &&
  localNames(code, REACTIVITY_MODULE, 'Reactivity').some((name) => sequenceCount(code, [name, '.', 'layer']) > 0) &&
  composesRequestConfig(code, requestDatabaseIdentityFor(owner.appId));

/** Whether the root imports any redemption database name only a ledger-backed facade exports. */
const consumesLedgerFacade = (code: RootCode): boolean =>
  imports(code, REDEMPTION_MODULE, REDEMPTION_DATABASE_LIVE) || imports(code, REDEMPTION_MODULE, REDEMPTION_PG_CLIENT);

/** How many redemption pools the root provides outside its generated support slots. */
const ownerProvidedPools = (content: string, slots: ReturnType<typeof readSupportSlots>): number => {
  const inSlots = slots.layers.filter(({ variant }) => variant?.redemption === LEDGER_REDEMPTION).length;
  return redemptionPools(rootCode(content)) - inSlots;
};

/**
 * Applies the redemption host-wiring plan to a canonical root whose support slots are already wired: the
 * redemption term of every support entry and the support imports become those of the owner's mode. A root that
 * provides the redemption database itself keeps its wiring; a no-ledger owner whose root provides a redemption
 * pool, or a ledger-backed root without the generated request database configuration, is refused.
 */
export const wireRedemptionSupport = (
  content: string,
  owner: RedemptionHostOwner,
  mode: RedemptionHostWiring,
): string => {
  const { slug } = owner;
  const slots = readSupportSlots(content, slug);
  const ownerPools = ownerProvidedPools(content, slots);
  if (ownerPools < 0 || ownerPools > 1) {
    return raiseScaffoldFailure(`vertical ${slug} API root provides the redemption database more than once`);
  }
  if (mode === 'seam' && ownerPools === 1) {
    return raiseScaffoldFailure(
      `vertical ${slug} API root provides a redemption database pool, but the owner has no redemption ledger; remove that wiring or add the ledger`,
    );
  }
  if (ownerPools === 1 && !composesRedemptionDatabase(rootCode(content), owner)) {
    return raiseScaffoldFailure(
      `vertical ${slug} API root provides a redemption pool without GatewayAssertionRedemptionDatabaseLive, Reactivity.layer and the audience's request DatabaseConfig; complete that wiring`,
    );
  }
  if (slots.layers.length === 0 || ownerPools === 1) {
    return content;
  }
  if (mode === 'ledger' && requestDatabaseIdentityFor(owner.appId) !== null) {
    return raiseScaffoldFailure(
      `vertical ${slug} redeems on its own request identity, but the generated support composes the shared DatabaseConfigLive; provide the redemption database in the owner's root instead`,
    );
  }
  if (mode === 'ledger' && !GOVERNED_DATABASE_CONFIG.test(content)) {
    return raiseScaffoldFailure(
      `vertical ${slug} API root lacks the generated request DatabaseConfigLive as GovernedDatabaseConfigLive the redemption pool needs`,
    );
  }
  const redemption = mode === 'ledger' ? LEDGER_REDEMPTION : BARE_REDEMPTION;
  let nextContent = content;
  for (const { entry, variant } of slots.layers) {
    if (variant !== undefined && variant.redemption !== redemption) {
      nextContent = replaceGeneratedSlotEntry(
        nextContent,
        GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START,
        GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_END,
        entry,
        supportEntry(variant.principal, redemption),
      );
    }
  }
  const ledger = mode === 'ledger';
  nextContent = setImport(
    nextContent,
    importOf(slots, 'redemption'),
    ledger ? REDEMPTION_LEDGER_IMPORT : REDEMPTION_SEAM_IMPORT,
  );
  nextContent = setImport(nextContent, importOf(slots, 'pg'), ledger ? PG_CLIENT_SUPPORT_IMPORT : undefined);
  return setImport(nextContent, importOf(slots, 'reactivity'), ledger ? REACTIVITY_SUPPORT_IMPORT : undefined);
};

/**
 * Why a root that is not canonical cannot carry the owner's redemption mode, or null when its own wiring is valid and
 * stays unchanged: a ledger-backed facade needs the root to compose the redemption database itself (verified in code,
 * with Reactivity and the audience's request DatabaseConfig); a no-ledger owner's service-only seam exports no
 * database, so a root that still imports or provides one is refused.
 */
export const customRedemptionWiringDefect = (
  content: string,
  owner: RedemptionHostOwner,
  mode: RedemptionHostWiring,
): string | null => {
  const code = rootCode(content);
  if (mode === 'seam') {
    return consumesLedgerFacade(code) || redemptionPools(code) > 0
      ? `vertical ${owner.slug} custom API root composes a redemption database, but the owner has no redemption ledger, so its facade is the service-only seam; remove that wiring or add the ledger`
      : null;
  }
  const consumesFacade = imports(code, REDEMPTION_MODULE, REDEMPTION_LIVE) || consumesLedgerFacade(code);
  return !consumesFacade || composesRedemptionDatabase(code, owner)
    ? null
    : `vertical ${owner.slug} custom API root consumes the redemption facade but does not compose GatewayAssertionRedemptionDatabaseLive over PgClient.layerFrom(gatewayAssertionRedemptionPgClient) with Reactivity.layer and the audience's request DatabaseConfig; add that wiring, then rerun this generator`;
};

/** Whether the root is a canonical module-contract root with both generated support slots. */
export const isCanonicalSupportRoot = (content: string): boolean =>
  content.includes('const governedReadRuntimeDependenciesLive = GovernedReadLayer.mergeAll(') &&
  content.includes(GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START) &&
  content.includes(GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START);
