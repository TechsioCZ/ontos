import { Effect, Match, Schema } from 'effect';

import { SaveSearchConfigurationDraftResultSchema } from '../../../shared/actions/save-search-configuration-draft.ts';
import type { LexiconChangesSchema, LexiconSectionSchema } from '../../../shared/configuration/lexicon.ts';
import type { MerchandisingRulesSchema } from '../../../shared/configuration/merchandising.ts';
import { optionsLayerKey } from '../../../shared/configuration/policy.ts';
import type { ConfigurationTarget, OptionsLayer } from '../../../shared/configuration/policy.ts';
import type {
  ValidationProblemCodeSchema,
  ValidationWarningCodeSchema,
} from '../../../shared/configuration/validation-codes.ts';
import type { ConfigurationSections, makeConfigurationRepository } from '../persistence/configuration-persistence.ts';

import { BusinessDefaultsCatalog } from '../policy/defaults.ts';
import type { ReadinessBasis } from './contracts.ts';
import { ConfigurationPersistenceUnavailable, InvalidConfigurationWrite, StaleDraft } from './errors.ts';

const TENANT = 'TENANT';
const STOREFRONT = 'STOREFRONT';
const DEFAULTS_ADOPTION = 'DEFAULTS_ADOPTION';
const MAX_CONFIGURATION_COUNTER = 2_147_483_647;
const decodeDraftResult = Schema.decodeUnknownEffect(SaveSearchConfigurationDraftResultSchema, {
  onExcessProperty: 'error',
});

type LexiconSection = typeof LexiconSectionSchema.Type;
type MerchandisingRules = typeof MerchandisingRulesSchema.Type;
/** The repository bound to the production codecs of `makeConfigurationCommands`. */
export type ConfigurationCommandRecords = ReturnType<
  typeof makeConfigurationRepository<
    LexiconSection,
    MerchandisingRules,
    ReadinessBasis,
    typeof ValidationProblemCodeSchema.Type,
    typeof ValidationWarningCodeSchema.Type
  >
>;
export type ConfigurationCommandSections = ConfigurationSections<LexiconSection, MerchandisingRules>;
type LayerAddress = Parameters<typeof optionsLayerKey>[0];

export type SectionEdit =
  | { readonly options: readonly OptionsLayer[]; readonly section: 'OPTIONS' }
  | { readonly changes: typeof LexiconChangesSchema.Type; readonly section: 'LEXICON' }
  | { readonly rules: MerchandisingRules; readonly section: 'MERCHANDISING' }
  | { readonly section: typeof DEFAULTS_ADOPTION; readonly version: string };

export interface SaveSectionDraftInput {
  readonly actionInvocationId: string;
  readonly edit: SectionEdit;
  readonly expectedDraftVersion: number;
  readonly target: ConfigurationTarget;
}

const emptySections: ConfigurationCommandSections = {
  lexicon: { layers: [], schemaVersion: 1 },
  merchandising: { layers: [], schemaVersion: 1 },
  options: { layers: [], schemaVersion: 1 },
};

/** A layer belongs to the target that edits it; locale layers belong to their Tenant or Storefront. */
export const isTargetLayer = (layer: LayerAddress, target: ConfigurationTarget): boolean =>
  'storefrontAppId' in layer
    ? target.kind === STOREFRONT && layer.storefrontAppId === target.storefrontAppId
    : target.kind === TENANT;

const withoutAddress = <Layer extends LayerAddress>(layers: readonly Layer[], target: ConfigurationTarget) =>
  layers.filter((layer) => optionsLayerKey(layer) !== optionsLayerKey(target));

/** Replace the target's part of the edited section and copy everything else. */
const applyEdit = (
  sections: ConfigurationCommandSections,
  edit: SectionEdit,
  target: ConfigurationTarget,
): ConfigurationCommandSections =>
  Match.value(edit).pipe(
    Match.discriminatorsExhaustive('section')({
      DEFAULTS_ADOPTION: () => sections,
      LEXICON: ({ changes }) => {
        const edited = changes.length === 0 ? [] : [{ ...target, changes }];
        const layers = [...withoutAddress(sections.lexicon.layers, target), ...edited];
        return { ...sections, lexicon: { ...sections.lexicon, layers } };
      },
      MERCHANDISING: ({ rules }) => {
        const edited = rules.length === 0 ? [] : [{ ...target, rules }];
        const layers = [...withoutAddress(sections.merchandising.layers, target), ...edited];
        return { ...sections, merchandising: { ...sections.merchandising, layers } };
      },
      OPTIONS: ({ options }) => {
        const kept = sections.options.layers.filter((layer) => !isTargetLayer(layer, target));
        return { ...sections, options: { ...sections.options, layers: [...kept, ...options] } };
      },
    }),
  );

/** The base is the immutable revision the client edited, so a replay rebuilds the same candidate. */
const loadBase = Effect.fnUntraced(function* loadBase(
  records: ConfigurationCommandRecords,
  expectedDraftVersion: number,
) {
  if (expectedDraftVersion === 0) {
    return { businessDefaultsVersion: (yield* records.loadHead()).initialDefaultsVersion, sections: emptySections };
  }
  const [base] = yield* records.listRevisions(
    1,
    expectedDraftVersion === MAX_CONFIGURATION_COUNTER ? undefined : expectedDraftVersion + 1,
  );
  if (base?.revisionNumber !== expectedDraftVersion) {
    const { draftVersion } = yield* records.loadHead();
    return yield* new StaleDraft({ current: draftVersion, expected: expectedDraftVersion });
  }
  return {
    businessDefaultsVersion: base.businessDefaultsVersion,
    sections: yield* records.loadSections(base.revisionId),
  };
});

const saveEditedDraft = Effect.fn('CommerceSearch.saveSectionDraft')(function* saveEditedDraft(
  records: ConfigurationCommandRecords,
  { actionInvocationId, edit, expectedDraftVersion, target }: SaveSectionDraftInput,
) {
  const base = yield* loadBase(records, expectedDraftVersion);
  if (
    edit.section === DEFAULTS_ADOPTION &&
    (edit.version !== BusinessDefaultsCatalog.currentVersion || edit.version === base.businessDefaultsVersion)
  ) {
    return yield* new InvalidConfigurationWrite({ reason: 'Adoption requires a newer supported defaults version' });
  }
  const row = yield* records.saveDraft({
    actionInvocationId,
    businessDefaultsVersion: edit.section === DEFAULTS_ADOPTION ? edit.version : base.businessDefaultsVersion,
    editedSection: edit.section,
    editedTarget: target,
    expectedDraftVersion,
    sections: applyEdit(base.sections, edit, target),
  });
  return yield* decodeDraftResult({ draftVersion: row.revisionNumber, revisionId: row.revisionId }).pipe(
    Effect.mapError((cause) => new ConfigurationPersistenceUnavailable({ cause })),
  );
});

/** Save one section edit of one target as the next draft revision; replay and CAS stay in the records. */
export const saveSectionDraft = (records: ConfigurationCommandRecords, input: SaveSectionDraftInput) =>
  saveEditedDraft(records, input);
