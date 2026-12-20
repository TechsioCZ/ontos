import { CATALOG } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';

// Keep the actual exported bytes in this browser session, not a shared download directory.
declare global {
  interface Window {
    cartDownload?: Promise<File>;
  }
}

const chooseFile = async () => {
  const input = document.querySelector<HTMLInputElement>('[data-sf-cart-import] input[type=file]');
  if (!input || !window.cartDownload) throw new Error('Missing file input or download');
  const transfer = new DataTransfer();
  transfer.items.add(await window.cartDownload);
  input.files = transfer.files;
  return input.dispatchEvent(new Event('change', { bubbles: true }));
};

for (const format of ['CSV', 'XLSX']) {
  test(
    `${format} restores two exported cart lines in an empty cart`,
    { tags: ['akros-next'] },
    async ({ shop, browser, screen }) => {
      const lines = [
        { sku: CATALOG.product.variantCode, quantity: 3 },
        { sku: '10093300020008', quantity: 7 },
      ];
      await shop.openProduct(CATALOG.product.slug);
      const labels: string[] = [];
      for (const line of lines) {
        labels.push((await shop.readVariant(line.sku)).label);
        await shop.addPieces(line.sku, line.quantity);
      }
      await shop.openCart();
      // The storefront revokes its object URL immediately after the anchor click.
      await browser.evaluate(() => {
        const isAnchor = (target: EventTarget | null): target is HTMLAnchorElement =>
          target !== null && 'tagName' in target && target.tagName === 'A';
        document.addEventListener(
          'click',
          (event) => {
            const link = event.target;
            if (isAnchor(link) && link.download && link.href.startsWith('blob:')) {
              window.cartDownload = fetch(link.href)
                .then((response) => response.blob())
                .then((blob) => new File([blob], link.download, { type: blob.type }));
            }
          },
          true,
        );
        return null;
      });
      await screen.getByRole('button', `Stáhnout košík (${format})`).click();
      await expect
        .poll(() => browser.evaluate(async () => (await window.cartDownload)?.name ?? null))
        .toBe(`košík.${format.toLowerCase()}`);
      for (const label of labels) await screen.getByRole('button', `Odebrat ${label}`).click();
      await expect.poll(() => shop.storedCart()).toEqual([]);
      await screen.getByRole('button', 'Importovat ze souboru').click();
      await browser.locator('[data-sf-cart-import]').waitFor();
      await browser.evaluate(chooseFile);
      await screen.getByRole('button', 'Přidat platné řádky (2)').click();
      await expect
        .poll(async () =>
          (await shop.storedCart())
            .map(({ sku, quantity }) => ({ sku, quantity }))
            .sort((a, b) => a.sku.localeCompare(b.sku)),
        )
        .toEqual(lines);
    },
  );
}

test(
  'import preview identifies an unknown SKU and explains its rejection',
  { tags: ['akros-next'] },
  async ({ shop, screen, browser, me }) => {
    await shop.open('/cs/kosik');
    await screen.getByRole('button', 'Importovat ze souboru').click();
    await browser.locator('[data-sf-cart-import]').waitFor();
    const sku = `AKROS-E2E-${me.ico}`;
    await browser.evaluate((code: string) => {
      window.cartDownload = Promise.resolve(
        new File([`kód;množství\n${code};3\n`], 'unknown.csv', { type: 'text/csv' }),
      );
      return null;
    }, sku);
    await browser.evaluate(chooseFile);
    const row = browser
      .locator('[data-sf-cart-import-preview] tbody tr')
      .filter({ has: screen.getByRole('cell', { name: sku, exact: true }) });
    await expect(row).toHaveAttribute('data-status', 'unknown');
    await expect(browser.locator('[role="dialog"]:has([data-sf-cart-import-preview]) button + button')).toBeDisabled();
  },
);
