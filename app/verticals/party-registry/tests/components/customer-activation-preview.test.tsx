// @rstest-environment happy-dom
import { acted, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import { EmailPreviewsApi } from '@app/shared-contracts/akros-activation-preview';
import { browserNetwork, pinTestDocument, serveApi } from '@app/shared-contracts/testing/http-double';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { fireEvent, screen } from '@testing-library/react';
import { Effect, Layer } from 'effect';
import { afterEach, beforeEach, expect, it } from 'effect-rstest';

import { partyRegistryI18nResources } from '../../src/i18n/resources.ts';
import { CustomerActivationPreview } from '../../src/routes/[lang]/prodej/zakaznici/customer-activation-preview.tsx';
import { moduleText, mountInRoute } from '../support/module-ui.ts';

const sentAt = 1_799_017_200_000;
const email = { html: '<!doctype html><p>Dobrý den</p>', subject: 'AKROS: Nastavte si heslo' };
const reads: number[] = [];
let answer: Effect.Effect<typeof email> = Effect.succeed(email);
const ShellApi = EmailPreviewsApi.prefix('/shell-super-app-api');
const network = browserNetwork(
  serveApi(
    ShellApi,
    HttpApiBuilder.group(ShellApi, 'emailPreviews', (group) =>
      group.handle('akrosActivationPreview', ({ query }) =>
        Effect.suspend(() => {
          reads.push(query.sentAt);
          return answer;
        }),
      ),
    ),
  ),
);

const czech = moduleText('cs');
const text = (name: string) => czech(`party-registry.pages.customers.activation.${name}`);
const openPreview = Effect.gen(function* openPreview() {
  yield* Layer.build(network);
  yield* pinTestDocument;
  yield* mountInRoute(<CustomerActivationPreview items={[]} sentAt={sentAt} />, {
    path: 'prodej/zakaznici',
    resources: partyRegistryI18nResources,
    url: '/cs/prodej/zakaznici',
  });
  expect(reads).toEqual([]);
  yield* acted(() => {
    fireEvent.click(screen.getByRole('button', { name: text('preview') }));
  });
});

beforeEach(() => {
  reads.length = 0;
  answer = Effect.succeed(email);
});
afterEach(unmountAll);

it.live('reads the e-mail from the Shell once the panel opens and shows it unchanged in a sandbox', () =>
  Effect.gen(function* showsEmail() {
    yield* openPreview;
    yield* waitUntil(() => document.querySelector('iframe') !== null);
    const frame = document.querySelector('iframe');
    expect(frame?.getAttribute('srcdoc')).toBe(email.html);
    expect(frame?.getAttribute('sandbox')).toBe('');
    expect(frame?.title).toBe(email.subject);
    expect(document.body.textContent).toContain(email.subject);
    expect(reads).toEqual([sentAt]);
  }),
);

it.live('says the preview is unavailable when the Shell cannot answer', () =>
  Effect.gen(function* unavailable() {
    answer = Effect.die('The Shell cannot render the preview');
    yield* openPreview;
    yield* waitUntil(() => document.body.textContent.includes(text('unavailable')));
    expect(document.querySelector('iframe')).toBeNull();
  }),
);
