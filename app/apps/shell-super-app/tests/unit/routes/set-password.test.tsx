import { waitUntil } from '@app/admin-ui/testing/module-ui';
import { RouterProvider } from '@modern-js/plugin-tanstack/runtime';
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from '@modern-js/bff-effect/effect-edge';
import { networkIdle, streamingBrowserNetwork } from '@app/shared-contracts/testing/http-double';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Effect, Layer } from 'effect';
import { afterEach, expect, it } from 'effect-rstest';
import { renderToString } from 'react-dom/server';

import SetPasswordPage from '../../../src/routes/[lang]/set-password/page.tsx';
import { ShellI18n, shellLocaleCopy } from '../../support/shell-i18n.tsx';
import { makeShellRouter, renderShellRoute } from '../../support/shell-router.tsx';

/** The Shell's own Czech copy, as the page renders it. */
const czech = shellLocaleCopy('cs');
/** An invitation link as the mail carries it: the page reads its token from the URL search. */
const invitationUrl = `/cs/set-password?token=${'a'.repeat(43)}`;
const setPasswordRouter = () =>
  makeShellRouter({ page: { component: SetPasswordPage, path: 'set-password' }, url: invitationUrl });

/** The page as the server renders it, before hydration, on a loaded real router. */
const serverHtml = Effect.gen(function* renderOnServer() {
  const router = setPasswordRouter();
  yield* Effect.promise(async () => await router.load());
  return renderToString(
    <ShellI18n translations={czech}>
      <RouterProvider router={router} />
    </ShellI18n>,
  );
});

afterEach(cleanup);

it.effect('renders no password field on the server, so nothing can be posted before hydration', () =>
  Effect.gen(function* noFieldsBeforeHydration() {
    const document = new DOMParser().parseFromString(yield* serverHtml, 'text/html');
    expect(document.querySelector('form')).not.toBeNull();
    expect(document.querySelectorAll('input')).toHaveLength(0);
    expect(document.querySelector('button')).toBeNull();
  }),
);

const fields = () => [...document.querySelectorAll<HTMLInputElement>('input[type="password"]')];

const passwordForm = Effect.gen(function* hydratedPasswordForm() {
  yield* waitUntil(() => fields().length === 2);
  const password = screen.getByLabelText(/Nové heslo/u, { selector: 'input' });
  const confirmation = screen.getByLabelText('Zopakujte nové heslo', { exact: false, selector: 'input' });
  const submit = screen.getByRole('button', { name: 'Nastavit heslo' });
  return { confirmation, password, submit };
});

/** The invitation endpoint on the test DOM's network; `bodies` records what the page sent it. */
const invitationOrigin = () => {
  const bodies: unknown[] = [];
  const endpoint = HttpRouter.add(
    'POST',
    '/shell-super-app-api/invitation/set-password',
    Effect.gen(function* setPassword() {
      const request = yield* HttpServerRequest.HttpServerRequest;
      bodies.push(yield* Effect.orDie(request.json));
      return HttpServerResponse.jsonUnsafe({ status: true });
    }),
  ).pipe(Layer.provide(HttpServer.layerServices));
  return { bodies, browser: streamingBrowserNetwork(endpoint) } as const;
};

it.effect('checks the password and its confirmation before anything is sent', () =>
  Effect.gen(function* checksPasswords() {
    const origin = invitationOrigin();
    yield* Effect.gen(function* typeInvalidPasswords() {
      yield* Layer.build(origin.browser);
      yield* renderShellRoute(setPasswordRouter(), czech);
      const user = userEvent.setup();
      const { confirmation, password, submit } = yield* passwordForm;
      yield* Effect.promise(() => user.type(password, 'short'));
      yield* Effect.promise(() => user.type(confirmation, 'short'));
      yield* Effect.promise(() => user.click(submit));
      yield* waitUntil(() => password.getAttribute('aria-invalid') === 'true');
      yield* networkIdle;
      expect(origin.bodies).toEqual([]);
      yield* Effect.promise(() => user.clear(password));
      yield* Effect.promise(() => user.type(password, 'long enough'));
      yield* Effect.promise(() => user.clear(confirmation));
      yield* Effect.promise(() => user.type(confirmation, 'different'));
      yield* Effect.promise(() => user.click(submit));
      yield* waitUntil(() => confirmation.getAttribute('aria-invalid') === 'true');
      expect(password.getAttribute('aria-invalid')).not.toBe('true');
      yield* networkIdle;
    }).pipe(Effect.scoped);
    expect(origin.bodies).toEqual([]);
  }),
);

it.effect('offers two labeled password-manager fields, sets the password once and drops the one-use token', () =>
  Effect.gen(function* setsPassword() {
    const origin = invitationOrigin();
    window.history.replaceState(null, '', invitationUrl);
    yield* Effect.gen(function* submitPasswords() {
      yield* Layer.build(origin.browser);
      yield* renderShellRoute(setPasswordRouter(), czech);
      const user = userEvent.setup();
      const { confirmation, password, submit } = yield* passwordForm;
      for (const field of fields()) {
        expect(field.required).toBe(true);
        expect(field.autocomplete).toBe('new-password');
        expect(field.labels).toHaveLength(1);
      }
      yield* Effect.promise(() => user.type(password, 'long enough'));
      yield* Effect.promise(() => user.type(confirmation, 'long enough'));
      yield* Effect.promise(() => user.click(submit));
      const login = yield* Effect.promise(() => screen.findByRole('link'));
      expect(login.getAttribute('href')).toBe('/cs/login');
      expect(document.body.textContent).toContain(
        'Byli jste odhlášeni na všech zařízeních a připojené aplikace musíte připojit znovu.',
      );
      expect(fields()).toEqual([]);
      yield* networkIdle;
    }).pipe(Effect.scoped);
    expect(origin.bodies).toEqual([{ password: 'long enough', token: 'a'.repeat(43) }]);
    expect(window.location.search).toBe('');
  }),
);
