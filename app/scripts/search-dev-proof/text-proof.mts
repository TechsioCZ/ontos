import { Effect, Option } from 'effect';
import type { Duration } from 'effect';

import { recordMarker } from '../search-local/seed-data.mts';
import type { StaffSession } from '../search-local/session.mts';
import type { DevProofConfig } from './config.mts';
import { languageSwitches, runLanguageChecks, wordFormProductName } from './language.mts';
import type { LanguageSwitches } from './language.mts';
import { liveLexiconOwner, runLexiconLifecycle } from './lexicon.mts';
import type { LexiconOwner } from './lexicon.mts';
import { runOrderChecks } from './order.mts';
import { check, record } from './report.mts';
import { PRODUCT_NAME } from './seed.mts';
import { openGuestReader } from './storefront.mts';
import { createTextProducts, retireTextProducts, serveTextProducts } from './text-products.mts';
import type { TextProduct, TextProductSpec, TextProductsInput } from './text-products.mts';

/*
 * Text and order on the DEV storefront (#1639, #1640, #1766), after the configuration lifecycle: the run's own three
 * Products are created, activated and published (`Dřevěný stůl <word>`; one titled exactly the order question; one
 * whose SKU is that question), then a Guest proves one typo and one Czech word form, the code-before-title order on
 * every route, and demo-owner saves, activates, observes and retires a Storefront synonym. Every Product the run made
 * ACTIVE is retired again at the end; the Lexicon lifecycle leaves the configuration exactly as it found it.
 */

/** Record ordinals of the text Products: past the main run's (0 to 3 and the renamed Category, 12). */
const ORDINAL = { code: 22, word: 20 } as const;

/** The order question: a word no run marker is within two edits of (`alfa`, `omega`, `nula`, `sopka` words). */
export const orderQuery = (token: string) => `kod${token}`;

export const textProductSpecs = (token: string): readonly TextProductSpec[] => {
  const word = recordMarker(token, ORDINAL.word);
  const code = recordMarker(token, ORDINAL.code);
  const query = orderQuery(token);
  return [
    { key: 'word', name: wordFormProductName(word), servedBy: word },
    { key: 'title', name: query, servedBy: query },
    { key: 'code', name: `${PRODUCT_NAME} ${code}`, servedBy: code, sku: query.toUpperCase() },
  ];
};

export interface TextProofInput {
  readonly actor: Option.Option<StaffSession>;
  readonly config: DevProofConfig;
  readonly runId: string;
  readonly timeout: Duration.Duration;
  readonly token: string;
}

const blocked = (step: string, expected: string) => record(check('storefront', step, 'BLOCKED', { expected }));

/** What the checks share once the run's Products exist: the Guest reader, demo-owner and its Lexicon owner. */
interface TextContext {
  readonly input: TextProofInput;
  readonly owner: LexiconOwner;
  readonly products: TextProductsInput;
  readonly switches: Option.Option<LanguageSwitches>;
}

/** Publishes the created Products and runs the checks each served Product allows; the Lexicon change goes last. */
const runChecks = (context: TextContext, created: readonly TextProduct[]) =>
  Effect.gen(function* checks() {
    const { input, owner, products, switches } = context;
    const { client, read, session } = products;
    const served = created.length === 0 ? new Map<string, TextProduct>() : yield* serveTextProducts(products, created);
    const word = Option.fromUndefinedOr(served.get('word'));
    const pair = Option.all({
      code: Option.fromUndefinedOr(served.get('code')),
      title: Option.fromUndefinedOr(served.get('title')),
    });
    yield* Option.isSome(word)
      ? runLanguageChecks({
          marker: word.value.servedBy,
          productId: word.value.productId,
          read,
          switches,
          timeout: input.timeout,
        })
      : blocked('typo and word form checks', 'the storefront serving the run Product "Dřevěný stůl …"');
    yield* Option.isSome(pair)
      ? runOrderChecks({
          pair: {
            codeProductId: pair.value.code.productId,
            query: orderQuery(input.token),
            titleProductId: pair.value.title.productId,
          },
          read,
          timeout: input.timeout,
        })
      : blocked('order checks', 'the storefront serving the exact-title and the code-matched run Products');
    // Last: the one step that changes the live configuration.
    yield* Option.isSome(word)
      ? runLexiconLifecycle({
          owner,
          principalId: session.principalId,
          read,
          storefrontAppId: client.storefrontAppId,
          target: { marker: word.value.servedBy, productId: word.value.productId },
          tenantId: session.tenantId,
          timeout: input.timeout,
          token: input.token,
        })
      : record(
          check('configuration', 'lexicon: synonym lifecycle', 'BLOCKED', {
            expected: 'the storefront serving the run Product the synonym names',
          }),
        );
  });

export const runTextProof = (input: TextProofInput) =>
  Effect.gen(function* textProof() {
    const expected = 'demo-owner signed in and the Demo Storefront Client with a token';
    if (Option.isNone(input.actor) || Option.isNone(input.config.storefrontClient)) {
      yield* blocked('text and order checks', expected);
      return;
    }
    const client = input.config.storefrontClient.value;
    const guest = yield* openGuestReader(input.config, client);
    if (Option.isNone(guest)) {
      yield* blocked('text and order checks', expected);
      return;
    }
    const session = input.actor.value;
    const products: TextProductsInput = {
      client,
      read: guest.value,
      runId: input.runId,
      session,
      timeout: input.timeout,
    };
    const owner = liveLexiconOwner(session, input.runId, client.storefrontAppId);
    // The switches only decide BLOCKED over a judged answer; an unreadable configuration asks the questions anyway.
    const switches = yield* owner.current.pipe(
      Effect.map((view) => Option.some(languageSwitches(view.options))),
      Effect.orElseSucceed(() => Option.none<LanguageSwitches>()),
    );
    const context: TextContext = { input, owner, products, switches };
    yield* Effect.acquireUseRelease(
      createTextProducts(products, textProductSpecs(input.token)),
      (created) => runChecks(context, created.usable),
      (created) => retireTextProducts(products, created.active),
    );
  });
