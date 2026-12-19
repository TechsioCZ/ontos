import type { OperationalScope } from '@app/core-runtime';
import {
  compareCoreSearchText,
  coreSearchStableDigest,
  coreSearchStableJson,
} from '@app/core-runtime/search/structured/contracts';
import { Context, Effect, Layer, Option, Ref } from 'effect';
import type { LexiconRule, LexiconSectionSchema } from '../../shared/configuration/lexicon.ts';
import type { MerchandisingRule } from '../../shared/configuration/merchandising.ts';
import type { ConfigurationTarget } from '../../shared/configuration/policy.ts';
import { CommerceSearchCapabilities } from '../capabilities/registry.ts';
import { resolveEffectiveLexicon } from '../configuration/lexicon/rules.ts';
import type { ConfigurationNotFound, ConfigurationPersistenceUnavailable } from '../configuration/lifecycle/errors.ts';
import { validateMerchandising } from '../configuration/merchandising/rules.ts';
import type { ValidatedMerchandisingRuleSet } from '../configuration/merchandising/rules.ts';
import type { makeConfigurationRepository } from '../configuration/persistence/configuration-persistence.ts';
import { BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1 } from '../configuration/policy/defaults.ts';
import { resolveEffectivePolicy } from '../configuration/policy/effective.ts';
import type { EffectivePolicy } from '../configuration/policy/effective.ts';
import type { BusinessDefaults, OptionsSectionSchema } from '../configuration/policy/schema.ts';
import type { DiscoveryContext } from './context.ts';
import { queryUnavailable } from './slice-directory.ts';

interface Sections {
  readonly lexicon: typeof LexiconSectionSchema.Type;
  readonly merchandising: {
    readonly layers: readonly (ConfigurationTarget & { readonly rules: readonly MerchandisingRule[] })[];
  };
  readonly options: typeof OptionsSectionSchema.Type;
}

/** The read-only subset of the owner configuration repository, bound to the current transaction. */
type ConfigurationReadError = ConfigurationNotFound | ConfigurationPersistenceUnavailable;
interface ActiveConfigurationRow {
  readonly generation: number;
  readonly revisionId: string;
}
export interface QueryConfigurationReads {
  readonly loadActive: () => Effect.Effect<Option.Option<ActiveConfigurationRow>, ConfigurationReadError>;
  readonly loadHead: () => Effect.Effect<{ readonly activeGeneration: number }, ConfigurationReadError>;
  readonly loadRetirements: (
    ruleIds: readonly string[],
  ) => Effect.Effect<readonly { readonly ruleId: string }[], ConfigurationReadError>;
  readonly loadRevision: (
    revisionId: string,
  ) => Effect.Effect<{ readonly businessDefaultsVersion: string }, ConfigurationReadError>;
  readonly loadSections: (revisionId: string) => Effect.Effect<Sections, ConfigurationReadError>;
}

export const makeQueryConfigurationReads = (
  owner: Omit<QueryConfigurationReads, 'loadActive'> &
    Pick<ReturnType<typeof makeConfigurationRepository>, 'loadActive'>,
): QueryConfigurationReads => ({
  ...owner,
  loadActive: () => owner.loadActive().pipe(Effect.map(Option.fromNullishOr)),
});

export interface EffectiveSearchConfiguration extends EffectivePolicy {
  /**
   * The stable JSON of everything else in this configuration (its provenance in key order), written once when the
   * configuration is assembled: two configurations of one generation are the same value exactly when their bases are.
   */
  readonly basis: string;
  readonly capabilitiesRevision: string;
  readonly generation: number;
  readonly lexicon: readonly LexiconRule[];
  /** The stable digest of `lexicon`, which cursors bind; written once when the configuration is assembled. */
  readonly lexiconRevision: string;
  readonly merchandising: ValidatedMerchandisingRuleSet;
}

const configurationBasis = ({
  provenance,
  ...rest
}: Omit<EffectiveSearchConfiguration, 'basis' | 'lexiconRevision'>): string =>
  coreSearchStableJson({
    ...rest,
    provenance: [...provenance.entries()].toSorted(([left], [right]) => compareCoreSearchText(left, right)),
  });

const cacheLimit = 256;
export class EffectiveConfigurationCache extends Context.Service<
  EffectiveConfigurationCache,
  Ref.Ref<ReadonlyMap<string, EffectiveSearchConfiguration>>
>()('@app/commerce-search/query/configuration/EffectiveConfigurationCache') {}

export const EffectiveConfigurationCacheLive = Layer.effect(
  EffectiveConfigurationCache,
  Ref.make<ReadonlyMap<string, EffectiveSearchConfiguration>>(new Map()),
);
const emptySection = { layers: [], schemaVersion: 1 } as const;
const cacheKey = (parts: readonly string[]): string => parts.map((part) => `${part.length}:${part}`).join('');

interface BusinessDefaultsCatalog {
  readonly currentVersion: string;
  readonly documents: ReadonlyMap<string, BusinessDefaults>;
}

const productionDefaults: BusinessDefaultsCatalog = {
  currentVersion: BUSINESS_DEFAULTS_VERSION,
  documents: new Map([[BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1]]),
};

export type ConfigurationSelector =
  | { readonly kind: 'active' }
  | { readonly kind: 'revision'; readonly revisionId: string };

const activeSelector: ConfigurationSelector = { kind: 'active' };

const selectRevision = Effect.fnUntraced(function* selectRevision(
  selector: ConfigurationSelector,
  generation: number,
  repository: QueryConfigurationReads,
  unavailable: (cause?: unknown) => ReturnType<typeof queryUnavailable>,
) {
  if (selector.kind === 'revision') {
    return Option.some(selector.revisionId);
  }
  if (generation === 0) {
    return Option.none<string>();
  }
  const active = yield* repository.loadActive().pipe(Effect.map(Option.getOrUndefined), Effect.catch(unavailable));
  if (active?.generation !== generation) {
    return yield* unavailable();
  }
  return Option.some(active.revisionId);
});

export const readEffectiveConfiguration = Effect.fn('CommerceSearch.readEffectiveConfiguration')(
  function* readEffectiveConfiguration(
    { configurationGeneration, guest }: DiscoveryContext,
    repository: QueryConfigurationReads,
    scope: OperationalScope,
    defaults: BusinessDefaultsCatalog = productionDefaults,
    selector: ConfigurationSelector = activeSelector,
  ) {
    const { revision: capabilitiesRevision } = yield* CommerceSearchCapabilities;
    const { languageTag, storefrontAppId, tenantId } = guest;
    const configurationScope = { languageTag, storefrontAppId, tenantId };
    const unavailable = (cause?: unknown) => queryUnavailable(scope, 'QueryProjectionUnavailable', cause);
    const { activeGeneration: generation } = yield* repository.loadHead().pipe(Effect.catch(unavailable));
    if (generation !== configurationGeneration) {
      return yield* unavailable();
    }
    const key = cacheKey([tenantId, String(generation), storefrontAppId, languageTag, capabilitiesRevision]);
    const cache = yield* EffectiveConfigurationCache;
    const cached = (yield* Ref.get(cache)).get(key);
    // A revision selector names the generation's active revision exactly when it names the revision this entry was
    // resolved for: the release recheck asks for the revision the serving lane was read under, and a revision's
    // sections never change once written. Any other revision under the same head is resolved on its own and never
    // stored, so reading a proposal cannot answer the active configuration.
    if (cached !== undefined && (selector.kind === activeSelector.kind || cached.revisionId === selector.revisionId)) {
      return cached;
    }
    const selectedRevision = Option.getOrUndefined(
      yield* selectRevision(selector, generation, repository, unavailable),
    );
    const revisionId = selectedRevision ?? defaults.currentVersion;
    const revision =
      selectedRevision === undefined
        ? undefined
        : yield* repository.loadRevision(revisionId).pipe(Effect.catch(unavailable));
    const businessDefaults = defaults.documents.get(revision?.businessDefaultsVersion ?? defaults.currentVersion);
    if (businessDefaults === undefined) {
      return yield* unavailable();
    }
    const sections =
      selectedRevision === undefined
        ? { lexicon: emptySection, merchandising: emptySection, options: emptySection }
        : yield* repository.loadSections(revisionId).pipe(Effect.catch(unavailable));
    const ruleIds = sections.lexicon.layers.flatMap(({ changes }) =>
      changes.map((change) => ('rule' in change ? change.rule.ruleId : change.ruleId)),
    );
    const retirements =
      ruleIds.length === 0 ? [] : yield* repository.loadRetirements(ruleIds).pipe(Effect.catch(unavailable));
    // READ COMMITTED can observe a retirement from a newer activation; never cache a mixed generation.
    if (
      selectedRevision !== undefined &&
      (yield* repository.loadHead().pipe(Effect.catch(unavailable))).activeGeneration !== generation
    ) {
      return yield* unavailable();
    }
    const rules = sections.merchandising.layers.flatMap((layer) =>
      layer.kind === 'TENANT' || layer.storefrontAppId === storefrontAppId ? layer.rules : [],
    );
    const resolved = yield* Effect.all(
      {
        lexicon: resolveEffectiveLexicon({
          layers: sections.lexicon.layers,
          retiredRuleIds: retirements.map(({ ruleId }) => ruleId),
          scope: configurationScope,
        }),
        merchandising: validateMerchandising({ rules, tenantId }),
        policy: resolveEffectivePolicy({
          businessDefaults,
          revisionId,
          scope: configurationScope,
          section: sections.options,
        }),
      },
      { concurrency: 1 },
    ).pipe(Effect.catch(unavailable));
    const { policy, ...sectionsResolved } = resolved;
    // This serving pipeline executes lexical queries only. A capability declaration cannot prove that
    // this request ran the configured retrieval paths, even for an optional group or a preview.
    if (policy.options.semanticEnabled) {
      return yield* unavailable();
    }
    const assembled = { ...policy, ...sectionsResolved, capabilitiesRevision, generation };
    const configuration: EffectiveSearchConfiguration = {
      ...assembled,
      basis: configurationBasis(assembled),
      lexiconRevision: coreSearchStableDigest(assembled.lexicon),
    };
    if (selector.kind === activeSelector.kind) {
      yield* Ref.update(cache, (current) => {
        const next = new Map([...current, [key, configuration]]);
        const oldest = next.keys().next();
        if (next.size > cacheLimit && oldest.done !== true) {
          next.delete(oldest.value);
        }
        return next;
      });
    }
    return configuration;
  },
);
