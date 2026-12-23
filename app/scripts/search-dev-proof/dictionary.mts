import { Effect, Option } from 'effect';

import { needOnDev } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import { attempt, note } from './settings.mts';
import type { SettingsInput, SettingsOwner } from './settings.mts';

/*
 * The full Czech dictionary on DEV (#1599), read-only. The capabilities read states the Czech inflection lexicon
 * Search ships in the data's own words: `morphology.cs` installed with its data version and coverage. The reviewed
 * seed lexicon reports coverage `seed`, the full data `full`; usable now means the storefront has an active Search
 * lane. The check requires `full` and usable for the Demo storefront and reports the version as found, so a data
 * refresh does not break it. That the serving lane really matches with the full data is asked by a Guest in the text
 * checks (`runFullDictionaryCheck` in `language.mts`).
 */

const CS_MORPHOLOGY = 'morphology.cs';

interface DictionaryInput extends Pick<SettingsInput, 'storefrontAppId' | 'tenantId'> {
  readonly owner: Pick<SettingsOwner, 'capabilities'>;
}

export const runDictionaryCheck = (input: DictionaryInput) =>
  Effect.gen(function* dictionary() {
    const step = 'dictionary: the full Czech dictionary is installed and usable on the Demo storefront';
    const expected = `${CS_MORPHOLOGY} installed, coverage full and usable for this tenant, storefront and language`;
    const read = yield* attempt(step, expected, input.owner.capabilities);
    if (Option.isNone(read)) {
      return;
    }
    const { installed, scope, usableNow } = read.value;
    const ours =
      scope.tenantId === input.tenantId &&
      scope.storefrontAppId === input.storefrontAppId &&
      scope.languageTag === STOREFRONT_LOCALE;
    const lexicon = installed[CS_MORPHOLOGY];
    const coverage = lexicon.kind === 'installed' ? lexicon.data.coverage : 'not installed';
    const usable = usableNow.capabilities[CS_MORPHOLOGY];
    if (ours && coverage !== 'full') {
      yield* needOnDev('a Commerce Search build serving the full Czech dictionary data (coverage full)');
    }
    yield* note(step, ours && coverage === 'full' && usable ? 'PASS' : 'FAIL', expected, {
      coverage,
      scope: ours ? 'demo storefront' : 'other',
      usable,
      version: lexicon.kind === 'installed' ? lexicon.data.version : 'none',
    });
  });
