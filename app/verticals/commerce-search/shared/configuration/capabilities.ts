import { Schema } from 'effect';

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
type CapabilityKey = typeof CapabilityKeySchema.Type;

/**
 * Data shipped with an adapter (for example the Czech inflection lexicon), in the vocabulary of the
 * data itself. `seed` is the reviewed fixture lexicon; acceptance rows that need full coverage are
 * not PASS on it.
 */
const CapabilityDataSchema = Schema.Struct({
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
const DataCapabilityStateSchema = Schema.Union([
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
