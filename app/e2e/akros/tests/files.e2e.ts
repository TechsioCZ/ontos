import { withDraft } from '../lib/cart-draft.ts';
import { b2bUrl, required } from '../lib/env.ts';
import { CATALOG } from '../lib/data.ts';
import { expect, test } from '../lib/fixtures.ts';
import type { Shop } from '../lib/shop.ts';

// Keep the actual exported bytes in this browser session, not a shared download directory.
declare global {
  interface Window {
    cartDownload?: Promise<File>;
  }
}

// Check the download before the importer's permissive column selection can hide extra fields.
const exportedRows = async () => {
  const file = await window.cartDownload;
  if (!file) {
    throw new Error('Missing cart download');
  }
  if (file.name.endsWith('.csv')) {
    // Both fixture SKUs are digits, so neither cell needs CSV quoting.
    return (await file.text())
      .trim()
      .split('\r\n')
      .map((row) => row.split(';'));
  }

  // The storefront writes a single sheet with inline strings and numbers in a non-streaming ZIP.
  const zip = new DataView(await file.arrayBuffer());
  let offset = 0;
  while (zip.getUint32(offset, true) === 0x04_03_4b_50) {
    const size = zip.getUint32(offset + 18, true);
    const nameStart = offset + 30;
    const nameEnd = nameStart + zip.getUint16(offset + 26, true);
    const dataStart = nameEnd + zip.getUint16(offset + 28, true);
    const path = await file.slice(nameStart, nameEnd).text();
    if (path === 'xl/worksheets/sheet1.xml') {
      const part = file.slice(dataStart, dataStart + size);
      const xml =
        zip.getUint16(offset + 8, true) === 0
          ? await part.text()
          : await new Response(part.stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
      const sheet = new DOMParser().parseFromString(xml, 'application/xml');
      return Array.from(sheet.querySelectorAll('row'), (row) =>
        Array.from(row.querySelectorAll('c'), (cell) => cell.textContent),
      );
    }
    offset = dataStart + size;
  }
  throw new Error('Missing cart worksheet');
};

const chooseFile = async () => {
  const input = document.querySelector<HTMLInputElement>('[data-sf-cart-import] input[type=file]');
  if (!input || !window.cartDownload) {
    throw new Error('Missing file input or download');
  }
  const transfer = new DataTransfer();
  transfer.items.add(await window.cartDownload);
  input.files = transfer.files;
  return input.dispatchEvent(new Event('change', { bubbles: true }));
};

const signInApprovedFixture = async (shop: Shop) => {
  await shop.signInCompany(b2bUrl(), required('AKROS_B2B_TEST_EMAIL'), required('AKROS_B2B_TEST_PASSWORD'));
};

const importAction = 'Importovat soubor nebo vložit seznam';

test(
  'KOS-11 retail guests cannot import or download a populated cart',
  { tags: ['akros-next'] },
  async ({ browser, shop }) => {
    await shop.openProduct(CATALOG.product.slug);
    await shop.addPieces(CATALOG.product.variantCode, 2);
    await shop.openCart();
    expect(await shop.storedQuantity(CATALOG.product.variantCode)).toBe(2);
    await expect(browser.locator('[data-sf-cart-file-actions]')).toHaveCount(0);
  },
);

for (const format of ['CSV', 'XLSX']) {
  test(
    `${format} restores two exported cart lines in an empty cart`,
    { tags: ['akros-next'] },
    async ({ browser, me, screen, shop }) => {
      await signInApprovedFixture(shop);
      await withDraft(shop, browser, me.token, async () => {
        expect(await shop.storedCart()).toEqual([]);
        const lines = [
          { quantity: 3, sku: CATALOG.product.variantCode },
          { quantity: 7, sku: '10093300020008' },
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
                  .then(async (response) => response.blob())
                  .then((blob) => new File([blob], link.download, { type: blob.type }));
              }
            },
            true,
          );
          return null;
        });
        await screen.getByRole('button', `Stáhnout košík (${format})`).click();
        await expect
          .poll(async () => browser.evaluate(async () => (await window.cartDownload)?.name ?? null))
          .toBe(`košík.${format.toLowerCase()}`);
        const [header, ...rows] = await browser.evaluate(exportedRows);
        expect(header).toEqual(['kód', 'počet']);
        expect(rows.sort()).toEqual(lines.map(({ quantity, sku }) => [sku, String(quantity)]));
        for (const label of labels) {
          await screen.getByRole('button', `Odebrat ${label}`).click();
        }
        await expect.poll(async () => shop.storedCart()).toEqual([]);
        await screen.getByRole('button', importAction).click();
        await browser.locator('[data-sf-cart-import]').waitFor();
        await browser.evaluate(chooseFile);
        await screen.getByRole('button', 'Přidat platné řádky (2)').click();
        await expect
          .poll(async () =>
            (await shop.storedCart())
              .map(({ quantity, sku }) => ({ quantity, sku }))
              .sort((a, b) => a.sku.localeCompare(b.sku)),
          )
          .toEqual(lines);
      });
    },
  );
}

test(
  'import preview identifies an unknown SKU and explains its rejection',
  { tags: ['akros-next'] },
  async ({ browser, me, screen, shop }) => {
    await signInApprovedFixture(shop);
    await withDraft(shop, browser, me.token, async () => {
      await screen.getByRole('button', importAction).click();
      await browser.locator('[data-sf-cart-import]').waitFor();
      const sku = `AKROS-E2E-${me.ico}`;
      await browser.evaluate((code: string) => {
        window.cartDownload = Promise.resolve(
          new File([`kód;počet\n${code};3\n`], 'unknown.csv', { type: 'text/csv' }),
        );
        return null;
      }, sku);
      await browser.evaluate(chooseFile);
      const row = browser
        .locator('[data-sf-cart-import-preview] tbody tr')
        .filter({ has: screen.getByRole('cell', { exact: true, name: sku }) });
      await expect(row).toHaveAttribute('data-status', 'unknown');
      await expect(screen.getByRole('button', 'Přidat platné řádky (0)')).toBeDisabled();
      expect(await shop.storedCart()).toEqual([]);
    });
  },
);
