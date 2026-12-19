import { launch } from '@e2e-dev/core';
import { web } from '@e2e-dev/web';
import { shopUrl, staffUrl } from '../lib/env.ts';
import { expect, test } from '../lib/fixtures.ts';
import { Staff, type StaffCtx } from '../lib/staff.ts';

const heading = 'Jak vybrat spojovací materiál';
const bold = 'Důležité rozměry';
const items = ['Průměr závitu', 'Délka šroubu'] as const;
const draft = 'Neveřejná změna konceptu';

async function checkFormatting({ browser, screen }: StaffCtx) {
  await screen.getByRole('heading', heading).waitFor();
  const body = browser.locator('[contenteditable="true"], main article');
  await expect(browser.locator('[contenteditable="true"] strong, main article strong')).toHaveText(bold);
  expect(await body.getByRole('listitem').allTextContents()).toEqual(items);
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
    const row = rows
      .filter({ has: screen.getByText(path) })
      .or(rows.filter({ has: screen.getByText(title) }).filter({ has: screen.getByText('—') }));
    const openList = async () => {
      await browser.goto(`${staffUrl()}/cs/obsah/clanky`);
      await screen.getByRole('table').or(screen.getByText('Zatím žádné články')).waitFor({ timeout: 100_000 });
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
      await screen.getByText('Článek byl uložen.').waitFor();
    };
    await withdraw();
    const host = await launch(web({ ...device, locale: 'cs-CZ', timezoneId: 'Europe/Prague' }), {
      app: { url: shopUrl() },
    });
    let publicationPending = false;
    try {
      const guest = await host.newSession();
      // Blog discovery is capped; check the canonical article URL regardless of listing order.
      const checkPublished = async () => {
        await guest.app.open(path);
        await guest.screen.getByRole('heading', title).waitFor();
        await checkFormatting(guest);
        expect(await guest.screen.getByText(draft).count()).toBe(0);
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
      await screen.getByText('Článek byl publikován.').waitFor();
      await checkPublished();
      await editor.click();
      await keyboard.press('ControlOrMeta+A');
      await keyboard.type(draft);
      await editor.getByText(draft).waitFor();
      await save();
      await browser.reload();
      await editor.getByText(draft).waitFor();
      await checkPublished();
      await button('Stáhnout z webu').click();
      await screen.getByText('Článek byl stažen z e-shopu.').waitFor();
      publicationPending = false;
      await guest.app.open(path);
      await guest.screen.getByRole('heading', /Vypadá to, že jste se ztratili/).waitFor();
    } finally {
      try {
        if (publicationPending) await withdraw();
      } finally {
        await host.close();
      }
    }
  },
);
