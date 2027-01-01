/**
 * Shopper actions on the AKROS storefront, Czech market (/cs). Every wait is a condition (a locator state, a URL, a
 * polled value) with a timeout and a named failure; nothing sleeps, retries or reloads to hide a glitch.
 *
 * Prefer scoped controls, storefront markers and field ids over translated labels.
 */
import type { Locator, Screen } from '@e2e-dev/core';
import type { Browser, WebApp } from '@e2e-dev/web';
import { expect } from 'e2e';
import type { Address } from './identity.ts';
import { parseCzk } from './money.ts';

export interface ShopCtx {
  app: WebApp;
  screen: Screen;
  browser: Browser;
}

export interface Variant {
  code: string;
  /** The variant label the page uses in its button and input names, e.g. "šroub M 8 x 25,(6hr.cz), DIN 933/A2". */
  label: string;
  grossUnitMinor: number;
  netUnitMinor: number;
  available: boolean;
  /** Pieces the quantity input allows (aria-valuemax): what a shopper can order now. */
  orderableMax: number;
}

export interface StoredCartLine {
  sku: string;
  quantity: number;
  vatRate: number;
  priceExcludingVatMinor: number;
}

export interface Summary {
  goodsMinor: number | null;
  shippingAndPaymentMinor: number | null;
  vatMinor: number | null;
  netMinor: number | null;
  totalMinor: number | null;
}

export interface Recap {
  quantities: number[];
  shippingMinor: number;
  netMinor: number;
  vatMinor: number;
  totalMinor: number;
  note: string | null;
}

const LABELS = {
  home: '/cs',
  cart: '/cs/kosik',
  login: '/cs/prihlaseni',
  registration: '/cs/registrace',
  cartItems: 'Položky objednávky',
} as const;

/** The browser cart of the Czech market, as the storefront keeps it (cart-provider.tsx marketStorageKey). */
const CART_KEY = 'akros-demo-cart-v3:AKROS-CZ';
const SUMMARY = '[aria-labelledby="checkout-summary-title"]';

export class Shop {
  private customer = false;

  constructor(private readonly ctx: ShopCtx) {}

  // ---------- navigation ----------

  /** Opens a path and waits until React owns the page (the header search form carries data-sf-hydrated once it does). */
  async open(path: string): Promise<void> {
    await this.ctx.app.open(path);
    await this.waitHydrated();
  }

  private async waitHydrated(): Promise<void> {
    await expect
      // The header hydrates while React can still hold a second streamed main in a hidden segment.
      // Wait for the swap, without silently choosing the first of two live controls.
      .poll(
        () =>
          this.ctx.browser.evaluate(() => {
            const mains = document.querySelectorAll('main');
            return (
              mains.length === 1 && !mains[0]?.closest('[hidden]') && !!document.querySelector('form[data-sf-hydrated]')
            );
          }),
        {
          timeout: 30_000,
          message: 'one active main and a hydrated storefront header',
        },
      )
      .toBe(true);
  }

  openHome(): Promise<void> {
    return this.open(LABELS.home);
  }

  openCategory(slug: string): Promise<void> {
    return this.open(`/cs/kategorie/${slug}`);
  }

  openProduct(slug: string): Promise<void> {
    return this.open(`/cs/produkt/${slug}`);
  }

  // ---------- catalogue ----------

  listing(kind: 'featured' | 'category'): Locator {
    return this.ctx.browser.locator(
      kind === 'featured' ? '[aria-labelledby="featured-title"]' : '[data-testid="category-product-list"]',
    );
  }

  async cardTitles(region: Locator): Promise<string[]> {
    return (
      await region.getByRole('article').getByRole('heading', { level: 3 }).getByRole('link').allTextContents()
    ).map((title) => title.trim());
  }

  /**
   * Types into the category's filter field: the search box named "Název nebo SKU" in the page's main area (the header
   * search is a combobox). Typing is what a shopper does; the filter answers live, and Enter applies it at once.
   */
  async typeCategoryFilter(text: string): Promise<void> {
    const field = this.ctx.browser.locator('[data-testid="category-search-input"]');
    await field.click();
    await field.fill('');
    await field.pressSequentially(text, { delay: 30 });
    await field.press('Enter');
    await expect
      .poll(() => this.ctx.browser.evaluate(() => new URL(location.href).searchParams.get('q')), {
        timeout: 30_000,
        message: 'the category URL to reflect the submitted filter',
      })
      .toBe(text);
  }

  /** Reads one variant row of the open product page (call BEFORE adding, so expectations use pre-action prices). */
  async readVariant(code: string): Promise<Variant> {
    const row = this.ctx.browser.locator(this.variantSelector(code));
    await expect(row, `variant row ${code}`).toHaveCount(1, { timeout: 25_000 });
    // A discounted variant also shows a struck-through original price; it is not the current gross.
    const price = `${this.variantSelector(code)} .sf-variant-table__amount`;
    const gross = await this.ctx.browser.locator(price).textContent();
    const net = await this.ctx.browser.locator(`${price} + small:not([data-sf-your-price])`).textContent();
    const quantityInput = this.ctx.browser.locator(this.minimumOrder(code)).getByRole('spinbutton');
    const label = (
      await this.ctx.browser.locator(`${this.variantSelector(code)} .sf-variant-table__label`).textContent()
    )?.trim();
    if (!label) throw new Error(`Missing variant label for ${code}`);
    const max = await quantityInput.getAttribute('aria-valuemax');
    if (!gross?.includes('Kč') || !net?.includes('Kč')) throw new Error(`Missing current unit prices for ${code}`);
    return {
      code,
      label,
      grossUnitMinor: parseCzk(gross),
      netUnitMinor: parseCzk(net),
      available: (await row.filter({ has: this.ctx.browser.locator('[data-available="true"]') }).count()) === 1,
      orderableMax: Number(max),
    };
  }

  /** Opens a product with its variant table narrowed to one code, which a long table otherwise has on a later page. */
  openVariant({ slug, code }: { slug: string; code: string }): Promise<void> {
    return this.open(`/cs/produkt/${slug}?variant=${encodeURIComponent(code)}`);
  }

  /** The headline price of a variant row, as shown: retail reads it with VAT, a company's buyer without. */
  async variantPrice(code: string): Promise<{ minor: number; net: boolean; own: boolean }> {
    const row = this.variantSelector(code);
    const text = await this.ctx.browser.locator(`${row} .sf-variant-table__amount`).textContent();
    if (!text?.includes('DPH')) throw new Error(`Missing unit price for ${code}`);
    return {
      minor: parseCzk(text),
      net: text.includes('bez DPH'),
      own: (await this.ctx.browser.locator(`${row} [data-sf-your-price]`).count()) === 1,
    };
  }

  variantStock(code: string): Locator {
    return this.ctx.browser.locator(`${this.variantSelector(code)} .sf-variant-table__stock-cell`);
  }

  private variantSelector(code: string): string {
    return `table[aria-rowcount] tr[aria-rowindex]:has(> td[aria-label="${code}"])`;
  }

  private minimumOrder(code: string): string {
    return `${this.variantSelector(code)}.sf-variant-table__order--minimum`;
  }

  // ---------- cart ----------

  /** Adds `n` loose pieces with the row's buy button and waits until the browser cart holds the new quantity. */
  async addPieces(code: string, n: number): Promise<void> {
    const order = this.minimumOrder(code);
    const before = await this.storedQuantity(code);
    const quantity = this.ctx.browser.locator(order).getByRole('spinbutton');
    const buy = this.ctx.browser.locator(`${order} .sf-variant-table__buy-button`);
    await expect(buy).toBeEnabled({ timeout: 15_000 });
    await quantity.fill(String(n));
    await buy.click();
    await expect
      .poll(() => this.storedQuantity(code), { timeout: 20_000, message: `browser cart quantity of ${code}` })
      .toBe(before + n);
  }

  async storedCart(): Promise<StoredCartLine[]> {
    if (this.customer) {
      return (await this.ctx.browser.evaluate(async () => {
        const response = await fetch('/api/ontos/carts', {
          cache: 'no-store',
          headers: { 'x-akros-market-locale': 'cs' },
        });
        if (!response.ok) throw new Error(`Account carts: ${response.status}`);
        const { collection } = await response.json();
        return (
          collection?.carts.find((entry: { id: string }) => entry.id === collection.activeCartId)?.cart.lines ?? []
        );
      })) as StoredCartLine[];
    }
    return (await this.ctx.browser.evaluate((key: string) => {
      const raw = localStorage.getItem(key);
      return raw === null ? [] : (((JSON.parse(raw) as { lines?: unknown[] }).lines ?? []) as never);
    }, CART_KEY)) as unknown as StoredCartLine[];
  }

  async storedQuantity(code: string): Promise<number> {
    return (await this.storedCart()).filter((line) => line.sku === code).reduce((sum, line) => sum + line.quantity, 0);
  }

  async openCart(): Promise<void> {
    await this.open(LABELS.cart);
    await this.ctx.screen.getByRole('table', LABELS.cartItems).waitFor({ timeout: 25_000 });
  }

  /** Reloads the open page and waits until it is interactive again. */
  async reload(): Promise<void> {
    await this.ctx.browser.reload();
    await this.waitHydrated();
  }

  private cartRow(label: string): Locator {
    return this.ctx.screen
      .getByRole('table', LABELS.cartItems)
      .getByRole('row')
      .filter({ has: this.ctx.screen.getByRole('spinbutton', `Množství: ${label}`) });
  }

  async cartQuantity(label: string): Promise<number> {
    return Number(
      (await this.cartRow(label).getByRole('spinbutton', `Množství: ${label}`).inputValue()).replace(/\s/gu, ''),
    );
  }

  /** Types a quantity into the cart line and commits it (Tab), as a shopper does. */
  async setCartQuantity(label: string, quantity: number): Promise<void> {
    const input = this.cartRow(label).getByRole('spinbutton', `Množství: ${label}`);
    await input.fill(String(quantity));
    await input.press('Tab');
  }

  async increaseCartQuantity(label: string): Promise<void> {
    await this.cartRow(label).getByRole('button', `Zvýšit množství: ${label}`).click();
  }

  async decreaseCartQuantity(label: string): Promise<void> {
    await this.cartRow(label).getByRole('button', `Snížit množství: ${label}`).click();
  }

  /** The cart / checkout summary once OntOS has verified it. */
  async readSummary(): Promise<Summary> {
    const read = async () =>
      (await this.ctx.browser.evaluate((selector: string) => {
        const aside = document.querySelector(selector);
        if (!aside) return null;
        if (aside.getAttribute('data-sf-checkout-summary') !== 'ready') return null;
        const amounts = Array.from(aside.querySelectorAll('dl dd'), (value) => value.textContent?.trim() ?? '');
        if (aside.querySelector('[data-sf-toptrans-estimate]')) {
          // Pending freight is a lower bound, never part of the only visible gross amount (goods).
          const [estimate, vat, net, goods] = amounts;
          if (amounts.length !== 4 || !estimate || !vat || !net || !goods) return null;
          return { goods, shippingAndPayment: '', vat, net, total: goods };
        }
        if (amounts.length !== 5) return null;
        const [goods, shippingAndPayment, vat, net, total] = amounts;
        if (
          goods === undefined ||
          shippingAndPayment === undefined ||
          vat === undefined ||
          net === undefined ||
          total === undefined
        )
          return null;
        return { goods, shippingAndPayment, vat, net, total };
      }, SUMMARY)) as Record<'goods' | 'shippingAndPayment' | 'vat' | 'net' | 'total', string> | null;
    await expect
      .poll(async () => (await read()) !== null, { timeout: 30_000, message: 'the summary to show verified numbers' })
      .toBe(true);
    const amounts = await read();
    if (!amounts) throw new Error('Summary no longer ready');
    const money = (value: string) => (/\d/u.test(value) ? parseCzk(value) : null);
    return {
      goodsMinor: money(amounts.goods),
      shippingAndPaymentMinor: money(amounts.shippingAndPayment),
      vatMinor: money(amounts.vat),
      netMinor: money(amounts.net),
      totalMinor: money(amounts.total),
    };
  }

  /** Waits until the verified summary shows `total` gross (after a change the page recomputes it with OntOS). */
  async expectSummaryTotal(total: number): Promise<void> {
    await expect
      .poll(async () => (await this.readSummary()).totalMinor, {
        timeout: 30_000,
        message: 'the summary total after the change',
      })
      .toBe(total);
  }

  // ---------- checkout ----------

  async startGuestCheckout(): Promise<void> {
    await this.ctx.browser.locator('[aria-labelledby="checkout-choice"] button[data-sf-checkout-action]').click();
    await this.ctx.browser.waitForURL(/\/cs\/kosik\/doprava-platba(?:[/?#]|$)/u, { timeout: 20_000 });
  }

  /** A signed-in customer is not asked about guest checkout. */
  async startAccountCheckout(): Promise<void> {
    await this.ctx.browser.locator('[data-sf-cart-navigation] a[href$="/kosik/doprava-platba"]').click();
    await this.ctx.browser.waitForURL(/\/cs\/kosik\/doprava-platba(?:[/?#]|$)/u, { timeout: 20_000 });
  }

  /** Picks a shipping or payment method by its radio value (PPL, BANK_TRANSFER_ADVANCE, …) and waits until it is selected. */
  async chooseMethod(kind: 'delivery' | 'payment', id: string): Promise<void> {
    const radio = this.ctx.browser.locator(`input[name="${kind}"][value="${id}"]`);
    await radio.waitFor({ state: 'attached', timeout: 30_000 });
    await this.ctx.browser.locator(`label[data-part="item"]:has(input[name="${kind}"][value="${id}"])`).click();
    await expect.poll(() => radio.isChecked(), { timeout: 10_000, message: `${kind} ${id} to be selected` }).toBe(true);
    await this.readSummary();
  }

  /** The price beside a selected, paid method, separate from the summary's combined charge. */
  async selectedMethodPrice(kind: 'delivery' | 'payment', id: string): Promise<number> {
    const price = this.ctx.browser.locator(
      `[data-sf-checkout-method="${kind}"]:has(input[value="${id}"]:checked) [data-sf-checkout-method-price]`,
    );
    await expect(price, `selected ${kind} ${id} price`).toBeVisible();
    return parseCzk((await price.textContent()) ?? '');
  }

  async toAddresses(): Promise<void> {
    const next = this.ctx.browser.locator('form:has([data-sf-checkout-methods]) button[type="submit"]');
    await expect(next, 'the continue button of shipping and payment').toBeEnabled({ timeout: 20_000 });
    await next.click();
    await this.ctx.browser.waitForURL(/\/cs\/kosik\/dodaci-udaje(?:[/?#]|$)/u, { timeout: 20_000 });
    await this.ctx.browser.locator('form[data-sf-checkout-address]').waitFor({ timeout: 20_000 });
  }

  /** Fills contact, company, billing, a different delivery address and the order note. */
  async fillAddresses(input: {
    email: string;
    company: string;
    ico: string;
    dic: string;
    billing: Address;
    delivery: Address;
    note: string;
  }): Promise<void> {
    const field = (id: string) => this.ctx.browser.locator(`form[data-sf-checkout-address] #${id}`);
    await field('checkout-email').fill(input.email);
    await field('checkout-company').fill(input.company);
    await field('checkout-company-id').fill(input.ico);
    await field('checkout-vat-id').fill(input.dic);
    const fillAddress = async (prefix: 'billing' | 'delivery', address: Address) => {
      await field(`${prefix}-firstName`).fill(address.firstName);
      await field(`${prefix}-lastName`).fill(address.lastName);
      const id = `${prefix}-street`;
      await this.ctx.browser
        .locator(`input#${id}, [data-address-field="${id}"] input:not([type="hidden"])`)
        .fill(address.street);
      await this.ctx.browser.keyboard.press('Escape');
      await field(`${prefix}-city`).fill(address.city);
      await field(`${prefix}-postalCode`).fill(address.postalCode);
      await field(`${prefix}-phone-input`).fill(address.phone);
    };
    await fillAddress('billing', input.billing);
    // The checkbox input is visually hidden; its visible label is what a shopper clicks.
    const different = this.ctx.browser.locator('#different-delivery-address');
    if (!(await different.isChecked()))
      await this.ctx.browser.locator('label:has(#different-delivery-address)').click();
    await expect(different).toBeChecked({ timeout: 10_000 });
    await fillAddress('delivery', input.delivery);
    const note = field('checkout-note');
    await note.fill(input.note);
    await expect(note).toHaveValue(input.note);
  }

  async openRecap(): Promise<void> {
    await this.ctx.browser
      .locator('form[data-sf-checkout-address] button[data-sf-checkout-action][type="submit"]')
      .click();
    await this.ctx.browser.waitForURL(/\/cs\/kosik\/shrnuti(?:[/?#]|$)/u, { timeout: 20_000 });
  }

  async toRecap(): Promise<void> {
    await this.openRecap();
    // Symmy exports submitted orders to production ABRA. Wait for the button, never click it.
    await expect(
      this.ctx.browser.locator('form[data-sf-checkout-review] button[data-sf-checkout-action][type="submit"]'),
    ).toBeEnabled({ timeout: 30_000 });
  }

  /** The review step once OntOS has verified its numbers. */
  async readRecap(): Promise<Recap> {
    const read = async () =>
      (await this.ctx.browser.evaluate(() => {
        const review = document.querySelector('[data-sf-checkout-review]');
        const list = review?.querySelector('section[aria-labelledby="review-title"] > dl');
        if (!review || !list || list.getAttribute('aria-busy') === 'true') return null;
        const values = Array.from(list.querySelectorAll('dd'), (value) => value.textContent?.trim() ?? '');
        if (values.length !== 5) return null;
        const [shipping, , net, vat, total] = values;
        if (shipping === undefined || net === undefined || vat === undefined || total === undefined) return null;
        const quantities = [...review.querySelectorAll('[data-sf-cart-line-quantity] input[role="spinbutton"]')].map(
          (input) => (input as HTMLInputElement).value.replace(/\s/gu, ''),
        );
        const note = review.querySelector('section[aria-labelledby="note-review-title"] p');
        return {
          shipping,
          net,
          vat,
          total,
          quantities,
          note: note?.textContent?.trim() ?? null,
        };
      })) as {
        shipping: string;
        net: string;
        vat: string;
        total: string;
        quantities: string[];
        note: string | null;
      } | null;
    await expect
      .poll(
        async () => {
          const raw = await read();
          return (
            raw !== null &&
            [raw.net, raw.vat, raw.total].every((value) => /\d/u.test(value)) &&
            raw.quantities.length > 0
          );
        },
        { timeout: 30_000, message: 'verified recap numbers' },
      )
      .toBe(true);
    const raw = await read();
    if (raw === null) throw new Error('recap vanished after it was shown');
    return {
      quantities: raw.quantities.map(Number),
      shippingMinor: /\d/u.test(raw.shipping) ? parseCzk(raw.shipping) : 0,
      netMinor: parseCzk(raw.net),
      vatMinor: parseCzk(raw.vat),
      totalMinor: parseCzk(raw.total),
      note: raw.note,
    };
  }

  // ---------- accounts ----------

  async register(account: {
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
    password: string;
  }): Promise<void> {
    await this.open(LABELS.registration);
    const field = (id: string) => this.ctx.browser.locator(`#register-${id}`);
    await field('first-name').fill(account.firstName);
    await field('last-name').fill(account.lastName);
    await field('email').fill(account.email);
    await field('phone').fill(account.phone);
    await field('password').fill(account.password);
    await field('password-confirm').fill(account.password);
    await this.ctx.browser.locator('label:has(input[name="privacyConsent"])').click();
    await this.ctx.browser.locator('form:has(#register-email) button[type="submit"]').click();
  }

  /**
   * Submits the sign-in form and returns the answer of POST /api/ontos/account.
   *
   * `transferGuestCart`: wait for the header to recognise the guest before submitting. Start both
   * response clocks at the click so the report separates login from persistence, not page navigation.
   */
  async signIn(
    email: string,
    password: string,
    options: { transferGuestCart?: boolean } = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    await this.open(LABELS.login);
    if (options.transferGuestCart) {
      // A guest's document already says so and asks nobody, so there may be no request to wait for.
      await expect(
        this.ctx.browser.locator('[data-sf-header-login][data-sf-header-session="anonymous"]'),
        'the header to know that the visitor is a guest',
      ).toHaveCount(1, { timeout: 30_000 });
    }
    await this.ctx.browser.locator('#login-email').fill(email);
    await this.ctx.browser.locator('#login-password').fill(password);
    const response = this.ctx.browser.waitForResponse(
      { method: 'POST', url: /\/api\/ontos\/account$/u },
      { timeout: 30_000 },
    );
    const merge = options.transferGuestCart
      ? this.ctx.browser.waitForResponse({ method: 'POST', url: /\/api\/ontos\/carts$/u }, { timeout: 30_000 })
      : undefined;
    const [answer, merged] = await Promise.all([
      response,
      merge,
      this.ctx.browser.locator('form:has(#login-email) button[type="submit"]').click(),
    ]);
    if (merged) expect(merged.status, 'the account acknowledged the guest cart').toBe(200);
    return { status: answer.status, body: JSON.parse(await answer.text()) as Record<string, unknown> };
  }

  /** A company's buyer signs in where everyone does; the account then shows the company without a reload. */
  async signInCompany(email: string, password: string): Promise<void> {
    const { status } = await this.signIn(email, password);
    expect(status, "sign-in of a company's buyer").toBe(200);
    await this.waitForReturningAccount();
    await expect(this.ctx.browser.locator('[data-company-account]')).toBeVisible({ timeout: 30_000 });
  }

  /** Only for the enrolled fixture. Incomplete registrations belong on the enrollment page. */
  async waitForReturningAccount(): Promise<void> {
    const { browser } = this.ctx;
    await browser.waitForURL(/\/cs\/muj-ucet\/?(?:[?#].*)?$/u, { timeout: 30_000 });
    await expect(browser.locator('[data-sf-account-body]')).toBeVisible({ timeout: 30_000 });

    // Creating a session does not prove that Commerce can admit this customer on the next request.
    const account = await browser.evaluate(async () => {
      const response = await fetch('/api/ontos/account', { cache: 'no-store' });
      const body = response.ok ? await response.json() : null;
      return { status: response.status, state: body?.state, hasAccount: Boolean(body?.account?.id) };
    });
    expect(account, 'the verified customer can read the account after sign-in').toEqual({
      status: 200,
      state: 'authenticated',
      hasAccount: true,
    });
    this.customer = true;
  }
}
