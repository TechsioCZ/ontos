import type { OperationalScope } from '@app/core-runtime';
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
  readonly capabilitiesRevision: string;
  readonly generation: number;
  readonly lexicon: readonly LexiconRule[];
  readonly merchandising: ValidatedMerchandisingRuleSet;
}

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

export const readEffectiveConfiguration = Effect.fn('CommerceSearch.readEffectiveConfiguration')(
  function* readEffectiveConfiguration(
    { configurationGeneration, guest }: DiscoveryContext,
    repository: QueryConfigurationReads,
    scope: OperationalScope,
    defaults: BusinessDefaultsCatalog = productionDefaults,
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
    if (cached !== undefined) {
      return cached;
    }
    const active =
      generation === 0
        ? undefined
        : yield* repository.loadActive().pipe(Effect.map(Option.getOrUndefined), Effect.catch(unavailable));
    if (generation !== 0 && active?.generation !== generation) {
      return yield* unavailable();
    }
    const revisionId = active?.revisionId ?? defaults.currentVersion;
    const revision =
      active === undefined ? undefined : yield* repository.loadRevision(revisionId).pipe(Effect.catch(unavailable));
    const businessDefaults = defaults.documents.get(revision?.businessDefaultsVersion ?? defaults.currentVersion);
    if (businessDefaults === undefined) {
      return yield* unavailable();
    }
    const sections =
      active === undefined
        ? { lexicon: emptySection, merchandising: emptySection, options: emptySection }
        : yield* repository.loadSections(revisionId).pipe(Effect.catch(unavailable));
    const ruleIds = sections.lexicon.layers.flatMap(({ changes }) =>
      changes.map((change) => ('rule' in change ? change.rule.ruleId : change.ruleId)),
    );
    const retirements =
      ruleIds.length === 0 ? [] : yield* repository.loadRetirements(ruleIds).pipe(Effect.catch(unavailable));
    // READ COMMITTED can observe a retirement from a newer activation; never cache a mixed generation.
    if (
      active !== undefined &&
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
    const configuration = { ...policy, ...sectionsResolved, capabilitiesRevision, generation };
    yield* Ref.update(cache, (current) => {
      const next = new Map([...current, [key, configuration]]);
      const oldest = next.keys().next();
      if (next.size > cacheLimit && oldest.done !== true) {
        next.delete(oldest.value);
      }
      return next;
    });
    return configuration;
  },
);
