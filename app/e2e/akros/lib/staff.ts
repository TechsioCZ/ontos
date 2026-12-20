import type { Screen } from '@e2e-dev/core';
import type { Browser } from '@e2e-dev/web';
import { expect } from 'e2e';
import { required, staffEmail, staffUrl } from './env.ts';

export interface StaffCtx {
  browser: Browser;
  screen: Screen;
}

export class Staff {
  constructor(private readonly ctx: StaffCtx) {}

  /** Signs in through the same-origin sign-in route and opens the staff home. */
  async signIn(email = staffEmail()): Promise<void> {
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
      { email, password: required('AKROS_STAFF_PASSWORD') },
    )) as number;
    expect(status, 'staff sign-in status').toBe(200);
    await this.ctx.browser.goto(`${url}/cs`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await this.ctx.screen.getByRole('main').waitFor({ timeout: 30_000 });
  }
}
