import { randomUUID } from 'node:crypto';

import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { demoUiTest } from './session';

const tenants = [
  {
    name: 'Modrá dílna',
    other: 'local-demo-studio',
    slug: 'local-demo-dilna',
    title: 'Regály na míru – Upřesnit rozměry',
  },
  {
    name: 'Studio Papírovka',
    other: 'local-demo-dilna',
    slug: 'local-demo-studio',
    title: 'Jarní katalog – Převzít zadání',
  },
];

const openTasks = (page: Page) =>
  demoUiTest.step('Open Tasks', async () => {
    await page
      .getByRole('navigation', { name: 'Dashboard navigation' })
      .getByRole('link', { exact: true, name: 'Tasks' })
      .click();
    await expect(page.getByRole('heading', { exact: true, name: 'Tasks' })).toBeVisible();
  });

for (const { name, other, slug, title } of tenants) {
  for (const role of ['owner', 'reader']) {
    demoUiTest(`${name}: ${role} sees only their company's seeded tasks`, async ({ page, signIn }) => {
      await signIn(`${role}@${slug}.example`);
      await expect(page.getByRole('combobox', { name: 'Current tenant' })).toHaveText(name);
      await expect(page.getByRole('combobox', { name: 'Current legal entity' })).toHaveText(`${name} s.r.o.`);
      await openTasks(page);

      const table = page.getByRole('table');
      await expect(table.getByRole('cell', { exact: true, name: `[${slug}:1.1] ${title}` })).toBeVisible();
      await expect(table.getByRole('row').filter({ hasText: new RegExp(`\\[${slug}:`, 'u') })).toHaveCount(24);
      await expect(table.getByRole('row').filter({ hasText: new RegExp(`\\[${other}:`, 'u') })).toHaveCount(0);
      const create = page.getByRole('button', { exact: true, name: 'New task' });
      if (role === 'reader') {
        await expect(create).toHaveCount(0);
        await expect(table.getByRole('button', { name: 'Edit task' })).toHaveCount(0);
      } else {
        await expect(create).toBeEnabled();
        await expect(table.getByRole('button', { name: 'Edit task' }).first()).toBeEnabled();
      }
    });
  }
}

demoUiTest('a Modrá dílna owner can create, complete and archive a task', async ({ page, signIn }) => {
  const title = `Playwright task lifecycle ${randomUUID()}`;
  await signIn('owner@local-demo-dilna.example');
  await openTasks(page);
  await page.getByRole('button', { exact: true, name: 'New task' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Title (required)' }).fill(title);
  await dialog.getByRole('button', { exact: true, name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);

  const table = page.getByRole('table');
  await page.getByRole('textbox', { name: 'Search tasks' }).fill(title);
  const row = table.getByRole('row').filter({ has: page.getByRole('cell', { exact: true, name: title }) });
  await expect(row.getByRole('cell', { exact: true, name: 'Nový' })).toBeVisible();
  await row.getByRole('button', { exact: true, name: 'Start' }).click();
  await row.getByRole('button', { exact: true, name: 'Complete' }).click();
  await expect(row.getByRole('cell', { name: /^(?:Dokončený|Done)$/u })).toBeVisible();
  await row.getByRole('button', { exact: true, name: 'Edit task' }).click();
  await dialog.getByRole('button', { exact: true, name: 'Hide from list' }).click();
  await expect(page.getByText('The task is hidden from the list.', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { exact: true, name: 'Close' }).click();
  await expect(row).toHaveCount(0);
  await page.getByText('Show hidden tasks', { exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Show hidden tasks' })).toBeChecked();
  await expect(row).toBeVisible();
});
