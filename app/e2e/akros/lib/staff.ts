/**
 * Read-only OntOS back office (staff) helpers: sign in, read one stored order, open its detail page and read what it
 * shows. Never changes an order, product or customer.
 *
 * Data reads run inside the staff page (same origin, session cookie): the page asks the shell for an audience-scoped
 * assertion and calls the module read API with it. The password and the assertion never leave the page.
 */
import type { Locator, Screen } from '@e2e-dev/core';
import type { Browser } from '@e2e-dev/web';
import { expect } from 'e2e';
import { required, staffEmail, staffUrl } from './env.ts';
import { parseCzk } from './money.ts';

export interface StaffCtx {
  browser: Browser;
  screen: Screen;
}

export interface StoredOrderLine {
  sku?: string;
  quantity: number;
  /** NET unit price (orders are stored NET_FIRST). */
  unitPriceMinor: number;
  vatRate: number;
}

export interface StoredOrder {
  id: string;
  number: string;
  pricesIncludeVat?: boolean;
  contact?: { name?: string; email?: string; phone?: string };
  billingAddress?: Record<string, unknown>;
  billingCompany?: { name?: string; ico?: string; dic?: string };
  deliveryAddress?: Record<string, unknown>;
  deliveryRecipient?: Record<string, unknown>;
  shipping?: { method?: string; priceMinor?: number };
  payment?: { method?: string };
  note?: string;
  lines: StoredOrderLine[];
  totalMinor: number;
  totalVatMinor: number;
}

export interface PartyBlock {
  fields: Record<string, string>;
  header: string;
}

export interface OrderDetailUi {
  heading: string;
  /** term → definition of the detail outside the two party blocks (Zákazník, Doprava, Platba, Poznámka, totals…). */
  fields: Record<string, string>;
  /** "Fakturační údaje": E-mail, Firma, IČO, DIČ, Adresa, Telefon. */
  billing: PartyBlock | null;
  /** "Doručovací údaje": same shape; the header says "Shodná s fakturační adresou" when delivery = billing. */
  delivery: PartyBlock | null;
  lines: { name: string; quantity: number; code: string | null }[];
  totals: { netMinor: number | null; vatMinor: number | null; totalMinor: number | null };
}

interface DetailRaw {
  heading: string;
  pairs: string[][];
  lines: string[][];
  parties: { billing?: PartyBlock; delivery?: PartyBlock };
}

type ReadArgs = { audience: string; path: string; body: unknown; correlation: string };
type ReadResult = { status: number; text: string };

export class Staff {
  private signedIn = false;

  constructor(private readonly ctx: StaffCtx) {}

  /** Signs in through the same-origin sign-in route and opens the staff home. */
  async signIn(): Promise<void> {
    const url = staffUrl();
    await this.ctx.browser.goto(`${url}/cs/login`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const status = (await this.ctx.browser.evaluate(
      async (credentials: { email: string; password: string }) => {
        const response = await fetch('/shell-super-app-api/auth/sign-in', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(credentials),
        });
        return response.status;
      },
      { email: staffEmail(), password: required('AKROS_STAFF_PASSWORD') },
    )) as number;
    expect(status, 'staff sign-in status').toBe(200);
    await this.ctx.browser.goto(`${url}/cs`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await this.ctx.screen.getByRole('main').waitFor({ timeout: 30_000 });
    this.signedIn = true;
  }

  /** One module read through the shell gateway, executed inside the staff page. */
  private async read<T>(audience: string, path: string, body: unknown): Promise<T> {
    if (!this.signedIn) throw new Error('Staff.signIn() first');
    const args: ReadArgs = { audience, path, body, correlation: `akros-e2e:${audience}` };
    const result = (await this.ctx.browser.evaluate(async (a: ReadArgs): Promise<ReadResult> => {
      const composition = (await (await fetch('/shell-super-app-api/shell/composition')).json()) as {
        compositionRevision: string;
      };
      const revision = composition.compositionRevision;
      const gateway = await fetch('/shell-super-app-api/auth/gateway-contexts', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ontos-composition-revision': revision },
        body: JSON.stringify({ audiences: [a.audience], compositionRevision: revision }),
      });
      if (gateway.status !== 200) return { status: gateway.status, text: `gateway-contexts ${gateway.status}` };
      const assertions = (
        (await gateway.json()) as { assertions: { audience: string; apiBaseUrl: string; token: string }[] }
      ).assertions;
      const assertion = assertions.find((candidate) => candidate.audience === a.audience);
      if (!assertion) return { status: 403, text: `no assertion for ${a.audience}` };
      const response = await fetch(`${assertion.apiBaseUrl}${a.path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${assertion.token}`,
          'x-ontos-composition-revision': revision,
          'x-correlation-id': a.correlation,
        },
        body: JSON.stringify(a.body),
      });
      return { status: response.status, text: await response.text() };
    }, args as never)) as ReadResult;
    if (result.status !== 200)
      throw new Error(`staff read ${audience}${path} answered ${result.status}: ${result.text.slice(0, 300)}`);
    return JSON.parse(result.text) as T;
  }

  /** Exactly one stored order, found by its number (OBJ-YYYY-NNNN, matched exactly). */
  async readOrder(orderNumber: string): Promise<StoredOrder> {
    const view = { limit: 0, ordersLimit: 10, orderSearch: orderNumber };
    const result = await this.read<{ orders?: StoredOrder[] }>('merchandise', '/reads/records', { view });
    const hits = (result.orders ?? []).filter((order) => order.number === orderNumber);
    expect(hits, `stored orders numbered ${orderNumber}`).toHaveLength(1);
    return hits[0] as StoredOrder;
  }

  /** Opens the order list, finds the order by its number, opens its detail and returns what the page shows. */
  async openOrderInUi(orderNumber: string): Promise<OrderDetailUi> {
    const { browser, screen } = this.ctx;
    await browser.goto(`${staffUrl()}/cs/prodej/objednavky`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const main = screen.getByRole('main');
    const search = main.getByRole('searchbox', 'Hledat');
    await search.waitFor({ timeout: 30_000 });
    const row = main.getByRole('row').filter({ hasText: orderNumber });
    await this.searchOrderList(search, row, orderNumber);
    await row.getByRole('cell').filter({ hasText: orderNumber }).first().click();
    await main.getByRole('heading', `Objednávka ${orderNumber}`, { level: 1 }).waitFor({ timeout: 30_000 });
    const raw = await this.readDetail();
    return {
      heading: raw.heading,
      fields: Object.fromEntries(raw.pairs) as Record<string, string>,
      billing: raw.parties.billing ?? null,
      delivery: raw.parties.delivery ?? null,
      lines: raw.lines.map((cells) => ({
        name: cells[0] ?? '',
        code: (cells[0] ?? '').match(/·\s*(\S+)\s*$/u)?.[1] ?? null,
        quantity: Number((cells[1] ?? '').replace(/[^\d,.-]/gu, '').replace(',', '.')),
      })),
      totals: this.totalsOf(Object.fromEntries(raw.pairs) as Record<string, string>),
    };
  }

  private totalsOf(fields: Record<string, string>): OrderDetailUi['totals'] {
    const money = (term: string) =>
      fields[term] !== undefined && /\d/u.test(fields[term]) ? parseCzk(fields[term]) : null;
    return { netMinor: money('Celkem bez DPH'), vatMinor: money('DPH'), totalMinor: money('Celkem s DPH') };
  }

  /** Types the order number into the list search and waits (by condition) until its row is rendered once. */
  private async searchOrderList(search: Locator, row: Locator, orderNumber: string): Promise<void> {
    await search.fill(orderNumber);
    await expect(row, `order list row for ${orderNumber}`).toHaveCount(1, { timeout: 30_000 });
  }

  /** Waits (by condition) until the detail page holds its lines and totals, then reads it. */
  private async readDetail(): Promise<DetailRaw> {
    const read = async (): Promise<DetailRaw | null> =>
      (await this.ctx.browser.evaluate(() => {
        const main = document.querySelector('main');
        if (!main) return null;
        const h1 = main.querySelector('h1');
        // The two party blocks ("Fakturační údaje", "Doručovací údaje") each hold their own dt map.
        const parties: Record<string, { fields: Record<string, string>; header: string }> = {};
        const partyTerms = new Set<Element>();
        for (const heading of main.querySelectorAll('section h3')) {
          const title = (heading.textContent ?? '').trim();
          if (!/Fakturační údaje|Doručovací údaje/u.test(title)) continue;
          const section = heading.closest('section');
          if (!section) continue;
          const fields: Record<string, string> = {};
          for (const term of section.querySelectorAll('dt')) {
            fields[(term.textContent ?? '').trim()] = (term.nextElementSibling?.textContent ?? '')
              .replace(/\s+/gu, ' ')
              .trim();
            partyTerms.add(term);
          }
          parties[title.startsWith('Fakturační') ? 'billing' : 'delivery'] = {
            fields,
            header: (heading.parentElement?.textContent ?? '').replace(/\s+/gu, ' ').trim(),
          };
        }
        const pairs = [...main.querySelectorAll('dt')]
          .filter((term) => !partyTerms.has(term))
          .map((term) => [
            (term.textContent ?? '').trim(),
            (term.nextElementSibling?.textContent ?? '').replace(/\s+/gu, ' ').trim(),
          ]);
        const table = [...main.querySelectorAll('table')].find((candidate) =>
          /Cena\/j/u.test(candidate.textContent ?? ''),
        );
        const lines = table
          ? [...table.querySelectorAll('tbody tr')].map((tr) =>
              [...tr.querySelectorAll('td')].map((td) =>
                ((td as HTMLElement).innerText ?? '').replace(/\s+/gu, ' ').trim(),
              ),
            )
          : [];
        return { heading: (h1?.textContent ?? '').trim(), pairs, lines, parties };
      })) as DetailRaw | null;
    await expect
      .poll(
        async () => {
          const detail = await read();
          return detail !== null && detail.lines.length > 0 && detail.pairs.some(([term]) => term === 'Celkem s DPH');
        },
        { timeout: 30_000, message: 'order detail shows lines and totals' },
      )
      .toBe(true);
    const detail = await read();
    if (detail === null) throw new Error('order detail vanished after it was shown');
    return detail;
  }
}
