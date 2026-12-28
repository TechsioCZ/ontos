import {
  INITIAL_QUANTITY,
  RenderPurchaseFactsSchema,
  changeQuantity,
  initialSelection,
  openChoice,
  purchaseStatus,
  receive,
  selectVariant,
} from '@app/storefront-foundation/render/view';
import type {
  PurchaseAsk,
  RenderProduct,
  RenderPurchaseFacts,
  SelectionState,
  Transition,
} from '@app/storefront-foundation/render/view';
import { Button } from '@techsio/ui-kit/atoms/button';
import { LinkButton } from '@techsio/ui-kit/atoms/link-button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { AvailabilityStatus } from '@techsio/ui-kit/molecules/availability-status';
import { PriceBlock } from '@techsio/ui-kit/molecules/price-block';
import { Effect, Fiber, Match, Option, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { useRef, useState } from 'react';

import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
import { AddToCart } from './add-to-cart.tsx';
import { AvailabilityView } from './availability-view.tsx';
import { PriceView } from './price-view.tsx';
import type { Labels } from './labels.ts';
import { PURCHASE_MEDIA_TYPE, PURCHASE_QUANTITY_HEADER } from './purchase-media-type.ts';
import { useHydrated } from './use-hydrated.ts';
import { variantOptionsOf } from './variant-axes.ts';
import { VariantOptionsView, inPlace } from './variant-options-view.tsx';

const OK = 200;

const AnswerSchema = Schema.Struct({ purchase: RenderPurchaseFactsSchema });
const decodeAnswer = Schema.decodeUnknownOption(AnswerSchema);

interface ProductViewProps {
  readonly labels: Labels;
  readonly language: string;
  readonly product: RenderProduct;
}

/** The most a browser waits for the facts of one Variant. */
const ASK_TIMEOUT = '10 seconds';

/** The facts of the Variant, or none when the server said it cannot tell (any failure, refusal or outage). */
const askServer = Effect.fn('StorefrontPage.askPurchase')(
  function* ask(product: RenderProduct, purchase: PurchaseAsk) {
    const client = yield* HttpClient.HttpClient;
    const address = new URL(globalThis.location.href);
    address.search = '';
    address.searchParams.set(product.variantParameter, purchase.variantId);
    const response = yield* client.execute(
      HttpClientRequest.get(address.href).pipe(
        HttpClientRequest.setHeader('accept', PURCHASE_MEDIA_TYPE),
        HttpClientRequest.setHeader(PURCHASE_QUANTITY_HEADER, purchase.quantity),
      ),
    );
    if (response.status !== OK || !(response.headers['content-type'] ?? '').startsWith(PURCHASE_MEDIA_TYPE)) {
      return Option.none<RenderPurchaseFacts>();
    }
    return Option.map(decodeAnswer(yield* response.json), ({ purchase: facts }) => facts);
  },
  Effect.timeout(ASK_TIMEOUT),
  Effect.orElseSucceed(() => Option.none<RenderPurchaseFacts>()),
);

const Purchase = ({
  facts,
  labels,
  language,
  unitLabel,
}: Omit<ProductViewProps, 'product'> & {
  readonly facts: RenderPurchaseFacts;
  readonly unitLabel?: string | undefined;
}) => (
  <>
    <PriceView
      labels={labels}
      language={language}
      price={facts.price}
      quantity={facts.quantity}
      unitLabel={unitLabel}
    />
    <AvailabilityView availability={facts.availability} labels={labels} />
  </>
);

/** What the purchase part says, each state in its own words: nothing stands in for another. */
const PurchaseState = ({ labels, language, product, state }: ProductViewProps & { readonly state: SelectionState }) =>
  Match.value(purchaseStatus(state, product.variants)).pipe(
    Match.when('ANSWERED', () =>
      state.facts === undefined ? null : (
        <Purchase
          facts={state.facts}
          labels={labels}
          language={language}
          unitLabel={product.variants.find(({ id }) => id === state.selectedVariantId)?.unitLabel}
        />
      ),
    ),
    Match.when('CANNOT_BE_ASKED', () => <StatusText>{labels.product.cannotBeAsked}</StatusText>),
    Match.when('EMPTY', () => <StatusText>{labels.product.noVariants}</StatusText>),
    Match.when('NO_CHOICE', () => <StatusText>{labels.product.choose}</StatusText>),
    Match.when('PENDING', () => (
      <>
        <PriceBlock pendingLabel={labels.product.pending} state="pending" />
        <AvailabilityStatus pendingLabel={labels.product.pending} status="pending" />
      </>
    )),
    Match.when('UNAVAILABLE', () => <StatusText status="error">{labels.product.unavailable}</StatusText>),
    Match.exhaustive,
  );

/** The selection of a Product page and the one ask in flight: a choice made in place, an ask overtaken is interrupted. */
const useSelection = (product: RenderProduct) => {
  const [state, setState] = useState(() =>
    initialSelection(INITIAL_QUANTITY, product.purchaseScope, product.preselectedVariantId, product.purchase),
  );
  const inFlight = useRef<Fiber.Fiber<unknown, unknown> | undefined>(undefined);

  const apply = (next: Transition) => {
    // Nothing changed, so the ask already in flight is still the one whose answer is wanted.
    if (next.state === state) {
      return;
    }
    setState(next.state);
    if (inFlight.current !== undefined) {
      browserRuntime.runFork(Fiber.interrupt(inFlight.current));
    }
    inFlight.current =
      next.ask === undefined
        ? undefined
        : browserRuntime.runFork(
            Effect.map(askServer(product, next.ask), (facts) =>
              setState((current) => receive(current, next.state.request, Option.getOrUndefined(facts))),
            ),
          );
  };
  return {
    choose: (variantId: string) => apply(selectVariant(state, product.variants, variantId)),
    open: () => apply(openChoice(state, product.variants)),
    order: (quantity: number) => apply(changeQuantity(state, product.variants, String(quantity))),
    state,
  };
};

/** Whole units of the chosen Variant, one step at a time: the price stated is the total the owner gives for them. */
const QuantityStepper = ({
  labels,
  onChange,
  quantity,
  unitLabel,
}: {
  readonly labels: Labels;
  readonly onChange: (quantity: number) => void;
  readonly quantity: number;
  readonly unitLabel?: string | undefined;
}) => (
  <fieldset>
    <legend>{labels.product.quantity.label}</legend>
    <Button
      aria-label={labels.product.quantity.fewer}
      disabled={quantity <= 1}
      onClick={() => onChange(quantity - 1)}
      size="sm"
      type="button"
    >
      −
    </Button>
    <output>
      {quantity} {unitLabel}
    </output>
    <Button aria-label={labels.product.quantity.more} onClick={() => onChange(quantity + 1)} size="sm" type="button">
      +
    </Button>
  </fieldset>
);

/**
 * A variant's own address: the page's, with the Variant named by the deployment's parameter. It is a real link. Without a
 * Variant it is the page's address with none named.
 */
const variantHref = (product: RenderProduct, variantId?: string): string =>
  `?${new URLSearchParams(variantId === undefined ? {} : { [product.variantParameter]: variantId }).toString()}`;

/** Each Variant whole, as one link: the choice of a Product whose Variant Axes do not offer its options one at a time. */
const WholeVariants = ({
  choose,
  labels,
  product,
  selectedVariantId,
}: {
  readonly choose: (variantId: string) => void;
  readonly labels: Labels;
  readonly product: RenderProduct;
  readonly selectedVariantId?: string | undefined;
}) => (
  <nav aria-label={labels.product.variants}>
    <ul>
      {product.variants.map(({ id, label }) => (
        <li key={id}>
          <LinkButton
            appearance={selectedVariantId === id ? 'solid' : 'outline'}
            aria-current={selectedVariantId === id ? 'true' : false}
            href={variantHref(product, id)}
            onClick={(event) => inPlace(event, () => choose(id))}
          >
            {label ?? id}
          </LinkButton>
        </li>
      ))}
    </ul>
  </nav>
);

/** How the Variants of a Product are chosen: an option at a time where its Variant Axes tell them apart, else whole. */
const VariantChoice = ({
  choose,
  labels,
  open,
  product,
  selectedVariantId,
}: {
  readonly choose: (variantId: string) => void;
  readonly labels: Labels;
  readonly open: () => void;
  readonly product: RenderProduct;
  readonly selectedVariantId?: string | undefined;
}) => {
  const options = variantOptionsOf(product);
  return options === undefined ? (
    <WholeVariants choose={choose} labels={labels} product={product} selectedVariantId={selectedVariantId} />
  ) : (
    <VariantOptionsView
      labels={labels}
      onChoose={choose}
      onOpen={open}
      options={options}
      selectedVariantId={selectedVariantId}
      variantHref={(variantId) => variantHref(product, variantId)}
    />
  );
};

/**
 * The Variants of a Product and what is known of the chosen one. They are chosen an option at a time where the Product's
 * Variant Axes tell its listed Variants apart, else whole. Every choice is a link to the page's own address with the
 * Variant it leads to named, so a page that runs no script still lets a visitor choose, and the first HTML already shows
 * the Variant a valid link named, marked as current, with the price and availability the server read for it. With
 * scripts, a choice is made in place: only the facts region changes, the link keeps its focus and the page its place, an
 * ask that was overtaken is interrupted and its answer dropped, and a failed ask says so in its own words and keeps the
 * choice. A quantity is chosen only with scripts, since no address carries one.
 */
export const ProductView = ({ labels, language, product }: ProductViewProps) => {
  const { choose, open, order, state } = useSelection(product);
  const hydrated = useHydrated();
  const selected = product.variants.find(({ id }) => id === state.selectedVariantId);
  return (
    <section>
      {product.variants.length === 0 ? null : (
        <VariantChoice
          choose={choose}
          labels={labels}
          open={open}
          product={product}
          selectedVariantId={state.selectedVariantId}
        />
      )}
      {hydrated && selected?.unitId !== undefined ? (
        <QuantityStepper
          labels={labels}
          onChange={order}
          quantity={Number(state.quantity)}
          unitLabel={selected.unitLabel}
        />
      ) : null}
      <div aria-live="polite">
        <PurchaseState labels={labels} language={language} product={product} state={state} />
      </div>
      {hydrated ? (
        <AddToCart
          choice={
            selected?.unitId === undefined || product.productId === undefined
              ? undefined
              : {
                  amount: state.quantity,
                  productId: product.productId,
                  productName: product.name,
                  unitId: selected.unitId,
                  unitLabel: selected.unitLabel,
                  variantId: selected.id,
                  variantLabel: selected.label,
                }
          }
          labels={labels}
          language={language}
        />
      ) : null}
    </section>
  );
};
