import { catalogRetailSearchPricingOperation } from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import { catalogSearchSourceOperation } from '@app/catalog-selection-contracts/catalog-search-source';
import { publicCategorySearchRoutine } from '@app/catalog-selection-contracts/public-category-search-routine';
import { b2bDiscoverySliceBasisOperation } from '@app/commerce-customer-context-contracts/b2b-discovery-slice-basis';
import { signedInStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { publishedContentSearchRoutine } from '@app/content-contracts/published-content-search-routine';
import { CS_LEXICON_DATA_VERSIONS, loadCsMorphologyLexicons } from '@app/core-runtime/search/lexical/morphology/live';
import { Context, Effect, Layer, Option, Schema } from 'effect';

import { SearchLanguageTagSchema } from '../../shared/configuration/policy.ts';
import type { ConfigurationScopeFacts } from '../configuration/lifecycle/operations.ts';
import type { LexiconBoundsSchema } from '../configuration/lexicon/validate.ts';
import { CURSOR_KEY_DERIVATION_INFO, CursorKeyring, moduleCursorKeyring } from '../query/cursor-keyring.ts';

interface ScopeIdentity {
  readonly languageTag: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}
type LocalScopeFacts = Omit<ConfigurationScopeFacts, 'sliceLayout'>;
type CatalogEvidence = NonNullable<LocalScopeFacts['catalog']>;
type CatalogAttestation = ScopeIdentity & { readonly catalog: CatalogEvidence };

export const commerceSearchCapabilityKeys = [
  'catalog.search-source',
  'catalog.category-public',
  'content.publication',
  'pricing.listing-price',
  'availability.listing-availability',
  'customer.retail-discovery',
  'customer.b2b-discovery',
  'semantic.text-embedding',
  'semantic.rerank',
  'visual.image-embedding',
  'morphology.cs',
  'preview.guest-test-scope',
  'cursor.keyring',
  'representation.text',
] as const;

export const CapabilityKeySchema = Schema.Literals(commerceSearchCapabilityKeys);
export type CapabilityKey = typeof CapabilityKeySchema.Type;

/**
 * Data shipped with an adapter (for example the Czech inflection lexicon), in the vocabulary of the
 * data itself. `seed` is the reviewed fixture lexicon; acceptance rows that need full coverage are
 * not PASS on it.
 */
export const CapabilityDataSchema = Schema.Struct({
  coverage: Schema.Literals(['seed', 'full']),
  version: Schema.NonEmptyString,
});

const installedKind = 'installed';
const notInstalledKind = 'not_installed';

const NotInstalledSchema = Schema.Struct({ kind: Schema.Literal(notInstalledKind) });

export const CapabilityStateSchema = Schema.Union([
  Schema.Struct({
    adapterRevision: Schema.NonEmptyString,
    data: Schema.optionalKey(CapabilityDataSchema),
    kind: Schema.Literal(installedKind),
  }),
  NotInstalledSchema,
]);
export type CapabilityState = typeof CapabilityStateSchema.Type;

/** A capability that is its data: installed only together with the data version and coverage. */
export const DataCapabilityStateSchema = Schema.Union([
  Schema.Struct({
    adapterRevision: Schema.NonEmptyString,
    data: CapabilityDataSchema,
    kind: Schema.Literal(installedKind),
  }),
  NotInstalledSchema,
]);
export type DataCapabilityState = typeof DataCapabilityStateSchema.Type;

export const CommerceSearchCapabilityStatesSchema = Schema.Struct({
  'availability.listing-availability': CapabilityStateSchema,
  'catalog.category-public': CapabilityStateSchema,
  'catalog.search-source': CapabilityStateSchema,
  'content.publication': CapabilityStateSchema,
  'cursor.keyring': CapabilityStateSchema,
  'customer.b2b-discovery': CapabilityStateSchema,
  'customer.retail-discovery': CapabilityStateSchema,
  'morphology.cs': DataCapabilityStateSchema,
  'preview.guest-test-scope': CapabilityStateSchema,
  'pricing.listing-price': CapabilityStateSchema,
  'representation.text': CapabilityStateSchema,
  'semantic.rerank': CapabilityStateSchema,
  'semantic.text-embedding': CapabilityStateSchema,
  'visual.image-embedding': CapabilityStateSchema,
}) satisfies Schema.Codec<Record<CapabilityKey, CapabilityState>>;
export type CommerceSearchCapabilityStates = typeof CommerceSearchCapabilityStatesSchema.Type;

const notInstalled = { kind: notInstalledKind } as const;

const [oldestCsLexicon, ...newerCsLexicons] = CS_LEXICON_DATA_VERSIONS;
const currentCsLexicon = newerCsLexicons.at(-1) ?? oldestCsLexicon;

/** The Czech inflection lexicon Core ships: its own data version and coverage, never restated here. */
const csMorphology: DataCapabilityState = {
  adapterRevision: `core.cs-inflection-lexicon.format-${currentCsLexicon.formatVersion}`,
  data: { coverage: currentCsLexicon.coverage, version: currentCsLexicon.dataVersion },
  kind: installedKind,
};

/** An owner's published operation, named by its entrypoint and schema version. */
const revisionOf = ({
  entrypointKey,
  schemaVersion,
}: {
  readonly entrypointKey: string;
  readonly schemaVersion: string;
}) => `${entrypointKey}.v${schemaVersion}`;
const catalogSearchSourceRevision = revisionOf(catalogSearchSourceOperation.provider);

/** This host builds every lane from Catalog's search source, so that source is installed. */
const catalogSearchSourceInstalled: CapabilityState = {
  adapterRevision: catalogSearchSourceRevision,
  kind: installedKind,
};

/**
 * Listing prices are the signed-in customer's own: Search reads Catalog's one-unit selection roster of a complete
 * Retail answer and names each Product's relevant selections; the storefront edge asks Pricing for that customer and
 * orders or narrows the answer by the same Product minimum. Guests and unpriced answers have no listing price.
 */
const listingPriceInstalled: CapabilityState = {
  adapterRevision: revisionOf(catalogRetailSearchPricingOperation.provider),
  kind: installedKind,
};

/**
 * A signed-in Retail shopper's listing: Customer Context admits the shopper on every request through its signed-in
 * discovery context, and Assortment discloses only the Products that admission selects.
 */
const retailDiscoveryInstalled: CapabilityState = {
  adapterRevision: revisionOf(signedInStorefrontDiscoveryContextOperation.provider),
  kind: installedKind,
};

/**
 * A business buyer's full Search, listing and suggestions: Search builds one lane per company Customer Context enrols
 * for B2B discovery, and serves a buyer only the lane of the one company Customer Context admits for that request.
 */
const b2bDiscoveryInstalled: CapabilityState = {
  adapterRevision: revisionOf(b2bDiscoverySliceBasisOperation.provider),
  kind: installedKind,
};

/** An owner-published SQL read, named by its owner, schema and function. */
const routineRevisionOf = ({
  name,
  ownerModuleKey,
  schema,
}: Pick<typeof publicCategorySearchRoutine, 'name' | 'ownerModuleKey' | 'schema'>) =>
  `${ownerModuleKey}.${schema}.${name}`;

/** Full Search and suggestions read Categories through Catalog's published `public_category_search`. */
const categoryPublicInstalled: CapabilityState = {
  adapterRevision: routineRevisionOf(publicCategorySearchRoutine),
  kind: installedKind,
};

/** Full Search and suggestions read Content through Content's published `published_content_search`. */
const contentPublicationInstalled: CapabilityState = {
  adapterRevision: routineRevisionOf(publishedContentSearchRoutine),
  kind: installedKind,
};

/**
 * What Catalog's search source attests for every storefront scope: each Product row carries the title,
 * description, Brand, Category and Variant Axis texts with the uses Catalog's publication gate decided
 * for them, and a lane indexes or facets a text only under those per-text uses. Descriptive Attribute
 * and single Variant Axis keys name a definition the source does not attest per scope, so they are not
 * granted. Catalog protects no extra identity term per scope; codes are matched by exact code probes.
 */
export const catalogSearchSourceAttestation: CatalogEvidence = {
  grants: [
    ...(['PRODUCT_TITLE', 'PRODUCT_DESCRIPTION', 'BRAND_NAME', 'VARIANT_AXIS_VALUE', 'CATEGORY_TITLE'] as const).map(
      (kind) => ({ key: { kind }, use: 'MATCH' as const }),
    ),
    ...(['CATEGORY', 'BRAND', 'VARIANT_AXES'] as const).map((kind) => ({ key: { kind }, use: 'FACET' as const })),
  ],
  protectedIdentityTerms: [],
  revision: catalogSearchSourceRevision,
};

/**
 * The one place where an adapter is declared installed. A package that delivers an adapter changes
 * its own key here; nothing is discovered at runtime.
 */
export const commerceSearchCapabilityStates: CommerceSearchCapabilityStates = {
  'availability.listing-availability': notInstalled,
  'catalog.category-public': categoryPublicInstalled,
  'catalog.search-source': catalogSearchSourceInstalled,
  'content.publication': contentPublicationInstalled,
  'cursor.keyring': notInstalled,
  'customer.b2b-discovery': b2bDiscoveryInstalled,
  'customer.retail-discovery': retailDiscoveryInstalled,
  'morphology.cs': csMorphology,
  'preview.guest-test-scope': notInstalled,
  'pricing.listing-price': listingPriceInstalled,
  'representation.text': notInstalled,
  'semantic.rerank': notInstalled,
  'semantic.text-embedding': notInstalled,
  'visual.image-embedding': notInstalled,
};

/** A free string with its length in front, so that joined parts cannot be read in two ways. */
const lengthPrefixed = (part: string): string => `${part.length}:${part}`;

const stateParts = (state: CapabilityState): readonly string[] => {
  if (state.kind === notInstalledKind) {
    return [state.kind];
  }
  return state.data === undefined
    ? [state.kind, state.adapterRevision]
    : [state.kind, state.adapterRevision, state.data.version, state.data.coverage];
};

/** The revision identifies every state reported by this specific host. */
export const capabilitiesRevisionOf = (states: CommerceSearchCapabilityStates): string =>
  commerceSearchCapabilityKeys.map((key) => `${key}=${stateParts(states[key]).map(lengthPrefixed).join('')}`).join(';');

export const commerceSearchCapabilitiesRevision = capabilitiesRevisionOf(commerceSearchCapabilityStates);

export interface CommerceSearchCapabilitiesService {
  readonly lexiconBounds: typeof LexiconBoundsSchema.Encoded;
  readonly read: Effect.Effect<CommerceSearchCapabilityStates>;
  readonly revision: string;
  readonly scopeEvidence: (scope: ScopeIdentity) => Option.Option<LocalScopeFacts>;
}

export class CommerceSearchCapabilities extends Context.Service<
  CommerceSearchCapabilities,
  CommerceSearchCapabilitiesService
>()('@app/commerce-search/capabilities/registry/CommerceSearchCapabilities') {}

const describeLanguageTag = Schema.is(SearchLanguageTagSchema);

/**
 * `attestations` are Catalog's statements for single scopes; `sourceAttestation` is what the installed
 * Catalog search source attests for every scope it serves. Without either a scope has no Catalog evidence.
 */
export const commerceSearchCapabilitiesLayer = (
  states: CommerceSearchCapabilityStates,
  attestations: readonly CatalogAttestation[] = [],
  sourceAttestation?: CatalogEvidence,
): Layer.Layer<CommerceSearchCapabilities> =>
  Layer.effect(
    CommerceSearchCapabilities,
    Effect.gen(function* buildCommerceSearchCapabilities() {
      const lexicons = yield* loadCsMorphologyLexicons(CS_LEXICON_DATA_VERSIONS);
      const morphology = states['morphology.cs'];
      const identity =
        morphology.kind === installedKind ? lexicons.lexiconOf(morphology.data.version)?.identity : undefined;
      return {
        lexiconBounds: { maxAlternatives: 8, maxDirections: 512, maxPhraseTokens: 8, maxRules: 128 },
        read: Effect.succeed(states),
        revision: capabilitiesRevisionOf(states),
        scopeEvidence: ({ languageTag, storefrontAppId, tenantId }) => {
          const [language] = languageTag.split('-');
          if (!describeLanguageTag(languageTag) || (language !== 'cs' && language !== 'en')) {
            return Option.none();
          }
          const evidence = attestations.find(
            (entry) =>
              entry.tenantId === tenantId &&
              entry.storefrontAppId === storefrontAppId &&
              entry.languageTag === languageTag,
          );
          const morphologyIdentity = language === 'cs' ? identity : undefined;
          const facts: LocalScopeFacts =
            morphologyIdentity === undefined
              ? { analyzer: { id: 'core.fold-only', version: 'v1' }, profileAnalyzer: { kind: 'none' } }
              : {
                  analyzer: { id: 'core.cs-conservative', version: morphologyIdentity.analyzerVersion },
                  morphologyIdentity,
                  profileAnalyzer: { identity: morphologyIdentity, kind: 'morphology' },
                };
          const catalog = evidence?.catalog ?? sourceAttestation;
          return Option.some(catalog === undefined ? facts : { ...facts, catalog });
        },
      } satisfies CommerceSearchCapabilitiesService;
    }),
  );

export const withGuestPreview = Effect.gen(function* previewRegistry() {
  const service = yield* CommerceSearchCapabilities;
  const states: CommerceSearchCapabilityStates = {
    ...(yield* service.read),
    'preview.guest-test-scope': { adapterRevision: 'commerce.search.guest-preview.v2', kind: installedKind },
  };
  return { ...service, read: Effect.succeed(states), revision: capabilitiesRevisionOf(states) };
});

/** The keyring is installed exactly when the host derived one from its provisioned module credential. */
const cursorKeyringInstalled: CapabilityState = { adapterRevision: CURSOR_KEY_DERIVATION_INFO, kind: installedKind };

/** Static owner evidence lives for the host's lifetime; the gateway credential does not. */
export const CommerceSearchCapabilitiesLive = commerceSearchCapabilitiesLayer(
  commerceSearchCapabilityStates,
  [],
  catalogSearchSourceAttestation,
);

/** Pin cursor use and capability reporting to one credential read, including late delivery and rotation. */
export const commerceSearchRequestContext = Effect.gen(function* commerceSearchRequestContext() {
  const service = yield* CommerceSearchCapabilities;
  const keyring = yield* moduleCursorKeyring;
  const states = {
    ...(yield* service.read),
    'cursor.keyring': Option.isSome(keyring) ? cursorKeyringInstalled : notInstalled,
  };
  const context = Context.make(CommerceSearchCapabilities, {
    ...service,
    read: Effect.succeed(states),
    revision: capabilitiesRevisionOf(states),
  });
  return Option.isSome(keyring) ? Context.add(context, CursorKeyring, keyring.value) : context;
});
