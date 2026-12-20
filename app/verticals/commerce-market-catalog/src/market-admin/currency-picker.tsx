import {
  CheckboxField,
  ChoiceField,
  FormBuilder,
  FormReact,
  UpperCaseTextField,
  useAtomSet,
  useAtomSubscribe,
} from '@app/core-runtime/ui/form';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Effect, Fiber, Option, Result, Schema } from 'effect';
import { constVoid } from 'effect/Function';
import { useEffect, useMemo, useState } from 'react';
import { browserAtomRuntime, browserRuntime } from '../runtime/browser-effect-runtime.ts';
import { eligibleCurrencies } from './currency-policy-owner.ts';
import { useMarketText } from './market-ui.tsx';

interface Query {
  candidate?: string;
  marketId?: string;
}
type Choices = Effect.Success<ReturnType<typeof eligibleCurrencies>>;
export const useCurrencies = (marketId: string | undefined, enabled: boolean) => {
  const [candidate, setCandidate] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [response, setResponse] = useState<{ choices: Choices | null; key: string }>();
  const complete = /^[A-Z]{3}$/u.test(candidate);
  const key = `${marketId}:${candidate}:${attempt}:${enabled}`;
  useEffect(() => {
    if (!enabled || (candidate !== '' && !complete)) {
      return constVoid;
    }
    let active = true;
    const query: Query = {};
    if (marketId !== undefined) {
      query.marketId = marketId;
    }
    if (complete) {
      query.candidate = candidate;
    }
    const fiber = browserRuntime.runFork(
      eligibleCurrencies(query).pipe(
        Effect.result,
        Effect.map((result) => (Result.isSuccess(result) ? result.success : null)),
        Effect.tap((choices) =>
          Effect.sync(() => {
            if (active) {
              setResponse({ choices, key });
            }
          }),
        ),
      ),
    );
    return () => {
      active = false;
      browserRuntime.runFork(Fiber.interrupt(fiber));
    };
  }, [candidate, complete, enabled, key, marketId]);
  const data = response?.key === key ? response.choices : undefined;
  const retained = data?.retained.find((row) => row.marketId === marketId);
  const valid = (data?.currencies ?? []).filter((code) => code !== retained?.currency || retained.eligible);
  const checked =
    candidate === '' ||
    (data?.candidate?.code === candidate &&
      data.candidate.status !== 'ineligible' &&
      (data.candidate.status === 'consent-required') === data.additions.includes(candidate) &&
      valid.includes(candidate));
  const preferred = data?.defaultCurrency;
  return {
    allows: (code: string) => checked && (candidate === '' || candidate === code) && valid.includes(code),
    candidate,
    checked,
    complete,
    data,
    preferred: candidate === '' && preferred !== undefined && valid.includes(preferred) ? preferred : undefined,
    retry: () => setAttempt((n) => n + 1),
    type: (value: string) => {
      setCandidate(value.toUpperCase());
      setAttempt((n) => n + 1);
    },
    valid,
  };
};

type Currencies = ReturnType<typeof useCurrencies>;
const makePicker = () =>
  FormReact.make(
    FormBuilder.empty
      .addField('candidate', Schema.String)
      .addField('currency', Schema.String)
      .addField('consent', Schema.Boolean),
    {
      fields: { candidate: UpperCaseTextField, consent: CheckboxField, currency: ChoiceField },
      onSubmit: () => Effect.void,
      runtime: browserAtomRuntime,
    },
  );
export const CurrencyPicker = ({
  currencies,
  disabled = false,
  hint,
  onChange,
  onConsent,
  value,
}: {
  readonly currencies: Currencies;
  readonly disabled?: boolean;
  readonly hint?: string | undefined;
  readonly onChange: (code: string) => void;
  readonly onConsent?: (code: string) => void;
  readonly value: string;
}) => {
  const { text } = useMarketText();
  const { candidate, checked, complete, data, valid } = currencies;
  const form = useMemo(() => makePicker(), []);
  const setValues = useAtomSet(form.setValues);
  useAtomSubscribe(
    form.values,
    (next) => {
      if (Option.isNone(next)) {
        return;
      }
      const fields = next.value;
      if (fields.candidate !== candidate) {
        if (fields.consent) {
          setValues({ ...fields, consent: false });
        }
        onConsent?.('');
        currencies.type(fields.candidate);
      } else if (fields.currency !== value && valid.includes(fields.currency)) {
        if (candidate !== '' && candidate !== fields.currency) {
          currencies.type('');
        }
        onChange(fields.currency);
      } else {
        onConsent?.(fields.consent ? value : '');
      }
    },
    { immediate: false },
  );
  const feedback = () => {
    if (candidate !== '' && !complete) {
      return 'currencyFormat';
    }
    if (data === undefined) {
      return 'currencyLoading';
    }
    if (data === null) {
      return 'currencyError';
    }
    if (!checked) {
      return 'currencyUnsupported';
    }
    return valid.length === 0 ? 'currencyEmpty' : undefined;
  };
  const message = feedback();
  const items = valid.map((code) => ({ label: code, value: code }));
  return (
    <div className="flex flex-col gap-50" data-disabled={hint !== undefined || undefined}>
      <form.Initialize defaultValues={{ candidate, consent: false, currency: value }} key={value}>
        <form.currency
          describedBy={hint === undefined ? undefined : 'market-pricing-currency-hint'}
          disabled={disabled || hint !== undefined || data === null || data === undefined}
          items={items}
          label={text('form.currency')}
          placeholder={value === '' ? '—' : value}
        />
        {hint === undefined ? (
          <>
            <form.candidate disabled={disabled} label={text('form.currencyCandidate')} maxLength={3} />
            {message !== undefined && <output>{text(`form.${message}`)}</output>}
            {data === null && (
              <Button onClick={() => currencies.retry()} type="button">
                {text('form.currencyRetry')}
              </Button>
            )}
            {candidate !== '' && checked && candidate !== value && (
              <Button disabled={disabled} onClick={() => onChange(candidate)} type="button">
                {text('form.currencyUse', { currency: candidate })}
              </Button>
            )}
          </>
        ) : (
          <p id="market-pricing-currency-hint">{hint}</p>
        )}
        {onConsent !== undefined && data?.additions.includes(value) === true && (
          <form.consent disabled={disabled} label={text('form.currencyAcknowledge', { currency: value })} />
        )}
      </form.Initialize>
    </div>
  );
};
