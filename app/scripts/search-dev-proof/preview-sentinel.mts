import { Effect, Option, Redacted } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { StorefrontClient } from './config.mts';
import { liveConfigurationOwner } from './configuration.mts';
import type { Exchange } from './http.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import { ownerSession } from './staff.mts';
import type { StaffBrowser } from './staff.mts';
import type { PinnedConfig } from './storefront.mts';
import { askPreview } from './storefront.mts';

/*
 * The Guest preview route's sentinel question (H6, #1709, #1772 I9). demo-owner authorizes a Guest preview of the
 * active storefront revision for exactly this question, and the Storefront Client relays it once through
 * POST /storefront/v1/search-previews. The question so passes the staff authorization, the storefront edge and
 * Search's guest-preview read. Nothing is configured or activated; the receipt is used once and lives 30 seconds.
 */

/** The page the authorization and the relayed question both state. */
const PREVIEW_PAGE = 24;
/** No preview reached the route: the question proves nothing about it, and the retention check reports it BLOCKED. */
const UNASKED: Exchange = { body: '', elapsedMs: 0, status: null };

/** Asks the Guest preview route one question as demo-owner and the Storefront Client; UNASKED when either cannot. */
export const previewSentinelAsk =
  (owner: StaffBrowser, revision: string, client: StorefrontClient, config: PinnedConfig, runId: string) =>
  (question: string, invalid: boolean) =>
    Effect.gen(function* askPreviewSentinel() {
      const search = liveConfigurationOwner(
        yield* ownerSession(owner, revision),
        `${runId}:preview-sentinel`,
        client.storefrontAppId,
      );
      const active = yield* search.current;
      if (!('activationId' in active)) {
        return UNASKED;
      }
      const executionNonce = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
      const receipt = yield* search.authorizePreview(
        {
          executionNonce,
          intent: {
            kind: 'full_search',
            languageTag: STOREFRONT_LOCALE,
            pageSize: PREVIEW_PAGE,
            purpose: 'text',
            query: question.slice(0, 200),
          },
          revisionId: active.revisionId,
          storefrontAppId: client.storefrontAppId,
        },
        client.sellingLegalEntityId,
      );
      const answer = yield* askPreview(config, client, {
        executionNonce,
        limit: PREVIEW_PAGE,
        locale: invalid ? '!' : STOREFRONT_LOCALE,
        query: question,
        receipt: Redacted.value(receipt),
        revisionId: active.revisionId,
      });
      return Option.getOrElse(answer, () => UNASKED);
    }).pipe(Effect.orElseSucceed(() => UNASKED));
