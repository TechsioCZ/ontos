/**
 * Shopper actions on the AKROS storefront, Czech market (/cs). Every wait is a condition (a locator state, a URL, a
 * polled value) with a timeout and a named failure; nothing sleeps, retries or reloads to hide a glitch.
 *
 * Locators: roles and accessible names first; the storefront's own `data-sf-*` markers and ids where the page
 * has no role for the thing (the checkout method list, the cart summary); never CSS classes or DOM position.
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
  /** The variant label the page uses in its button and input names, e.g. "M 8 × 25". */
  label: string;
  grossUnitMinor: number;
  netUnitMinor: number;
  availabilityText: string;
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

export interface PlacedOrder {
  status: number;
  orderNumber: string;
  orderId: string;
  totalMinor: number;
  totalVatMinor: number;
}

const LABELS = {
  home: '/cs',
  cart: '/cs/kosik',
  login: '/cs/prihlaseni',
  registration: '/cs/registrace',
  variants: 'Varianty produktu',
  cartItems: 'Položky objednávky',
  guestCheckout: 'Objednat bez registrace',
  addressRegion: 'Dodací údaje',
  toRecap: 'Souhrn objednávky',
  submit: 'Odeslat objednávku',
  summary: { goods: 'Cena celkem', vat: 'DPH', net: 'Celkem bez daně', total: 'Celkem s DPH' },
  recap: { shipping: 'Způsob dopravy – ', net: 'Cena bez DPH', vat: 'DPH', total: 'Celková cena s DPH' },
  noteField: 'Poznámka k objednávce (volitelné)',
  noteTitle: 'Poznámka k objednávce',
  saved: /Objednávka č\. (\S+) byla uložena do OntOS/u,
} as const;

/** The browser cart of the Czech market, as the storefront keeps it (cart-provider.tsx marketStorageKey). */
const CART_KEY = 'akros-demo-cart-v3:AKROS-CZ';
const SUMMARY = '[aria-labelledby="checkout-summary-title"]';

export class Shop {
  private submitted = false;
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
      .poll(() => this.ctx.browser.evaluate(() => document.querySelector('form[data-sf-hydrated]') !== null), {
        timeout: 30_000,
        message: 'the page to hydrate (form[data-sf-hydrated])',
      })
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

  /** The product cards of a listing region ("Doporučujeme" on the home page, "Produkty: …" on a category). */
  listing(name: RegExp): Locator {
    return this.ctx.screen.getByRole('region', name);
  }

  async cardTitles(region: Locator): Promise<string[]> {
    return (await region.getByRole('article').getByRole('heading').allTextContents()).map((title) => title.trim());
  }

  /**
   * Types into the category's filter field: the search box named "Název nebo SKU" in the page's main area (the header
   * search is a combobox). Typing is what a shopper does; the filter answers live, and Enter applies it at once.
   */
  async typeCategoryFilter(text: string): Promise<void> {
    const field = this.ctx.screen.getByRole('main').getByRole('searchbox', { name: 'Název nebo SKU' });
    await field.click();
    await field.fill('');
    await field.pressSequentially(text, { delay: 30 });
    await field.press('Enter');
  }

  /** Reads one variant row of the open product page (call BEFORE adding, so expectations use pre-action prices). */
  async readVariant(code: string): Promise<Variant> {
    const row = this.variantRow(code);
    await expect(row, `variant row ${code}`).toHaveCount(1, { timeout: 25_000 });
    const text = ((await row.textContent()) ?? '').replace(/\s+/gu, ' ');
    const amounts = [...text.matchAll(/\d[\d ]*,\d{2}\s*Kč/gu)].map((match) => parseCzk(match[0]));
    // The loose-pieces input is the row's first spinbutton ("Množství M 8 × 25"); the second counts whole packages.
    const quantityInput = row.getByRole('spinbutton').first();
    const label = ((await quantityInput.getAttribute('aria-label')) ?? '').replace(/^Množství\s+/u, '').trim();
    const max = await quantityInput.getAttribute('aria-valuemax');
    expect(amounts.length, `prices in the variant row ${code}`).toBeGreaterThanOrEqual(2);
    return {
      code,
      label,
      grossUnitMinor: amounts[0] as number,
      netUnitMinor: amounts[1] as number,
      availabilityText: text.slice(text.indexOf(code) + code.length, text.search(/\d[\d ]*,\d{2}\s*Kč/u)).trim(),
      orderableMax: Number(max),
    };
  }

  private variantRow(code: string): Locator {
    return this.ctx.screen
      .getByRole('table', LABELS.variants)
      .getByRole('row')
      .filter({ hasText: `Kód: ${code}` });
  }

  // ---------- cart ----------

  /** Adds `n` loose pieces with the row's buy button and waits until the browser cart holds the new quantity. */
  async addPieces(code: string, n: number): Promise<void> {
    const variant = await this.readVariant(code);
    const row = this.variantRow(code);
    const before = await this.storedQuantity(code);
    const quantity = row.getByRole('spinbutton', `Množství ${variant.label}`);
    const buy = row.getByRole('button', `Koupit ${variant.label}`);
    await expect(buy).toBeEnabled({ timeout: 15_000 });
    await quantity.fill(String(n));
    await buy.click();
    await expect
      .poll(() => this.storedQuantity(code), { timeout: 20_000, message: `browser cart quantity of ${code}` })
      .toBe(before + n);
  }

  async signOut(): Promise<void> {
    const status = await this.ctx.browser.evaluate(
      async () =>
        (
          await fetch('/api/ontos/account', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ operation: 'logout' }),
          })
        ).status,
    );
    expect(status).toBe(200);
    this.customer = false;
    await this.reload();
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

  /** The cart / checkout summary once OntOS has verified it: no "—" placeholder, not busy. */
  async readSummary(): Promise<Summary> {
    const read = async () =>
      (await this.ctx.browser.evaluate((selector: string) => {
        const aside = document.querySelector(selector);
        if (!aside) return null;
        const pairs = [...aside.querySelectorAll('dt')].map((term) => [
          (term.textContent ?? '').trim(),
          (term.nextElementSibling?.textContent ?? '').trim(),
        ]);
        const placeholder = pairs.some(([, value]) => value === '—') || aside.getAttribute('aria-busy') === 'true';
        return placeholder ? null : pairs;
      }, SUMMARY)) as string[][] | null;
    await expect
      .poll(async () => (await read()) !== null, { timeout: 30_000, message: 'the summary to show verified numbers' })
      .toBe(true);
    const pairs = Object.fromEntries((await read()) ?? []) as Record<string, string>;
    const money = (term: string) =>
      pairs[term] !== undefined && /\d/u.test(pairs[term]) ? parseCzk(pairs[term]) : null;
    return {
      goodsMinor: money(LABELS.summary.goods),
      vatMinor: money(LABELS.summary.vat),
      netMinor: money(LABELS.summary.net),
      totalMinor: money(LABELS.summary.total),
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
    await this.ctx.screen.getByRole('button', LABELS.guestCheckout).click();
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

  async toAddresses(): Promise<void> {
    const next = this.ctx.browser.locator('form:has([data-sf-checkout-methods]) button[type="submit"]');
    await expect(next, 'the continue button of shipping and payment').toBeEnabled({ timeout: 20_000 });
    await next.click();
    await this.ctx.browser.waitForURL(/\/cs\/kosik\/dodaci-udaje(?:[/?#]|$)/u, { timeout: 20_000 });
    await this.ctx.screen.getByRole('region', LABELS.addressRegion).waitFor({ timeout: 20_000 });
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
    const form = this.ctx.screen.getByRole('region', LABELS.addressRegion);
    const required = (label: string) => `${label} (povinné)`;
    await form.getByRole('textbox', required('E-mail')).fill(input.email);
    await form.getByRole('textbox', 'Firma (volitelné)').fill(input.company);
    await form.getByRole('textbox', 'IČ (volitelné)').fill(input.ico);
    await form.getByRole('textbox', 'DIČ (volitelné)').fill(input.dic);
    const fillAddress = async (index: number, address: Address) => {
      await form.getByRole('textbox', required('Jméno')).nth(index).fill(address.firstName);
      await form.getByRole('textbox', required('Příjmení')).nth(index).fill(address.lastName);
      // A combobox with address suggestions (CZ) or a plain text box; both sit under the street field's id.
      const id = `${index === 0 ? 'billing' : 'delivery'}-street`;
      await this.ctx.browser.locator(`input#${id}, [data-address-field="${id}"] input`).first().fill(address.street);
      await this.ctx.browser.keyboard.press('Escape');
      await form.getByRole('textbox', required('Město')).nth(index).fill(address.city);
      await form.getByRole('textbox', required('PSČ')).nth(index).fill(address.postalCode);
      await form.getByRole('textbox', required('Telefon')).nth(index).fill(address.phone);
    };
    await fillAddress(0, input.billing);
    // The checkbox input is visually hidden; its visible label is what a shopper clicks.
    const different = form.getByRole('checkbox', 'Zboží chci doručit na jinou adresu než fakturační');
    if (!(await different.isChecked()))
      await form.getByText('Zboží chci doručit na jinou adresu než fakturační').click();
    await expect(different).toBeChecked({ timeout: 10_000 });
    await form.getByRole('textbox', required('Jméno')).nth(1).waitFor({ timeout: 10_000 });
    await fillAddress(1, input.delivery);
    const note = form.getByRole('textbox', LABELS.noteField);
    await note.fill(input.note);
    await expect(note).toHaveValue(input.note);
  }

  async toRecap(): Promise<void> {
    await this.ctx.screen.getByRole('button', LABELS.toRecap).last().click();
    await this.ctx.browser.waitForURL(/\/cs\/kosik\/shrnuti(?:[/?#]|$)/u, { timeout: 20_000 });
    await this.ctx.screen.getByRole('button', LABELS.submit).waitFor({ timeout: 20_000 });
  }

  /** The review step once OntOS has verified its numbers. */
  async readRecap(): Promise<Recap> {
    const read = async () =>
      (await this.ctx.browser.evaluate(
        (labels: { shipping: string; net: string; vat: string; total: string; noteTitle: string }) => {
          const review = document.querySelector('[data-sf-checkout-review]');
          if (!review) return null;
          const list = review.querySelector('dl');
          if (list?.getAttribute('aria-busy') === 'true') return null;
          const pairs = [...review.querySelectorAll('dl dt')].map((term) => [
            (term.firstElementChild?.textContent ?? term.textContent ?? '').replace(/\s+/gu, ' ').trim(),
            (term.nextElementSibling?.textContent ?? '').replace(/\s+/gu, ' ').trim(),
          ]);
          const find = (label: string, prefix = false) =>
            pairs.find(([term]) => (prefix ? term?.startsWith(label) : term === label))?.[1] ?? '';
          const quantities = [...review.querySelectorAll('table tbody tr input')].map((input) =>
            (input as HTMLInputElement).value.replace(/[\s  ]/gu, ''),
          );
          const noteHeading = [...review.querySelectorAll('h2')].find(
            (heading) => heading.textContent?.trim() === labels.noteTitle,
          );
          return {
            shipping: find(labels.shipping, true),
            net: find(labels.net),
            vat: find(labels.vat),
            total: find(labels.total),
            quantities,
            note: noteHeading ? (noteHeading.closest('section')?.querySelector('p')?.textContent ?? '').trim() : null,
          };
        },
        { ...LABELS.recap, noteTitle: LABELS.noteTitle },
      )) as {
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

  /** Clicks "Odeslat objednávku" once per Shop and returns the parsed POST /api/ontos/orders answer. Never retries. */
  async submitOrder(): Promise<PlacedOrder> {
    if (this.submitted)
      throw new Error('submitOrder was already called for this Shop; a second click could place a second order');
    this.submitted = true;
    const response = this.ctx.browser.waitForResponse(
      { method: 'POST', url: /\/api\/ontos\/orders$/u },
      { timeout: 60_000 },
    );
    await this.ctx.screen.getByRole('button', LABELS.submit).click();
    const answer = await response;
    const body = JSON.parse(await answer.text()) as Record<string, unknown>;
    return {
      status: answer.status,
      orderNumber: String(body.orderNumber ?? ''),
      orderId: String(body.orderId ?? ''),
      totalMinor: Number(body.totalMinor),
      totalVatMinor: Number(body.totalVatMinor),
    };
  }

  /** The confirmation page of a guest order: the order number in its heading and the note block. */
  async readConfirmation(): Promise<{ orderNumber: string; note: string | null }> {
    await this.ctx.browser.waitForURL(/\/cs\/potvrzeni-objednavky(?:[/?#]|$)/u, { timeout: 30_000 });
    const heading = this.ctx.screen.getByRole('main').getByRole('heading', LABELS.saved, { level: 1 });
    await heading.waitFor({ timeout: 30_000 });
    const orderNumber = ((await heading.textContent()) ?? '').match(LABELS.saved)?.[1] ?? '';
    const note = (await this.ctx.browser.evaluate((title: string) => {
      const noteHeading = [...document.querySelectorAll('main h2')].find(
        (candidate) => candidate.textContent?.trim() === title,
      );
      return noteHeading ? (noteHeading.closest('section')?.querySelector('p')?.textContent ?? '').trim() : null;
    }, LABELS.noteTitle)) as string | null;
    return { orderNumber, note };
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
    const form = this.ctx.screen.getByRole('main');
    await form.getByRole('textbox', /^Jméno/u).fill(account.firstName);
    await form.getByRole('textbox', /^Příjmení/u).fill(account.lastName);
    await form.getByRole('textbox', /^E-mailová adresa/u).fill(account.email);
    await form.getByRole('textbox', /^Telefonní číslo/u).fill(account.phone);
    await form.getByLabel(/^Heslo/u).fill(account.password);
    await form.getByLabel(/^Potvrzení hesla/u).fill(account.password);
    await form
      .getByText(/^Souhlasím s obchodními podmínkami/u)
      .first()
      .click();
    await form.getByRole('button', 'Vytvořit účet').click();
  }

  /**
   * Submits the sign-in form and returns the answer of POST /api/ontos/account.
   *
   * `afterHeaderRead`: submit only once the header has read who is here (GET /api/ontos/account). A sign-in keeps the
   * guest's cart only from a browser the header has recognised as a guest's, so a test of that must not click before
   * the read answers. A build that predates the guest-cart fix (STABLE release E) never makes it; the wait then fails
   * naming it, which is the same verdict for that build: it does not keep the guest's cart.
   */
  async signIn(
    email: string,
    password: string,
    options: { afterHeaderRead?: boolean } = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    await this.open(LABELS.login);
    if (options.afterHeaderRead) {
      // The page's own resource timing lists the header's read once it has answered.
      await expect
        .poll(
          () =>
            this.ctx.browser.evaluate(() =>
              performance
                .getEntriesByType('resource')
                .some(
                  (entry) =>
                    new URL(entry.name).pathname === '/api/ontos/account' &&
                    (entry as PerformanceResourceTiming).responseEnd > 0,
                ),
            ),
          { timeout: 30_000, message: "the header's read of who is signed in (GET /api/ontos/account)" },
        )
        .toBe(true);
    }
    const main = this.ctx.screen.getByRole('main');
    await main.getByLabel(/^Přihlašovací e-mail/u).fill(email);
    await main.getByLabel(/^Heslo/u).fill(password);
    const response = this.ctx.browser.waitForResponse(
      { method: 'POST', url: /\/api\/ontos\/account$/u },
      { timeout: 30_000 },
    );
    await main.getByRole('button', 'Přihlásit se').click();
    const answer = await response;
    return { status: answer.status, body: JSON.parse(await answer.text()) as Record<string, unknown> };
  }

  /**
   * After an accepted sign-in: waits until the form has finished with the browser's carts (it leaves the sign-in page
   * as its last step), so nothing below runs against a half-finished sign-in.
   */
  async waitForSignInDone(): Promise<void> {
    await this.ctx.browser.waitForURL(/^(?!.*\/cs\/prihlaseni(?:[/?#]|$))/u, { timeout: 30_000 });
    this.customer = true;
  }
}
