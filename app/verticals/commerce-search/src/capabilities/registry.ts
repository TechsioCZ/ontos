import { CS_LEXICON_DATA_VERSIONS } from '@app/core-runtime/search/lexical/morphology/live';
import { Context, Effect, Layer, Schema } from 'effect';

export const commerceSearchCapabilityKeys = [
  'catalog.search-source',
  'catalog.category-public',
  'content.publication',
  'storefront.route',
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
export type CapabilityData = typeof CapabilityDataSchema.Type;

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
  'storefront.route': CapabilityStateSchema,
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

/**
 * The one place where an adapter is declared installed. A package that delivers an adapter changes
 * its own key here; nothing is discovered at runtime.
 */
export const commerceSearchCapabilityStates: CommerceSearchCapabilityStates = {
  'availability.listing-availability': notInstalled,
  'catalog.category-public': notInstalled,
  'catalog.search-source': notInstalled,
  'content.publication': notInstalled,
  'cursor.keyring': notInstalled,
  'customer.b2b-discovery': notInstalled,
  'customer.retail-discovery': notInstalled,
  'morphology.cs': csMorphology,
  'preview.guest-test-scope': notInstalled,
  'pricing.listing-price': notInstalled,
  'representation.text': notInstalled,
  'semantic.rerank': notInstalled,
  'semantic.text-embedding': notInstalled,
  'storefront.route': notInstalled,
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

/** Deterministic identity of a registry content; part of the effective-policy cache key. */
export const capabilitiesRevisionOf = (states: CommerceSearchCapabilityStates): string =>
  commerceSearchCapabilityKeys.map((key) => `${key}=${stateParts(states[key]).map(lengthPrefixed).join('')}`).join(';');

export const commerceSearchCapabilitiesRevision = capabilitiesRevisionOf(commerceSearchCapabilityStates);

export interface CommerceSearchCapabilitiesService {
  readonly read: Effect.Effect<CommerceSearchCapabilityStates>;
  readonly revision: string;
}

export class CommerceSearchCapabilities extends Context.Service<
  CommerceSearchCapabilities,
  CommerceSearchCapabilitiesService
>()('@app/commerce-search/capabilities/registry/CommerceSearchCapabilities') {}

export const commerceSearchCapabilitiesLayer = (
  states: CommerceSearchCapabilityStates,
): Layer.Layer<CommerceSearchCapabilities> =>
  Layer.succeed(CommerceSearchCapabilities, {
    read: Effect.succeed(states),
    revision: capabilitiesRevisionOf(states),
  });

export const CommerceSearchCapabilitiesLive = commerceSearchCapabilitiesLayer(commerceSearchCapabilityStates);
