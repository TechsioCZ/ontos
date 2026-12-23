import { launch } from '@e2e-dev/core';
import { web } from '@e2e-dev/web';
import { shopUrl, staffUrl } from '../lib/env.ts';
import { expect, test } from '../lib/fixtures.ts';
import { Staff, type StaffCtx } from '../lib/staff.ts';

const heading = 'Jak vybrat spojovací materiál';
const bold = 'Důležité rozměry';
const items = ['Průměr závitu', 'Délka šroubu'] as const;
const draft = 'Neveřejná změna konceptu';

async function checkFormatting({ browser }: StaffCtx) {
  // Read only the authored blocks, not the editor chrome or storefront copy.
  await expect
    .poll(() =>
      browser.evaluate(() => {
        const body = document.querySelector('[contenteditable="true"], main article.sf-article');
        if (!body) return null;
        return {
          heading: body.querySelector('h2')?.textContent ?? null,
          bold: body.querySelector('strong')?.textContent ?? null,
          items: Array.from(body.querySelectorAll('ul li'), (item) => item.textContent),
        };
      }),
    )
    .toEqual({ heading, bold, items });
}

test(
  'article formatting survives reload and only published revisions reach the blog',
  { tags: ['akros-next'], timeout: 360_000 },
  async ({ browser, screen }) => {
    await new Staff({ browser, screen }).signIn();
    const device = await browser.evaluate(() => ({
      viewport: { width: innerWidth, height: innerHeight },
      userAgent: navigator.userAgent,
      deviceScaleFactor: devicePixelRatio,
    }));
    const target = device.viewport.width < 768 ? 'mobile' : 'desktop';
    const slug = `e2e-editor-${target}`;
    const title = `Zkouška editoru – ${target}`;
    const path = `/blog/${slug}`;
    const button = (name: string) => screen.getByRole('button', name);
    // The slug is assigned on first publication. Find never-published drafts by reserved title.
    const rows = screen.getByRole('row');
    const byPath = rows.filter({ has: screen.getByRole('cell', { name: path, exact: true }) });
    const byTitle = rows.filter({ has: screen.getByRole('cell', { name: title, exact: true }) });
    const row = byPath.or(byTitle);
    const openList = async () => {
      await browser.goto(`${staffUrl()}/cs/obsah/clanky`);
      await browser.locator('[data-module-ready="true"] h1').waitFor({ timeout: 100_000 });
      // Only a successful empty list has a description beneath its title; failures do not.
      await browser
        .locator('[data-module-ready] table, [data-module-ready] header + div:has(p + div):not(:has(button))')
        .waitFor({ timeout: 100_000 });
      // Do not edit or withdraw a different article that happens to share the reserved title.
      if (await byTitle.count()) {
        const slug = (await byTitle.getByRole('cell').nth(2).textContent())?.trim();
        if (slug?.startsWith('/') && slug !== path) throw new Error('Article URL conflict');
      }
      if ((await row.count()) > 1) throw new Error('Ambiguous test article');
    };
    const withdraw = async () => {
      await openList();
      const action = row.getByRole('button', 'Stáhnout');
      if (await action.count()) {
        await action.press('Enter');
        await row.getByRole('button', 'Publikovat').waitFor();
      }
    };
    const save = async () => {
      await button('Uložit koncept').click();
      await expect(button('Publikovat')).toBeEnabled();
      await browser.locator('[data-module-ready] [data-status="success"][aria-live="polite"]').waitFor();
    };
    await withdraw();
    const host = await launch(web({ ...device, locale: 'cs-CZ', timezoneId: 'Europe/Prague' }), {
      app: { url: shopUrl() },
    });
    let publicationPending = false;
    try {
      const guest = await host.newSession();
      const checkDraft = async () => {
        await expect
          .poll(() =>
            browser.evaluate(() => {
              const body = document.querySelector('[contenteditable="true"]');
              if (!body) return null;
              return Array.from(body.children, (block) => block.textContent);
            }),
          )
          .toEqual([draft]);
      };
      // Blog discovery is capped; check the canonical article URL regardless of listing order.
      const checkPublished = async () => {
        await guest.app.open(path);
        await guest.screen.getByRole('heading', title).waitFor();
        await checkFormatting(guest);
        expect(
          await guest.browser.evaluate(
            (value: string) => document.querySelector('main article.sf-article')?.textContent?.includes(value) ?? null,
            draft,
          ),
        ).toBe(false);
      };
      const existing = (await row.count()) > 0;
      if (existing) await row.getByRole('button', 'Upravit').press('Enter');
      else await button('Nový článek').click();
      await screen.getByRole('textbox', /^Název/).fill(title);
      const address = screen.getByRole('textbox', /^Adresa článku/);
      await address.fill(slug);
      const toolbar = screen.getByRole('toolbar', 'Formátování: Obsah článku');
      const format = (name: string) => toolbar.getByRole('button', name).click();
      const editor = screen.getByRole('textbox', 'Obsah článku');
      const { keyboard } = browser;
      await screen.getByRole('textbox', 'Perex').click();
      await keyboard.press('ControlOrMeta+A');
      await keyboard.type('Zkouška formátování článku.');
      await editor.click();
      await keyboard.press('ControlOrMeta+A');
      await keyboard.press('Backspace');
      await format('Nadpis H2');
      await keyboard.type(heading);
      await keyboard.press('Enter');
      await format('Tučně');
      await keyboard.type(bold);
      await format('Tučně');
      await keyboard.press('Enter');
      await format('Odrážky');
      await keyboard.type(items[0]);
      await keyboard.press('Enter');
      await keyboard.type(items[1]);
      await save();
      // A newly saved article still has the /novy URL. Reopen from the list before reloading.
      if (!existing) {
        await openList();
        await row.getByRole('button', 'Upravit').press('Enter');
        await editor.waitFor();
      }
      await browser.reload();
      await checkFormatting({ browser, screen });
      if ((await address.inputValue()) === '') {
        await address.fill(slug);
        await save();
      }
      publicationPending = true;
      await button('Publikovat').click();
      await expect(button('Stáhnout z webu')).toBeEnabled();
      await checkPublished();
      await editor.click();
      await keyboard.press('ControlOrMeta+A');
      await keyboard.type(draft);
      await checkDraft();
      await save();
      await browser.reload();
      await checkDraft();
      await checkPublished();
      await button('Stáhnout z webu').click();
      await expect(button('Publikovat')).toBeEnabled();
      await expect(button('Stáhnout z webu')).toHaveCount(0);
      await guest.app.open(path);
      await guest.browser.locator('#not-found-title').waitFor();
      await expect(guest.browser.locator('article.sf-article')).toHaveCount(0);
      publicationPending = false;
    } finally {
      try {
        if (publicationPending) await withdraw();
      } finally {
        await host.close();
      }
    }
  },
);
