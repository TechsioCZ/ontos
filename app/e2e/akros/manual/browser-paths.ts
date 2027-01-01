/**
 * The three guest journeys, from the first page to a review that could be sent, and the removal of what they added.
 * Every step ends when the page shows the result. Nothing sleeps, retries or presses the order button.
 */
import { CZ_MARKET } from '../lib/data.ts';
import { newIdentity } from '../lib/identity.ts';
import type { LineInput } from '../lib/money.ts';
import { netFirstTotals, parseCzk } from '../lib/money.ts';
import type { PathId } from './browser-guard.ts';
import { PICKUP } from './browser-guard.ts';
import type { Emit, StoredLine, Tab } from './browser-page.ts';
import { must, Stop, utc } from './browser-page.ts';

interface Seed {
  family: string;
  id: string;
  sku: string;
}
const TWO = { family: 'kotevni-srouby-do-betonu-an-9003-a4', id: 'item-10912', sku: '10900304120140' };
const MANY = { family: 'vruty-se-zapustnou-hlavou-s-krizovou-drazkou-din-7997-a2', id: 'item-7904' };
const DEEP = { ...MANY, sku: '10799700030016' };
const SWITCHED = { ...MANY, id: 'item-5568', sku: '10799700030020' };
/** M12×85, beyond the first page of its table. */
const LATE = { family: 'srouby-se-sestihrannou-hlavou-din-933-a2', id: 'item-28', sku: '10093300120085' };
const LATE_LIMITS = ['12', '12', '85', '85'];
const VARIANTS = { [TWO.family]: 2, [DEEP.family]: 47, [LATE.family]: 350 };

/** The only goods each journey may put in its cart. */
export const ITEMS: Record<PathId, readonly string[]> = { A: [TWO.id], B: [DEEP.id], C: [LATE.id, TWO.id] };
/** Cart quotes up to the review on the release the plan was written for; a difference is a finding, not a failure. */
const PLANNED_QUOTES: Record<PathId, number> = { A: 4, B: 8, C: 5 };

const SCREWS = '/cs/kategorie/srouby';
const CONCRETE = '/cs/kategorie/srouby-do-betonu';
const product = (family: string) => `/cs/produkt/${family}`;
const direct = ({ family, id }: Seed) => `${product(family)}?variantDetail=${id}`;
const DIALOG = '.sf-variant-detail';
const CART = '[data-sf-cart-items]';
const FILTER = 'form.sf-variant-purchase__filter-bar input[role="spinbutton"]';
const METHODS = 'form:has([data-sf-checkout-methods])';
const BRANCH = '[id*="checkout-pickup-branch"]';

/** What the variant dialog offered, read before anything is added. */
interface Offer {
  seed: Seed;
  netMinor: number;
  tiers: { from: number; netMinor: number }[];
  pieces: number;
  packageQuantity: number | null;
}
interface Line {
  offer: Offer;
  quantity: number;
}

interface Moment {
  at: number;
  marks?: Record<string, number>;
  outcome?: 'shown' | 'missed';
}
/** How long the browser may take to move the focus or to deliver a press that has already ended. */
const REACTION_MS = 1_000;

export class Shopper {
  /** Quick misses that do not stop the journey but fail the run. */
  readonly findings: string[] = [];
  private readonly tab: Tab;
  private readonly path: PathId;
  private readonly emit: Emit;
  startedWithEmptyCart = false;
  private count = 0;
  private docAt: number | undefined;
  private cart: Line[] = [];

  constructor(tab: Tab, path: PathId, emit: Emit) {
    this.tab = tab;
    this.path = path;
    this.emit = emit;
  }

  async run(): Promise<void> {
    if (this.path === 'A') await this.pathA();
    else if (this.path === 'B') await this.pathB();
    else await this.pathC();
    await this.toReview();
  }

  // ---------- measuring ----------

  /** `act` names the moment its result was on the page, and any earlier moments worth knowing. */
  private async step(name: string, act: () => Promise<Moment>): Promise<void> {
    this.count += 1;
    const op = `${this.path}${String(this.count).padStart(2, '0')}-${name}`;
    this.tab.op = op;
    const startedAt = Date.now();
    const since = (at: number) => Math.max(0, Math.round(at - startedAt));
    try {
      const { at, marks = {}, outcome = 'shown' } = await act();
      const vitals = await this.tab.ask(() => window.akrosProbe?.drain() ?? null, null);
      const transition = vitals?.docAt === this.docAt ? 'same-document' : 'new-document';
      this.docAt = vitals?.docAt;
      this.emit({
        type: 'step',
        op,
        at: utc(startedAt),
        end: utc(at),
        ms: since(at),
        marks: Object.fromEntries(Object.entries(marks).map(([mark, time]) => [mark, since(time)])),
        outcome,
        transition,
        ...(vitals && { ...vitals, docAt: utc(vitals.docAt) }),
      });
    } catch (error) {
      const { code, what } = this.tab.failure(error);
      const end = Date.now();
      this.emit({ type: 'step', op, at: utc(startedAt), end: utc(end), ms: since(end), outcome: code, what });
      throw error;
    }
  }

  private find(what: string): void {
    this.findings.push(what);
    this.emit({ type: 'finding', op: this.tab.op, at: utc(Date.now()), what });
  }

  // ---------- pages ----------

  /** Presses the link a shopper sees. A layout that hides it opens the address instead, and the record says so. */
  private async follow(href: string): Promise<void> {
    const link = this.tab.page.locator(`a[href="${href}"]`).filter({ visible: true }).first();
    if ((await link.count()) > 0) return this.tab.press(link);
    this.emit({ type: 'note', op: this.tab.op, at: utc(Date.now()), what: 'no visible link, address opened' });
    return this.tab.goto(href);
  }

  /** A list of cards: every card has its say and some show a price, as in `page-times/clock.ts`. */
  private listed(region: 'home' | 'category', href: string, wanted: string | null = null) {
    return this.tab.see(
      `${region} prices`,
      ({ cards, address, link }) => {
        const probe = window.akrosProbe;
        if (!probe || location.pathname + location.search !== address || !probe.hydrated()) return false;
        const prices = probe.all(`${cards} article`).map((card) => card.querySelector('[data-sf-product-price]'));
        const shown = prices.every((cell) => probe.visible(cell) && cell?.textContent?.trim() !== '');
        if (!shown || !prices.some((cell) => probe.isPrice(cell))) return false;
        if (link !== null && !probe.all(`a[href="${link}"]`).some(probe.visible)) return false;
        return { at: probe.now() };
      },
      {
        address: href,
        cards:
          region === 'home'
            ? '[aria-labelledby="featured-title"]'
            : '[data-testid="category-product-list"]:not([data-pending])',
        link: wanted,
      },
    );
  }

  /** The first price on a product page, and the moment its own controls work. */
  private async shownProduct(family: string) {
    const arg = { address: product(family), total: VARIANTS[family] ?? 0 };
    const [price, control] = await Promise.all([
      this.tab.see(
        'product price',
        ({ address }) => {
          const probe = window.akrosProbe;
          const amounts = '.sf-variant-table__amount, .sf-product-detail__price-row strong';
          return probe && location.pathname === address && probe.all(amounts).some(probe.isPrice) ? probe.now() : false;
        },
        arg,
      ),
      this.tab.see(
        'product controls',
        ({ address, total }) => {
          const probe = window.akrosProbe;
          if (!probe || location.pathname !== address || !probe.hydrated()) return false;
          if (!probe.all('.sf-product-actions__watch:not(:disabled)').some(probe.visible)) return false;
          const count = probe.all('#product-variants .sf-variant-purchase > output')[0]?.textContent ?? '';
          const all = Number(/z\s+([\d\s]+)$/u.exec(count.trim())?.[1]?.replaceAll(/\s/gu, ''));
          return { at: probe.now(), isWhole: all === total };
        },
        arg,
      ),
    ]);
    must(control.isWhole, 'the family has the expected number of variants');
    return { at: control.at, marks: { price } };
  }

  private async openProduct(name: string, family: string): Promise<void> {
    await this.step(name, async () => {
      await this.follow(product(family));
      return this.shownProduct(family);
    });
  }

  private async assertGuest(): Promise<void> {
    await this.tab.see(
      'the shop knows this is a guest',
      () => {
        const marks = window.akrosProbe?.all('[data-sf-header-session]') ?? [];
        return marks.length > 0 && marks.every((mark) => mark.getAttribute('data-sf-header-session') === 'anonymous');
      },
      null,
    );
  }

  private async assertNewGuest(): Promise<void> {
    await this.assertGuest();
    must((await this.tab.lines()).length === 0, 'a new guest has an empty cart');
    this.startedWithEmptyCart = true;
  }

  // ---------- variant dialog ----------

  /** The dialog of exactly this variant: address, code and price, then a buy button that works. */
  private async shownVariant(seed: Seed) {
    const look = ({ id, sku, dialog, needsBuy }: { id: string; sku: string; dialog: string; needsBuy: boolean }) => {
      const probe = window.akrosProbe;
      if (!probe || new URLSearchParams(location.search).get('variantDetail') !== id) return false;
      const code = probe.all(`${dialog} [data-variant-detail-sku]`)[0];
      if (!probe.visible(code) || code?.textContent?.trim() !== sku) return false;
      if (!probe.all(`${dialog} .sf-variant-detail__price strong`).some(probe.isPrice)) return false;
      const buy = `${dialog} .sf-purchase-form button:not(.sf-purchase-form__quantity-trigger):not(:disabled)`;
      return !needsBuy || probe.all(buy).some(probe.visible) ? probe.now() : false;
    };
    const arg = { dialog: DIALOG, id: seed.id, sku: seed.sku };
    const [price, at] = await Promise.all([
      this.tab.see('variant price', look, { ...arg, needsBuy: false }),
      this.tab.see('variant can be bought', look, { ...arg, needsBuy: true }),
    ]);
    return { at, marks: { price } };
  }

  private async assertDialogFocus(): Promise<void> {
    const isInside = await this.tab.poll(
      (dialog) => Boolean(document.activeElement?.closest(dialog)),
      DIALOG,
      REACTION_MS,
    );
    if (!isInside) this.find('focus did not move into the variant dialog');
  }

  private async openVariant(name: string, seed: Seed): Promise<void> {
    await this.step(name, async () => {
      await this.tab.press(this.tab.page.locator(`[data-variant-detail-link="${seed.id}"]`));
      return this.shownVariant(seed);
    });
    await this.assertDialogFocus();
  }

  private async openDirect(name: string, seed: Seed): Promise<void> {
    await this.step(name, async () => {
      await this.tab.goto(direct(seed));
      return this.shownVariant(seed);
    });
  }

  private async closeVariant(seed: Seed): Promise<void> {
    await this.step('close-variant', async () => {
      await this.tab.press(this.tab.page.locator(`${DIALOG}__close`));
      const at = await this.tab.see(
        'the dialog is gone',
        (dialog) => {
          const probe = window.akrosProbe;
          const isOpen = document.querySelector(dialog) !== null || location.search.includes('variantDetail');
          return probe && !isOpen ? probe.now() : false;
        },
        DIALOG,
      );
      return { at };
    });
    const isFocused = await this.tab.poll(
      (id) => {
        const link = document.querySelector(`[data-variant-detail-link="${id}"]`);
        return document.activeElement === (link ?? document.querySelector('#product-variants'));
      },
      seed.id,
      REACTION_MS,
    );
    if (!isFocused) this.find('focus did not return from the variant dialog');
  }

  private async readOffer(seed: Seed): Promise<Offer> {
    const read = await this.tab.ask((dialog) => {
      const text = (selector: string) => document.querySelector(`${dialog} ${selector}`)?.textContent ?? '';
      const value = (selector: string) =>
        (document.querySelector(`${dialog} ${selector}`) as HTMLInputElement | null)?.value ?? '';
      return {
        net: text('.sf-variant-detail__price strong + span'),
        pieces: value('.sf-purchase-form input[role="spinbutton"]'),
        packages: value('.sf-variant-table__order--package input[role="spinbutton"]'),
        pack: text('.sf-variant-table__buy-button--package small'),
        tiers: [...document.querySelectorAll(`${dialog} .sf-price-tiers > div`)].map((tier) => ({
          from: tier.querySelector('dt')?.textContent ?? '',
          net: tier.querySelector('.sf-price-tiers__net')?.textContent ?? '',
        })),
      };
    }, DIALOG);
    must(/\d/u.test(read.net), 'the variant shows a price without VAT');
    // Prices are read in hundredths, so a number of pieces is read the same way and divided.
    const amount = (text: string) => (/\d/u.test(text) ? parseCzk(text) / 100 : 0);
    const pack = amount(read.pack);
    // "(1 000 ks)" is the size of one package; without brackets it is the whole adjusted quantity.
    const packageQuantity = read.pack.trim().startsWith('(') ? pack * amount(read.packages) : pack;
    return {
      seed,
      netMinor: parseCzk(read.net),
      pieces: amount(read.pieces),
      packageQuantity: packageQuantity > 0 ? packageQuantity : null,
      tiers: read.tiers.map(({ from, net }) => ({ from: amount(from), netMinor: parseCzk(net) })),
    };
  }

  /** The net unit price the page promised for a quantity. */
  private static netFor({ netMinor, tiers }: Offer, quantity: number): number {
    const [best] = tiers.filter(({ from }) => from <= quantity).toSorted((left, right) => right.from - left.from);
    return best?.netMinor ?? netMinor;
  }

  private expected() {
    return netFirstTotals(
      this.cart.map(({ offer, quantity }): LineInput => ({
        netUnitMinor: Shopper.netFor(offer, quantity),
        quantity,
        vatRate: CZ_MARKET.vatRate,
      })),
    );
  }

  /** Code, quantity, VAT and price of every line, against what the product pages said. */
  private assertLines(lines: readonly StoredLine[]): void {
    must(lines.length === this.cart.length, 'the cart has exactly the added lines');
    for (const { offer, quantity } of this.cart) {
      const line = lines.find(({ variantId }) => variantId === offer.seed.id);
      must(line !== undefined && line.sku === offer.seed.sku, 'the cart has the chosen variant');
      must(line.quantity === quantity, 'the cart has the chosen quantity');
      must(line.vatRate === CZ_MARKET.vatRate, 'the line has the Czech VAT rate');
      must(line.priceExcludingVatMinor === Shopper.netFor(offer, quantity), 'the line has the price that was shown');
      must(line.stockCount >= quantity, 'the quantity is in stock');
    }
  }

  private async add(name: string, seed: Seed, unit: 'pieces' | 'package'): Promise<Offer> {
    const offer = await this.readOffer(seed);
    const quantity = unit === 'pieces' ? offer.pieces : offer.packageQuantity;
    must(quantity !== null && quantity > 0, `the variant is sold by the ${unit}`);
    const button =
      unit === 'pieces'
        ? `${DIALOG} .sf-purchase-form button:not(.sf-purchase-form__quantity-trigger)`
        : `${DIALOG} .sf-variant-table__buy-button--package`;
    await this.step(name, async () => {
      await this.tab.press(this.tab.page.locator(button));
      const wanted = { id: seed.id, quantity };
      const [stored, notice] = await Promise.all([
        this.tab.see(
          'the cart took the goods',
          (line) => {
            const isIn = window.akrosProbe
              ?.lines()
              .some(({ variantId, quantity: held }) => variantId === line.id && held === line.quantity);
            return isIn ? (window.akrosProbe?.now() ?? false) : false;
          },
          wanted,
        ),
        this.tab.see(
          'the shop confirmed the addition',
          () => {
            const probe = window.akrosProbe;
            return probe?.all('[data-sf-cart-notification]').some(probe.visible) ? probe.now() : false;
          },
          null,
        ),
      ]);
      return { at: Math.max(stored, notice), marks: { stored, notice } };
    });
    this.cart.push({ offer, quantity });
    this.assertLines(await this.tab.lines());
    return offer;
  }

  // ---------- cart ----------

  /** The confirmed total of exactly this cart. While a changed cart is being checked the summary is not `ready`. */
  private async confirmedCart() {
    const wanted = this.cart.map(({ offer, quantity }) => ({ id: offer.seed.id, quantity }));
    const shown = await this.tab.see(
      'the cart total is confirmed',
      (cart) => {
        const probe = window.akrosProbe;
        if (!probe || location.pathname !== '/cs/kosik') return false;
        const lines = probe.lines();
        const isSame =
          lines.length === cart.length &&
          cart.every(({ id, quantity }) => lines.some((line) => line.variantId === id && line.quantity === quantity));
        const states = probe.all('[data-sf-line-state]');
        if (!isSame || states.length !== cart.length) return false;
        if (!states.every((state) => state.getAttribute('data-sf-line-state') === 'verified')) return false;
        const fields = probe.all('[data-sf-cart-line-quantity] input[role="spinbutton"]');
        const summary = document.querySelector('[data-sf-checkout-summary="ready"]');
        const amounts = [...(summary?.querySelectorAll('dl dd') ?? [])];
        const next = '[aria-labelledby="checkout-choice"] button[data-sf-checkout-action]:not(:disabled)';
        if (!probe.visible(amounts.at(-1)) || !probe.all(next).some(probe.visible)) return false;
        const [, , vat, net, total] = amounts.map((amount) => probe.minor(amount.textContent));
        return {
          at: probe.now(),
          count: amounts.length,
          quantities: fields.map((field) => (probe.minor((field as HTMLInputElement).value) ?? 0) / 100),
          net,
          total,
          vat,
        };
      },
      wanted,
    );
    const { goodsNetMinor, goodsVatMinor, goodsGrossMinor } = this.expected();
    must(shown.count === 5, 'the summary has its five amounts');
    must(shown.net === goodsNetMinor, 'the cart shows the right net total');
    must(shown.vat === goodsVatMinor, 'the cart shows the right VAT');
    must(shown.total === goodsGrossMinor, 'the cart shows the right total');
    const sorted = (values: number[]) => values.toSorted((left, right) => left - right).join();
    must(
      sorted(shown.quantities) === sorted(wanted.map(({ quantity }) => quantity)),
      'the cart shows the right quantities',
    );
    return { at: shown.at };
  }

  private async openCart(name: string): Promise<void> {
    await this.step(name, async () => {
      await this.tab.goto('/cs/kosik');
      return this.confirmedCart();
    });
    await this.assertGuest();
    this.assertLines(await this.tab.lines());
  }

  // ---------- journeys ----------

  private async pathA(): Promise<void> {
    await this.step('home', async () => {
      await this.tab.goto('/cs');
      return this.listed('home', '/cs');
    });
    await this.assertNewGuest();
    await this.step('category', async () => {
      await this.follow(SCREWS);
      return this.listed('category', SCREWS);
    });
    const list = async () => this.listed('category', CONCRETE, product(TWO.family));
    await this.step('subcategory', async () => {
      await this.follow(CONCRETE);
      return list();
    });
    await this.openProduct('product-2', TWO.family);
    await this.openVariant('open-2', TWO);
    await this.closeVariant(TWO);
    await this.step('back-to-list', async () => {
      await this.tab.page.goBack({ waitUntil: 'commit' });
      return list();
    });
    await this.openProduct('revisit-2', TWO.family);
    await this.openVariant('reopen-2', TWO);
    await this.add('add', TWO, 'pieces');
  }

  private async pathB(): Promise<void> {
    await this.openDirect('direct-47', DEEP);
    await this.assertNewGuest();
    await this.closeVariant(DEEP);
    await this.openVariant('switch-47', SWITCHED);
    await this.closeVariant(SWITCHED);
    await this.openVariant('switch-back-47', DEEP);
    await this.add('add-package', DEEP, 'package');
    await this.openCart('cart');

    const [line] = this.cart;
    const [stored] = await this.tab.lines();
    must(line !== undefined && stored !== undefined, 'the cart has a line to change');
    await this.step('quantity-step', async () => {
      await this.tab.press(this.tab.page.locator(`${CART} button[aria-label^="Zvýšit množství"]`));
      line.quantity += stored.quantityStep ?? stored.minimumQuantity;
      return this.confirmedCart();
    });
    this.assertLines(await this.tab.lines());
    await this.step('reload-cart', async () => {
      await this.tab.page.reload({ waitUntil: 'commit' });
      return this.confirmedCart();
    });
    await this.step('remove', async () => ({ at: await removeLine(this.tab, 0) }));
    this.cart = [];

    await this.openDirect('direct-47-again', DEEP);
    await this.add('add-package-again', DEEP, 'package');
  }

  private async pathC(): Promise<void> {
    await this.step('home', async () => {
      await this.tab.goto('/cs');
      return this.listed('home', '/cs');
    });
    await this.assertNewGuest();
    await this.step('category', async () => {
      await this.follow(SCREWS);
      return this.listed('category', SCREWS);
    });
    const second = `${SCREWS}?page=2`;
    await this.step('category-page-2', async () => {
      await this.follow(second);
      return this.listed('category', second);
    });
    const other = await this.tab.ask(() => {
      const probe = window.akrosProbe;
      const links = probe?.all('[data-testid="category-product-list"] article a[href^="/cs/produkt/"]') ?? [];
      const hrefs = links.filter((link) => probe?.visible(link)).map((link) => link.getAttribute('href') ?? '');
      return hrefs.find((href) => /^\/cs\/produkt\/[a-z0-9-]+$/u.test(href)) ?? '';
    }, null);
    must(other !== '', 'the second page links a product');
    await this.step('compare-product', async () => {
      await this.follow(other);
      return this.tab.see(
        'the compared product works',
        (address) => {
          const probe = window.akrosProbe;
          const isReady = probe?.all('.sf-product-actions__watch:not(:disabled)').some(probe.visible);
          return probe && isReady && probe.hydrated() && location.pathname === address ? { at: probe.now() } : false;
        },
        other,
      );
    });
    await this.step('back-to-page-2', async () => {
      await this.tab.page.goBack({ waitUntil: 'commit' });
      return this.listed('category', second);
    });
    await this.step('home-again', async () => {
      await this.tab.goto('/cs');
      return this.listed('home', '/cs');
    });
    await this.openProduct('product-350', LATE.family);
    await this.filterAndOpen();
    await this.openWhenSettled();
    const filtered = await this.add('add', LATE, 'pieces');

    await this.openDirect('direct-350', LATE);
    const addressed = await this.readOffer(LATE);
    must(JSON.stringify(addressed) === JSON.stringify(filtered), 'the address shows the same offer as the filter');
    await this.openDirect('direct-2', TWO);
    await this.add('add-second-line', TWO, 'pieces');
  }

  /**
   * Types the limits while the full table may still be on its way, and presses the wanted row in the first moment it is
   * under the pointer. A press that lands on a row just being replaced is a finding: it is never repeated as this step.
   */
  private async filterAndOpen(): Promise<void> {
    const { page } = this.tab;
    const link = `[data-variant-detail-link="${LATE.id}"]`;
    must((await page.locator(link).count()) === 0, 'the wanted variant is beyond the first page');
    await this.step('filter-and-open-at-once', async () => {
      const inputs = page.locator(FILTER);
      for (const [index, limit] of LATE_LIMITS.entries()) await inputs.nth(index).fill(limit);
      const typed = Date.now();
      await this.tab.ask(() => {
        if (window.akrosProbe) window.akrosProbe.clicked = null;
        return null;
      }, null);
      const row = await this.tab.see(
        'the filtered row is under the pointer',
        ({ selector, filter, limits }) => {
          const probe = window.akrosProbe;
          const element = document.querySelector(selector);
          if (!probe || !probe.visible(element) || !element) return false;
          const values = probe.all(filter).map((input) => (input as HTMLInputElement).value);
          if (limits.some((limit, index) => values[index] !== limit)) return false;
          element.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
          const box = element.getBoundingClientRect();
          const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
          return element.contains(document.elementFromPoint(x, y)) ? { at: probe.now(), x, y } : false;
        },
        { filter: FILTER, limits: LATE_LIMITS, selector: link },
      );
      await this.tab.pressAt(row.x, row.y);
      const landed = await this.landed();
      const marks = { typed, row: row.at };
      if (landed !== LATE.id) {
        this.find('the first press after filtering missed the row');
        return { at: Date.now(), marks, outcome: 'missed' };
      }
      const { at, marks: dialog } = await this.shownVariant(LATE);
      return { at, marks: { ...marks, ...dialog } };
    });
    if (new URL(page.url()).searchParams.has('variantDetail')) {
      await this.assertDialogFocus();
      await this.closeVariant(LATE);
    }
  }

  /** Where the last press arrived. A press whose target was taken away in between produces no click at all. */
  private async landed(): Promise<string | null> {
    const click = await this.tab.poll(() => window.akrosProbe?.clicked ?? false, null, REACTION_MS);
    return click?.variant ?? null;
  }

  /** The same press on a row that has stood still for half a second. The wait is part of the time. */
  private async openWhenSettled(): Promise<void> {
    await this.step('open-settled', async () => {
      const row = await this.tab.see(
        'the filtered row stands still',
        ({ selector }) => {
          const probe = window.akrosProbe;
          const node = document.querySelector(selector);
          const isBusy = document.querySelector('.sf-variant-data-table[aria-busy="true"]') !== null;
          if (!probe || !node || isBusy || !probe.visible(node)) return false;
          const box = node.getBoundingClientRect();
          const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
          const { held } = probe;
          if (!held || held.node !== node || held.x !== x || held.y !== y) {
            node.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
            const settled = node.getBoundingClientRect();
            probe.held = {
              node,
              since: probe.now(),
              x: settled.x + settled.width / 2,
              y: settled.y + settled.height / 2,
            };
            return false;
          }
          if (probe.now() - held.since < 500 || !node.contains(document.elementFromPoint(x, y))) return false;
          return { at: probe.now(), x, y };
        },
        { selector: `[data-variant-detail-link="${LATE.id}"]` },
      );
      await this.tab.pressAt(row.x, row.y);
      const { at, marks } = await this.shownVariant(LATE);
      return { at, marks: { settled: row.at, ...marks } };
    });
    await this.assertDialogFocus();
  }

  // ---------- checkout ----------

  /** Ends at a review that could be sent. The order button is looked at, never pressed; the guard has no order call. */
  private async toReview(): Promise<void> {
    const { page } = this.tab;
    const identity = newIdentity();
    await this.openCart('cart-final');
    await this.step('delivery', async () => {
      await this.tab.press(page.locator('[aria-labelledby="checkout-choice"] button[data-sf-checkout-action]'));
      return this.tab.see(
        'delivery and payment can be chosen',
        () => {
          const probe = window.akrosProbe;
          if (!probe || location.pathname !== '/cs/kosik/doprava-platba' || !probe.hydrated()) return false;
          const isOffered = ['delivery', 'payment'].every((kind) =>
            probe.all(`[data-sf-checkout-method="${kind}"]`).some(probe.visible),
          );
          return isOffered && probe.all('[data-sf-checkout-methods-state]').length === 0 ? { at: probe.now() } : false;
        },
        null,
      );
    });

    let branch = '';
    await this.step('pickup-and-cash', async () => {
      for (const [name, value] of [
        ['delivery', PICKUP.deliveryId],
        ['payment', PICKUP.paymentMethodId],
      ] as const) {
        const input = `input[name="${name}"][value="${value}"]`;
        await this.tab.press(page.locator(`label[data-part="item"]:has(${input})`));
        await this.tab.see(
          `${name} is chosen`,
          (selector) => document.querySelector<HTMLInputElement>(selector)?.checked === true,
          input,
        );
      }
      await this.tab.press(page.locator(`[data-part="trigger"]${BRANCH}`));
      const option = page
        .locator(`[data-part="content"]${BRANCH} [data-part="item"]`)
        .filter({ visible: true })
        .first();
      branch = (await option.textContent())?.trim() ?? '';
      await this.tab.press(option);
      return this.tab.see(
        'checkout can continue',
        (form) => {
          const probe = window.akrosProbe;
          const isOpen = probe?.all('[data-part="content"][id*="checkout-pickup-branch"]').some(probe.visible);
          const next = probe?.all(`${form} button[type="submit"]:not(:disabled)`).some(probe.visible);
          const isReady = document.querySelector('[data-sf-checkout-summary="ready"]') !== null;
          return probe && !isOpen && next && isReady ? { at: probe.now() } : false;
        },
        METHODS,
      );
    });
    must(branch !== '', 'a pickup branch is offered');

    const form = 'form[data-sf-checkout-address]';
    await this.step('address', async () => {
      await this.tab.press(page.locator(`${METHODS} button[type="submit"]`));
      return this.tab.see(
        'the address can be filled in',
        (selector) => {
          const probe = window.akrosProbe;
          const isShown = probe?.visible(document.querySelector(`${selector} #checkout-email`));
          return probe && isShown && location.pathname === '/cs/kosik/dodaci-udaje' ? { at: probe.now() } : false;
        },
        form,
      );
    });
    const { billing, email, note } = identity;
    await this.step('address-input', async () => {
      const field = (id: string) => page.locator(`${form} #${id}`);
      await field('checkout-email').fill(email);
      await field('billing-firstName').fill(billing.firstName);
      await field('billing-lastName').fill(billing.lastName);
      await page
        .locator(`${form} :is(input#billing-street, [data-address-field="billing-street"] input:not([type="hidden"]))`)
        .fill(billing.street);
      await page.keyboard.press('Escape');
      await field('billing-city').fill(billing.city);
      await field('billing-postalCode').fill(billing.postalCode);
      await field('billing-phone-input').fill(billing.phone);
      await field('checkout-note').fill(note);
      return { at: Date.now() };
    });
    await this.step('review', async () => {
      await this.tab.press(page.locator(`${form} button[data-sf-checkout-action][type="submit"]`));
      return this.confirmedReview({ branch, email, note });
    });
    await this.assertGuest();
    this.assertLines(await this.tab.lines());
    await this.assertReviewQuote();
    const quotes = [...this.tab.quotes.values()].reduce((sum, count) => sum + count, 0);
    this.emit({
      type: 'review',
      at: utc(Date.now()),
      lines: this.cart.length,
      outcome: 'could be sent',
      quotes,
      plannedQuotes: PLANNED_QUOTES[this.path],
    });
  }

  private async confirmedReview(own: { branch: string; email: string; note: string }) {
    const shown = await this.tab.see(
      'the review is confirmed',
      ({ branch, email, note }) => {
        const probe = window.akrosProbe;
        const review = document.querySelector('form[data-sf-checkout-review]');
        if (!probe || !review || location.pathname !== '/cs/kosik/shrnuti') return false;
        const send = review.querySelector('button[data-sf-checkout-action][type="submit"]:not(:disabled)');
        const list = review.querySelector('section[aria-labelledby="review-title"] > dl');
        if (!probe.visible(send) || !list || list.getAttribute('aria-busy') === 'true') return false;
        const text = (selector: string) => review.querySelector(selector)?.textContent ?? '';
        const values = [...list.querySelectorAll('dd')].map((value) => value.textContent ?? '');
        const all = review.textContent ?? '';
        // Only the verdicts leave the page, not the words.
        return {
          at: probe.now(),
          count: values.length,
          isCash: values[1]?.includes('Platba v prodejně') === true && !/\d/u.test(values[1]),
          isFree: values[0]?.trim() === 'Zdarma',
          isOwn: all.includes(email) && text('section[aria-labelledby="note-review-title"]').includes(note),
          isPickup:
            (list.querySelector('dt')?.textContent ?? '').includes('Osobní odběr') &&
            text('section[aria-labelledby="delivery-review-title"]').includes(branch),
          isTogether: all.includes('Odeslat objednávku najednou'),
          net: probe.minor(values[2]),
          total: probe.minor(values[4]),
          vat: probe.minor(values[3]),
        };
      },
      own,
    );
    const { goodsNetMinor, goodsVatMinor, goodsGrossMinor } = this.expected();
    must(shown.count === 5, 'the review has its five amounts');
    must(shown.isPickup, 'the review shows the chosen pickup branch');
    must(shown.isFree, 'pickup is free');
    must(shown.isCash, 'the review shows cash at the store without a fee');
    must(shown.isTogether, 'the review shows one shipment');
    must(shown.isOwn, 'the review shows the test contact and the do-not-fulfil note');
    must(shown.net === goodsNetMinor, 'the review shows the right net total');
    must(shown.vat === goodsVatMinor, 'the review shows the right VAT');
    must(shown.total === goodsGrossMinor, 'the review shows the right total');
    return { at: shown.at };
  }

  /** The shop's own verdict behind the review: this cart, pickup and cash, and the same amounts. */
  private async assertReviewQuote(): Promise<void> {
    const { asked, answer } = (await this.tab.lastQuote()) as {
      asked: { deliveryId?: string; paymentMethodId?: string };
      answer: {
        canCheckout?: boolean;
        priceChanged?: boolean;
        cart?: { lines?: StoredLine[] };
        totals?: Record<string, number | null> | null;
      };
    };
    const { goodsNetMinor, goodsVatMinor, goodsGrossMinor } = this.expected();
    must(
      asked.deliveryId === PICKUP.deliveryId && asked.paymentMethodId === PICKUP.paymentMethodId,
      'the last quote was for pickup and cash',
    );
    must(answer.canCheckout === true && answer.priceChanged === false, 'the shop would accept the cart');
    this.assertLines(answer.cart?.lines ?? []);
    const { totals } = answer;
    must(
      totals?.netMinor === goodsNetMinor &&
        totals.totalVatMinor === goodsVatMinor &&
        totals.totalMinor === goodsGrossMinor &&
        totals.shippingMinor === 0 &&
        (totals.paymentMinor ?? 0) === 0,
      'the shop confirmed the same amounts',
    );
  }
}

/** Removes the first line of the open cart page and waits until exactly `left` remain, stored and shown. */
async function removeLine(tab: Tab, left: number): Promise<number> {
  await tab.press(tab.page.locator(`${CART} tbody button[aria-label^="Odebrat "]`).first());
  return tab.see(
    'the line is gone',
    (count) => {
      const probe = window.akrosProbe;
      if (!probe || probe.lines().length !== count) return false;
      return probe.all('[data-sf-cart-line-quantity]').length === count ? probe.now() : false;
    },
    left,
  );
}

/** Empties the cart line by line, and only if every line in it is one this journey may have added. */
export async function emptyCart(tab: Tab, items: readonly string[]): Promise<number> {
  const open = async () => {
    await tab.goto('/cs/kosik');
    await tab.see(
      'the cart page knows this is a guest',
      () => {
        const probe = window.akrosProbe;
        const marks = probe?.all('[data-sf-header-session]') ?? [];
        const isGuest = marks.every((mark) => mark.getAttribute('data-sf-header-session') === 'anonymous');
        return probe !== undefined && probe.hydrated() && marks.length > 0 && isGuest;
      },
      null,
    );
    return tab.lines();
  };
  const lines = await open();
  if (!lines.every(({ variantId }) => variantId !== undefined && items.includes(variantId)))
    throw new Stop('check', 'the cart holds only goods of this journey');
  for (let left = lines.length - 1; left >= 0; left -= 1) await removeLine(tab, left);
  must((await open()).length === 0, 'the cart is empty after a reload');
  return lines.length;
}
