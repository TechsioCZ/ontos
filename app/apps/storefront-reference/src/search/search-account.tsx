import { useHydrated } from '../storefront/use-hydrated.ts';
import { Select } from '@techsio/ui-kit/molecules/select';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Input } from '@techsio/ui-kit/atoms/input';
import { labelsOf } from '../storefront/labels.ts';
import type { Labels } from '../storefront/labels.ts';
import { SearchRefusalView } from './search-hits-view.tsx';
import { listingStateOf } from './search-url.ts';
import { Option, Predicate } from 'effect';
import { AccountLoss, AccountReady, useAccountLifecycle } from './account-lifecycle.ts';
import { accountPath } from './account-wire.ts';
import type { Account } from './account-wire.ts';
import { SearchResultsPage } from './search-results-page.tsx';
import type { SearchUrlRead } from './search-url.ts';
import type { SearchAudience } from './search-wire.ts';

type Change = (fields: Record<string, string>) => void;
interface Controls {
  readonly change: Change;
  readonly words: Labels['search']['account'];
}
export const SignIn = ({ change, words }: Controls) => (
  <form
    action={accountPath}
    method="post"
    onSubmit={(event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const email = data.get('email');
      const password = data.get('password');
      if (Predicate.isString(email) && Predicate.isString(password)) {
        change({ action: 'login', email, password });
      }
    }}
  >
    <Input aria-label={words.email} autoComplete="username" name="email" required type="email" />
    <Input aria-label={words.password} autoComplete="current-password" name="password" required type="password" />
    <Button type="submit">{words.login}</Button>
  </form>
);
export const Companies = ({ account, change, words }: Controls & { readonly account: Account }) =>
  account.companies.length === 0 ? null : (
    <form
      action={accountPath}
      method="post"
      onSubmit={(event) => {
        event.preventDefault();
        const company = new FormData(event.currentTarget).get('company');
        if (Predicate.isString(company)) {
          change({ action: 'company', company });
        }
      }}
    >
      <Select
        defaultValue={Option.toArray(account.audience.company)}
        items={account.companies.map((value) => ({ label: value, value }))}
        name="company"
        required
      >
        <Select.Label>{words.company}</Select.Label>
        <Select.Control>
          <Select.Trigger>
            <Select.ValueText placeholder={words.company} />
          </Select.Trigger>
        </Select.Control>
        <Select.Positioner>
          <Select.Content>
            {account.companies.map((value) => (
              <Select.Item item={{ label: value, value }} key={value}>
                <Select.ItemText>{value}</Select.ItemText>
                <Select.ItemIndicator />
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Positioner>
      </Select>
      <Button type="submit">{words.select}</Button>
    </form>
  );
export const SearchAccount = ({
  audience,
  initial,
}: {
  readonly audience: SearchAudience;
  readonly initial: SearchUrlRead;
}) => {
  const hydrated = useHydrated();
  const { change, view } = useAccountLifecycle(audience, true);
  if (view === null) {
    return null;
  }
  const { ready, state } = view;
  const { account, denied, failed } = state;
  const current = ready ? listingStateOf(globalThis.location) : initial;
  const labels = labelsOf((current.outcome === 'READ' ? current.state.language : current.language) ?? 'en');
  const words = labels.search.account;
  return (
    <>
      {failed && !denied && <p role="alert">{words.failed}</p>}
      {ready &&
        (account?.audience.signedIn === false ? (
          <SignIn change={change} words={words} />
        ) : (
          <>
            <Button onClick={() => change({ action: 'logout' })} type="button">
              {words.logout}
            </Button>
            {account && <Companies account={account} change={change} words={words} />}
          </>
        ))}
      {denied ? (
        <main>
          <SearchRefusalView labels={labels} reason="ACCESS_DENIED" />
        </main>
      ) : (
        account && (
          <AccountReady value={ready || (hydrated && globalThis.location.protocol !== 'https:')}>
            <AccountLoss value={view.observe}>
              <SearchResultsPage audience={account.audience} initial={current} key={view.generation} />
            </AccountLoss>
          </AccountReady>
        )
      )}
    </>
  );
};
