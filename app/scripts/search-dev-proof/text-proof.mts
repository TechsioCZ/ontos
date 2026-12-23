import { Effect, Option, Scope } from 'effect';
import type { Duration } from 'effect';

import { recordMarker } from '../search-local/seed-data.mts';
import type { StaffSession } from '../search-local/session.mts';
import { isolationPeer } from './config.mts';
import { languageSwitches, runFullDictionaryCheck, runLanguageChecks, wordFormProductName } from './language.mts';
import type { LanguageSwitches } from './language.mts';
import { liveLexiconOwner, runLexiconLifecycle } from './lexicon.mts';
import type { LexiconOwner } from './lexicon.mts';
import { runOrderChecks } from './order.mts';
import { runRelevance, tierSpecs } from './relevance.mts';
import { check, record } from './report.mts';
import { PRODUCT_NAME } from './seed.mts';
import type { PinnedConfig } from './storefront.mts';
import { openGuestReader } from './storefront.mts';
import { createTextProducts, retireTextProducts, serveTextProducts } from './text-products.mts';
import type { TextProduct, TextProductSpec, TextProductsInput } from './text-products.mts';

/*
 * Text and order on the DEV storefront (#1639, #1640, #1766): the run's own Products are created, activated and
 * published (`Dřevěný stůl <word>`; one titled exactly the order question; one whose SKU is that question). With the
 * measuring stages a Guest proves one typo and one Czech word form and the code-before-title order on every route;
 * later, with the settings stages, demo-owner saves, activates, observes and retires a Storefront synonym, leaving the
 * configuration exactly as it found it. Every Product the run made ACTIVE is retired when the caller's scope closes.
 */

/** Record ordinals of the text Products: past the main run's (0 to 3 and the renamed Category, 12). */
const ORDINAL = { code: 22, tier: 24, word: 20 } as const;

/** The order question: a word no run marker is within two edits of (`alfa`, `omega`, `nula`, `sopka` words). */
export const orderQuery = (token: string) => `kod${token}`;

export const rankWord = (token: string) => `poradi${token}`;
export const priorityWord = (token: string) => `priorita${token}`;
export const textProductSpecs = (token: string): readonly TextProductSpec[] => {
  const word = recordMarker(token, ORDINAL.word);
  const code = recordMarker(token, ORDINAL.code);
  const query = orderQuery(token);
  return [
    {
      key: 'word',
      name: `${wordFormProductName(word)} barracuda ${priorityWord(token)}`,
      rankWord: rankWord(token),
      servedBy: word,
    },
    ...tierSpecs(query, recordMarker(token, ORDINAL.tier)),
    { key: 'title', name: query, servedBy: query },
    {
      key: 'code',
      name: `${PRODUCT_NAME} ${code} ${rankWord(token)} prioxita${token}`,
      servedBy: code,
      sku: query.toUpperCase(),
    },
  ];
};

export interface TextProofInput {
  readonly actor: Option.Option<StaffSession>;
  readonly config: PinnedConfig;
  /**
   * Where the Products' Assortment rules are removed: the proof scope, after the index drills, so the G6 recovery's
   * retired text Product is absent only because Catalog retired it, never because its rule is already gone.
   */
  readonly publications: Scope.Scope;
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

/** The run's text Products the listing serves, by key, while the scope they were opened in lasts. */
export interface TextRun {
  readonly context: TextContext;
  readonly served: ReadonlyMap<string, TextProduct>;
}

/**
 * Creates, activates and publishes the run's text Products in the caller's scope; closing it retires every Product
 * the run made ACTIVE, whatever happened. None, recorded BLOCKED, without demo-owner or a Guest token.
 */
export const openTextProducts = (input: TextProofInput) =>
  Effect.gen(function* openText() {
    const expected = 'demo-owner signed in and the Demo Storefront Client with a token';
    if (Option.isNone(input.actor) || Option.isNone(input.config.storefrontClient)) {
      yield* blocked('text and order checks', expected);
      return Option.none<TextRun>();
    }
    const client = input.config.storefrontClient.value;
    const guest = yield* openGuestReader(input.config, client);
    if (Option.isNone(guest)) {
      yield* blocked('text and order checks', expected);
      return Option.none<TextRun>();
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
    const created = yield* Effect.acquireRelease(createTextProducts(products, textProductSpecs(input.token)), (made) =>
      retireTextProducts(products, made.owned),
    );
    const served =
      created.usable.length === 0
        ? new Map<string, TextProduct>()
        : yield* serveTextProducts(products, created.usable).pipe(Scope.provide(input.publications));
    return Option.some<TextRun>({ context: { input, owner, products, switches }, served });
  });

/** A Guest's typo, word form and code-before-title order on the served text Products: they measure live answers. */
export const runTextChecks = (run: Option.Option<TextRun>) =>
  Effect.gen(function* textChecks() {
    if (Option.isNone(run)) {
      return;
    }
    const { context, served } = run.value;
    const { input, products, switches } = context;
    const word = Option.fromUndefinedOr(served.get('word'));
    const pair = Option.all({
      code: Option.fromUndefinedOr(served.get('code')),
      title: Option.fromUndefinedOr(served.get('title')),
    });
    yield* Option.isSome(word)
      ? runLanguageChecks({
          marker: word.value.servedBy,
          productId: word.value.productId,
          read: products.read,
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
          read: products.read,
          timeout: input.timeout,
        })
      : blocked('order checks', 'the storefront serving the exact-title and the code-matched run Products');
    yield* runRelevance({
      query: orderQuery(input.token),
      read: products.read,
      served,
      switches,
      timeout: input.timeout,
    });
    const code = Option.fromUndefinedOr(served.get('code'));
    yield* Option.isSome(code)
      ? runFullDictionaryCheck({
          marker: code.value.servedBy,
          productId: code.value.productId,
          read: products.read,
          switches,
          timeout: input.timeout,
        })
      : blocked('full dictionary check', `the storefront serving the run Product "${PRODUCT_NAME} …"`);
  });

/** demo-owner's Storefront synonym lifecycle on the served word Product: it changes the configuration and restores it. */
export const runSynonymLifecycle = (run: Option.Option<TextRun>) =>
  Effect.gen(function* synonymLifecycle() {
    if (Option.isNone(run)) {
      return;
    }
    const { context, served } = run.value;
    const { input, owner, products } = context;
    const { client, read, session } = products;
    const word = Option.fromUndefinedOr(served.get('word'));
    const code = served.get('code');
    const peer = isolationPeer(input.config, client, 'storefront');
    const other = Option.isSome(peer)
      ? Option.getOrUndefined(yield* openGuestReader(input.config, peer.value))
      : undefined;
    yield* Option.isSome(word)
      ? runLexiconLifecycle({
          ladder: { query: orderQuery(input.token), served },
          other,
          overrideTarget: code ? { marker: code.servedBy, productId: code.productId } : undefined,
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
