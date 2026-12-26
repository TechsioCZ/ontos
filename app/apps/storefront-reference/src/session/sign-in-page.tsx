import {
  FormBuilder,
  FormReact,
  FormRegistry,
  FormRoot,
  FormRootError,
  SubmitButton,
  TextField,
  useAtomSubscribe,
  useAtomValue,
} from '@app/core-runtime/ui/form';
import { Helmet } from '@modern-js/runtime/head';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { useMemo } from 'react';
import type { HttpClient } from 'effect/http';
import { AsyncResult, Atom } from 'effect/reactivity';

import { labelsOf } from '../storefront/labels.ts';
import type { Labels } from '../storefront/labels.ts';
import { safeReturnPath } from './return-path.ts';
import { signIn } from './session-client.ts';
import type { SignInAnswer } from './session-wire.ts';

type Words = Labels['session']['page'];

/*
 * The form of the sign-in page, in the one form model of module UI (effect-form over the kit's bound fields): its values,
 * checks and errors live in the form, never in component state. A check says its key, and the page words it in its
 * language. A refusal of the backend is the error of the whole form, said by key as well.
 */

/** Why the form was not accepted, as the key the page words: a refusal of the account, an outage, or a wait. */
class SignInNotAccepted extends Schema.TaggedError<SignInNotAccepted>()('SignInNotAccepted', {
  key: Schema.String,
}) {}

const keyOf = (answer: Exclude<SignInAnswer, { outcome: 'SIGNED_IN' }>): string => {
  if (answer.outcome === 'UNAVAILABLE') {
    return 'unavailable';
  }
  return answer.reason === 'RATE_LIMITED' && answer.retryAfterSeconds !== undefined
    ? `retryAfter:${answer.retryAfterSeconds}`
    : `refused.${answer.reason}`;
};

const attempt = Effect.fn('SignInForm.attempt')(function* signInAttempt(email: string, entered: string) {
  return yield* signIn(email.trim(), Redacted.make(entered)).pipe(
    Effect.flatMap((answer) =>
      answer.outcome === 'SIGNED_IN' ? Effect.void : Effect.fail(new SignInNotAccepted({ key: keyOf(answer) })),
    ),
  );
});

const EmailText = Schema.String.check(
  Schema.isMinLength(3, { message: 'needsEmail' }),
  Schema.isMaxLength(320, { message: 'refused.INVALID' }),
);
const PasswordText = Schema.String.check(
  Schema.isMinLength(1, { message: 'needsPassword' }),
  Schema.isMaxLength(1024, { message: 'refused.INVALID' }),
);

/** The sign-in form over a runtime that has the HTTP client: the browser's own, or a test's. */
const makeSignInForm = (runtime: Atom.AtomRuntime<HttpClient.HttpClient>) =>
  FormReact.make(FormBuilder.empty.addField('email', EmailText).addField('password', PasswordText), {
    fields: { email: TextField, password: TextField },
    onSubmit: (_submit, { decoded }) => attempt(decoded.email, decoded.password),
    runtime,
    submitErrors: ({ key }: SignInNotAccepted) => [{ message: key, path: '' }],
  });

type SignInForm = ReturnType<typeof makeSignInForm>;

/** The runtime of a page in a browser: over the browser's own `fetch`. */
const browserAtomRuntime = Atom.runtime(FetchHttpClient.layer);

const RETRY_AFTER = 'retryAfter:';

const filled = (text: string, values: Readonly<Record<string, string>>): string => {
  let result = text;
  for (const [name, value] of Object.entries(values)) {
    result = result.replaceAll(`{${name}}`, () => value);
  }
  return result;
};

/** What a key of the form says, in the page's own words: never the account service's, never which of the two was wrong. */
const wordsOfKey = (key: string, words: Words): string => {
  if (key.startsWith(RETRY_AFTER)) {
    return filled(words.retryAfter, { seconds: key.slice(RETRY_AFTER.length) });
  }
  const refusals = Object.entries(words.refused).map(([reason, text]) => [`refused.${reason}`, text] as const);
  const known = [
    ['needsEmail', words.needsEmail],
    ['needsPassword', words.needsPassword],
    ['unavailable', words.unavailable],
    ...refusals,
  ] as const;
  return known.find(([name]) => name === key)?.[1] ?? words.unavailable;
};

/** Where the visitor goes on, once signed in: a full page load, so everything shown is read again as the customer. */
const assignLocation = (path: string) => {
  globalThis.location.assign(path);
};

const SignInFields = ({
  form,
  navigate,
  target,
  words,
}: {
  readonly form: SignInForm;
  readonly navigate: (path: string) => void;
  readonly target: string;
  readonly words: Words;
}) => {
  const result = useAtomValue(form.submit);
  useAtomSubscribe(form.submit, (settled) => {
    if (settled.waiting) {
      return;
    }
    if (AsyncResult.isSuccess(settled)) {
      navigate(target);
    }
  });
  return (
    <>
      <form.email
        autoComplete="username"
        inputMode="email"
        label={words.email}
        name="email"
        required
        requiredLabel=""
        type="email"
      />
      <form.password
        autoComplete="current-password"
        label={words.password}
        name="password"
        required
        requiredLabel=""
        type="password"
      />
      <FormRootError form={form} />
      {AsyncResult.isSuccess(result) && !result.waiting ? <StatusText status="success">{words.done}</StatusText> : null}
      <SubmitButton>{result.waiting ? words.pending : words.submit}</SubmitButton>
    </>
  );
};

/**
 * The sign-in page of the reference storefront (E29 #1998): a small form over the existing portal-auth, through the
 * application's own backend. The session is the backend's HttpOnly cookie, so this page never holds or shows one, and the
 * password is shown only in its own field. The kit's status text is the live region: an error is announced as
 * an alert, a success as a status, once each. The visitor's Guest cart is not touched: the choice between it and their
 * own comes on the Cart, after signing in.
 */
export const SignInPage = ({
  language,
  navigate = assignLocation,
  reason,
  returnTo,
  runtime = browserAtomRuntime,
}: {
  readonly language: string;
  /** Takes the visitor on; only a test gives another. */
  readonly navigate?: (path: string) => void;
  readonly reason: string | null;
  /** Where the address bar asked to return to; it is judged here, never trusted. */
  readonly returnTo: string | null;
  /** The runtime the form's requests run in; only a test gives another. */
  readonly runtime?: Atom.AtomRuntime<HttpClient.HttpClient>;
}) => {
  const words = labelsOf(language).session.page;
  const form = useMemo(() => makeSignInForm(runtime), [runtime]);
  const intro = reason === 'expired' ? words.expired : words.required;
  return (
    <FormRegistry>
      <main>
        {/* The sign-in page is a client island with no server head: its language and title are stated here. */}
        <Helmet htmlAttributes={{ lang: language }}>
          <title>{words.title}</title>
        </Helmet>
        <h1>{words.title}</h1>
        <StatusText status={reason === 'expired' ? 'warning' : 'default'}>
          {reason === null ? words.intro : intro}
        </StatusText>
        <FormRoot
          aria-label={words.title}
          className="grid gap-200"
          defaultValues={{ email: '', password: '' }}
          form={form}
          translateMessage={(key) => wordsOfKey(key, words)}
        >
          <SignInFields form={form} navigate={navigate} target={safeReturnPath(returnTo)} words={words} />
        </FormRoot>
      </main>
    </FormRegistry>
  );
};
