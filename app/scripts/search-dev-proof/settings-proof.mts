import { Effect, Option } from 'effect';
import type { Duration } from 'effect';

import type { StaffSession } from '../search-local/session.mts';

import { runDictionaryCheck } from './dictionary.mts';
import { runPinCheck } from './pin.mts';
import { runPreviewCheck } from './preview.mts';
import { liveSettingsOwner, note } from './settings.mts';
import { runSortAndFacetCheck } from './sort-facets.mts';
import type { PinnedConfig } from './storefront.mts';
import { openGuestReader } from './storefront.mts';

/*
 * The settings checks on the Demo storefront, after the configuration lifecycle, as demo-owner and observed through a
 * Guest reader of the run's Storefront Client: preview readiness (read-only), then the default sort and Brand facet,
 * then a Pin. Each change is rolled back and the rollback verified before the next one reads its own baseline.
 */

interface SettingsProofInput {
  readonly actor: Option.Option<StaffSession>;
  readonly config: PinnedConfig;
  /** `--existing-query`: words that find records already in the OntOS Demo tenant. */
  readonly queries: readonly string[];
  readonly runId: string;
  readonly timeout: Duration.Duration;
  readonly token: string;
}

export const runSettingsProof = (input: SettingsProofInput) =>
  Effect.gen(function* settingsProof() {
    const step = 'preview, sort, facet and pin settings';
    const expected = 'demo-owner signed in and the Demo Storefront Client with a token';
    if (Option.isNone(input.actor) || Option.isNone(input.config.storefrontClient)) {
      yield* note(step, 'BLOCKED', expected);
      return;
    }
    const client = input.config.storefrontClient.value;
    const guest = yield* openGuestReader(input.config, client);
    if (Option.isNone(guest)) {
      yield* note(step, 'BLOCKED', expected);
      return;
    }
    const session = input.actor.value;
    const settings = {
      owner: liveSettingsOwner(session, input.runId, client),
      queries: input.queries,
      read: guest.value,
      storefrontAppId: client.storefrontAppId,
      tenantId: session.tenantId,
      timeout: input.timeout,
      token: input.token,
    };
    yield* runPreviewCheck(settings);
    yield* runDictionaryCheck(settings);
    yield* runSortAndFacetCheck(settings);
    yield* runPinCheck(settings);
  });
