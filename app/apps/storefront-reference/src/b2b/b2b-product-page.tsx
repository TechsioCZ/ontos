import type { RenderAvailabilityFact } from '@app/storefront-foundation/render/view';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { PriceBlock } from '@techsio/ui-kit/molecules/price-block';
import { Effect, Fiber } from 'effect';
import { useEffect, useState } from 'react';

import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
import { SessionBar } from '../session/session-bar.tsx';
import { AddToCart } from '../storefront/add-to-cart.tsx';
import { amountOf } from '../storefront/amount.ts';
import { AvailabilityView } from '../storefront/availability-view.tsx';
import { labelsOf } from '../storefront/labels.ts';
import type { Labels } from '../storefront/labels.ts';
import { loadB2bProduct } from './b2b-product-client.ts';
import type { B2bProductLoad } from './b2b-product-client.ts';
import type { B2bPriceWire, B2bProductWire } from './b2b-wire.ts';

/**
 * The B2B product page of the reference application, at `/b2b/product/<Product UUID>` (E29 #1998, #2004). It is a
 * visit-by-id page: it is not an address the address authority decided, so it is never indexed or in a sitemap, and
 * #2244's URL contract (a public product path per Host and language) does not cover it. It reads only its own backend,
 * which makes the three B2B reads and nothing else.
 *
 * The price it shows is the PUBLIC price of the offer, labelled so. It is not a price for the buyer: no Price Group,
 * contract or buyer price exists in the Storefront API (an open product-owner question), and the Cart shows the
 * buyer's amounts in its own display mode (NET, "without VAT").
 */

const forQuantity = (words: Labels['b2bProduct']['price'], quantity: string, unitLabel?: string): string =>
  unitLabel === undefined
    ? words.forQuantityOnly.replace('{quantity}', () => quantity)
    : words.forQuantity.replace('{quantity}', () => quantity).replace('{unit}', () => unitLabel);

const PublicPrice = ({
  labels,
  language,
  price,
  quantity,
  unitLabel,
}: {
  readonly labels: Labels;
  readonly language: string;
  readonly price: B2bPriceWire | undefined;
  readonly quantity: string;
  readonly unitLabel?: string | undefined;
}) => {
  const words = labels.b2bProduct.price;
  if (price === undefined) {
    return <StatusText status="error">{words.notRead}</StatusText>;
  }
  if (price.kind === 'NO_AMOUNT') {
    return <PriceBlock label={words.noAmount} state="on-request" />;
  }
  const withTax = price.taxInclusive;
  return (
    <PriceBlock
      amountLabel={
        withTax === undefined
          ? amountOf(language, price.amount, price.currencyCode)
          : amountOf(language, withTax.amount, withTax.currencyCode)
      }
      state="known"
      taxLabel={withTax === undefined ? words.beforeTax : words.withTax}
      unitLabel={forQuantity(words, quantity, unitLabel)}
    />
  );
};

const availabilityOf = (wire: B2bProductWire): RenderAvailabilityFact =>
  wire.selected?.availability === undefined
    ? { kind: 'NOT_READ', reason: 'OUTAGE' }
    : { kind: wire.selected.availability };

const FoundProduct = ({
  labels,
  language,
  onChoose,
  wire,
}: {
  readonly labels: Labels;
  readonly language: string;
  readonly onChoose: (variantId: string) => void;
  readonly wire: B2bProductWire;
}) => {
  const { product, selected } = wire;
  const variant = product.variants.find(({ id }) => id === selected?.variantId);
  return (
    <section>
      <h1>{product.name ?? product.productId}</h1>
      {product.description === undefined ? null : <p>{product.description}</p>}
      {product.variants.length === 0 ? (
        <StatusText>{labels.product.noVariants}</StatusText>
      ) : (
        <nav aria-label={labels.product.variants}>
          <ul>
            {product.variants.map(({ id, label }) => (
              <li key={id}>
                <Button aria-pressed={selected?.variantId === id} onClick={() => onChoose(id)} size="sm" type="button">
                  {label ?? id}
                </Button>
              </li>
            ))}
          </ul>
        </nav>
      )}
      {selected === undefined ? null : (
        <div aria-live="polite">
          <PublicPrice
            labels={labels}
            language={language}
            price={selected.price}
            quantity={selected.quantity}
            unitLabel={variant?.unitLabel}
          />
          <StatusText>{labels.b2bProduct.publicPriceNote}</StatusText>
          <AvailabilityView availability={availabilityOf(wire)} labels={labels} />
        </div>
      )}
      <AddToCart
        choice={
          selected === undefined
            ? undefined
            : {
                amount: selected.quantity,
                productId: product.productId,
                productName: product.name ?? product.productId,
                unitId: selected.unitId,
                unitLabel: variant?.unitLabel,
                variantId: selected.variantId,
                variantLabel: variant?.label,
              }
        }
        labels={labels}
        language={language}
      />
    </section>
  );
};

const Loaded = ({
  labels,
  language,
  load,
  onChoose,
}: {
  readonly labels: Labels;
  readonly language: string;
  readonly load: B2bProductLoad | undefined;
  readonly onChoose: (variantId: string) => void;
}) => {
  if (load === undefined) {
    return <StatusText>{labels.b2bProduct.loading}</StatusText>;
  }
  if (load.kind === 'NOT_FOUND') {
    return <StatusText>{labels.b2bProduct.notFound}</StatusText>;
  }
  if (load.kind === 'UNAVAILABLE') {
    return <StatusText status="error">{labels.b2bProduct.unavailable}</StatusText>;
  }
  return <FoundProduct labels={labels} language={language} onChoose={onChoose} wire={load.wire} />;
};

export const B2bProductPage = ({ language, productId }: { readonly language: string; readonly productId: string }) => {
  const labels = labelsOf(language);
  const [variantId, setVariantId] = useState<string | undefined>();
  const [load, setLoad] = useState<B2bProductLoad | undefined>();

  useEffect(() => {
    const fiber = browserRuntime.runFork(
      Effect.map(loadB2bProduct(productId, language, variantId), (loaded) => setLoad(loaded)),
    );
    return () => {
      browserRuntime.runFork(Fiber.interrupt(fiber));
    };
  }, [language, productId, variantId]);

  return (
    <>
      <SessionBar language={language} />
      <Loaded labels={labels} language={language} load={load} onChoose={setVariantId} />
    </>
  );
};
