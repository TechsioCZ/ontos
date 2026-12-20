import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { Schema } from 'effect';
import { appNavigation, contextSwitch, contextSwitchPanel, showApp } from '../support/shell-frame-page';
import { demoUiTest } from './session';

const tenants = [
  {
    company: '24977bd3-dc84-5557-91f1-038659a695ac',
    slug: 'local-demo-dilna',
    tenant: 'df7f5c52-64ba-58c2-8829-11fc8cd6d995',
    title: 'Regály na míru – Upřesnit rozměry',
  },
  {
    company: '4c4147fc-0a00-562f-9682-d498d9adc5aa',
    slug: 'local-demo-studio',
    tenant: '31dd7b0e-a889-5457-9b80-e70aeab9cf13',
    title: 'Jarní katalog – Převzít zadání',
  },
];
const task = Schema.Struct({
  archivedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  ref: Schema.Struct({
    resourceId: Schema.String.pipe(Schema.brand('TaskId')),
    tenantId: Schema.String.pipe(Schema.brand('TenantId')),
  }),
  state: Schema.String,
  title: Schema.String,
});
const records = Schema.decodeUnknownSync(Schema.Struct({ canWrite: Schema.Boolean, items: Schema.Array(task) }));
const changed = Schema.decodeUnknownSync(Schema.Struct({ task }));
const openTasks = (page: Page) =>
  demoUiTest.step('Open tasks', async () => {
    const response = page.waitForResponse('**/work-tasks-api/reads/records');
    await showApp(page, 'team');
    await appNavigation(page).locator('a[href="/en/ukoly"]').click();
    await expect(page).toHaveURL(/\/en\/ukoly$/u);
    await expect(page.locator('#task-search')).toBeVisible();
    const result = await response;
    return records(await result.json());
  });
const create = (page: Page) => page.locator('main header:has(h1) button.bg-button-bg-primary-base');
const action = (scope: Locator, icon: string) =>
  scope.locator(`[data-part="actions-cell-content"] button:has([class~="icon-[mdi--${icon}-outline]"])`);

for (const { company, slug, tenant, title } of tenants) {
  for (const role of ['owner', 'reader']) {
    demoUiTest(`${slug}: ${role} sees only their company's seeded tasks`, async ({ page, signIn }) => {
      await signIn(`${role}@${slug}.example`);
      await contextSwitch(page).click();
      await expect(contextSwitchPanel(page).locator(`[role="option"][data-value="option:${company}"]`)).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await page.keyboard.press('Escape');
      const { canWrite, items } = await openTasks(page);
      expect(canWrite).toBe(role === 'owner');
      expect(items.every((item) => item.ref.tenantId === tenant)).toBe(true);
      const seeded = items.filter((item) => item.title.startsWith('[local-demo-'));
      expect(seeded).toHaveLength(24);
      expect(seeded.every((item) => item.title.startsWith(`[${slug}:`))).toBe(true);
      expect(seeded.map((item) => item.title)).toContain(`[${slug}:1.1] ${title}`);
      const table = page.getByRole('table');
      await page.locator('#task-search').fill(`[${slug}:`);
      await expect(table.locator('tbody tr')).toHaveCount(24);
      if (role === 'reader') {
        await expect(create(page)).toHaveCount(0);
        await expect(table.locator('[data-part="actions-cell-content"]')).toHaveCount(0);
      } else {
        await expect(create(page)).toBeEnabled();
        await expect(action(table, 'pencil')).toHaveCount(24);
        await expect(action(table, 'pencil').first()).toBeEnabled();
      }
    });
  }
}

demoUiTest('a Modrá dílna owner can create, complete and archive a task', async ({ page, signIn }) => {
  const title = `Playwright task lifecycle ${randomUUID()}`;
  const change = async (control: Locator, state: string) => {
    const [response] = await Promise.all([
      page.waitForResponse('**/work-tasks/actions/apply-command'),
      control.click(),
    ]);
    const result = changed(await response.json()).task;
    expect(result).toMatchObject({ state, title });
    return result;
  };
  await signIn('owner@local-demo-dilna.example');
  await openTasks(page);
  await create(page).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('#task-title').fill(title);
  const { ref } = await change(dialog.locator('[data-save-state] > button'), 'NEW');
  await expect(dialog).toHaveCount(0);
  await page.locator('#task-search').fill(title);
  const row = page.locator('table tbody tr:has([data-part="actions-cell-content"])');
  await expect(row).toHaveCount(1);
  const started = await change(action(row, 'play'), 'IN_PROGRESS');
  expect(started.ref).toEqual(ref);
  const completed = await change(action(row, 'check-circle'), 'DONE');
  expect(completed.ref).toEqual(ref);
  await action(row, 'pencil').click();
  await expect(dialog.locator('#task-title')).toHaveValue(title);
  const archived = await change(
    dialog
      .locator('[data-surface-frame] div:has(> form:has(#task-title)) > div > button:has(+ span)')
      .filter({ hasNot: page.locator('[aria-haspopup]') }),
    'DONE',
  );
  expect(archived).toMatchObject({ archivedAt: expect.any(String), ref });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(row).toHaveCount(0);
  const hidden = page.locator('input[name="showHidden"]');
  await page.locator('label:has(input[name="showHidden"])').click();
  await expect(hidden).toBeChecked();
  await expect(row).toBeVisible();
});
