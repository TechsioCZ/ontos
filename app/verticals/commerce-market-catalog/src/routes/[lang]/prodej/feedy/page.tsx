import { FederatedI18nBoundary } from '@modern-js/plugin-i18n/runtime';
import { EmptyState, PageHeader, SectionCard, Toaster } from '@app/admin-ui';
import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import { isInvalidFeedSettings } from '@app/merchandise-storefront-contracts/feed-settings';
import { StorefrontAppIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { modulePagePreload, pageDataPending } from '@app/shared-contracts/page-data';
import type { ModulePageProps } from '@app/shared-contracts/page-data';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { LinkButton } from '@techsio/ui-kit/atoms/link-button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { useToast } from '@techsio/ui-kit/molecules/toast';
import { Effect, Option, Result, Schema } from 'effect';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { commerceMarketCatalogI18nResources } from '../../../../i18n/resources.ts';
import { newFeedLink } from '../../../../market-admin/browser-crypto.ts';
import { eshopsOverview, storefrontUrl } from '../../../../market-admin/eshops-model.ts';
import { FeedAdministrationPanel } from '../../../../market-admin/feed-administration.tsx';
import type { FeedAdministrationProps } from '../../../../market-admin/feed-administration.tsx';
import { failureText, LoadFailure, NAMESPACE, useMarketText } from '../../../../market-admin/market-ui.tsx';
import {
  feedsData,
  marketCatalogData,
  marketSettingsData,
  refreshAll,
  saveFeed,
  storefrontsData,
} from '../../../../market-admin/page-data.ts';
import { useCompanyData } from '../../../../market-admin/use-company-data.ts';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { UltramodernRouteHead } from '../../../ultramodern-route-head';

const feeds = [
  ['google.xml', 'Google'],
  ['zbozi.xml', 'Zboží.cz'],
  ['heureka.xml', 'Heureka'],
] as const;
export const preloadPage = modulePagePreload(
  (props) => marketCatalogData.preload(props.context?.legalEntityId ?? ''),
  (props) => storefrontsData.preload(props.context?.legalEntityId ?? ''),
  (props) => marketSettingsData.preload(props.context?.legalEntityId ?? ''),
);

interface FeedProps {
  /** The feed's own settings and runs; absent while they are not read, or for an e-shop without a market. */
  readonly administration?: Pick<FeedAdministrationProps, 'feed' | 'readAt' | 'target'> | undefined;
  readonly canManage: boolean;
  readonly digest: string | undefined;
  readonly legalEntityId: string;
  readonly name: string;
  readonly revision: number;
  /** The feed has saved settings that do not decode; `administration` is absent then. */
  readonly settingsInvalid: boolean;
  readonly target: Parameters<typeof saveFeed>[0];
  readonly url: string;
}

const changeFeed = Effect.fn('Feeds.changeFeed')(function* updateFeed(
  lock: boolean,
  target: FeedProps['target'],
  revision: number,
  legalEntityId: string,
  toaster: ReturnType<typeof useToast>,
  text: ReturnType<typeof useMarketText>['text'],
  setLink: (link: Effect.Success<typeof newFeedLink> | undefined) => void,
) {
  const generated = lock ? yield* Effect.option(newFeedLink) : Option.none<Effect.Success<typeof newFeedLink>>();
  if (lock && Option.isNone(generated)) {
    toaster.create({ title: text('pages.feeds.generationFailed'), type: 'error' });
    return;
  }
  const next = Option.getOrUndefined(generated);
  const result = yield* saveFeed(target, next?.tokenDigest ?? null, revision);
  if (!result.ok) {
    toaster.create({ title: failureText(text, result.reason), type: 'error' });
  } else if (Schema.is(ActionProposalAcceptedSchema)(result.value)) {
    toaster.create({ title: text('eshops.listing.proposed'), type: 'warning' });
  } else {
    setLink(next);
    toaster.create({ title: text('pages.feeds.saved'), type: 'success' });
  }
  yield* marketSettingsData.refresh(legalEntityId);
});

/** `active` is unknown while the feed's settings are not read. */
interface DownloadProps {
  readonly active: boolean | undefined;
  /** Where anyone holding it gets the file; absent for a locked feed whose private link is not on screen. */
  readonly url: string | undefined;
}

const ActivityBadge = ({ active }: Pick<DownloadProps, 'active'>) => {
  const { text } = useMarketText();
  return active === undefined ? null : (
    <Badge severity={active ? 'success' : 'neutral'} size="sm">
      {text(active ? 'pages.feeds.active' : 'pages.feeds.inactive')}
    </Badge>
  );
};

const DownloadLink = ({ active, feed, url }: DownloadProps & { readonly feed: string }) => {
  const { text } = useMarketText();
  return active === false || url === undefined ? null : (
    <LinkButton
      appearance="outline"
      download={feed}
      href={url}
      rel="noreferrer"
      severity="secondary"
      size="sm"
      target="_blank"
    >
      {text('pages.feeds.download')}
    </LinkButton>
  );
};

/** Why there is no download. */
const DownloadNote = ({ active, url }: DownloadProps) => {
  const { text } = useMarketText();
  if (active === false) {
    return <StatusText size="sm">{text('pages.feeds.downloadInactive')}</StatusText>;
  }
  return url === undefined ? <StatusText size="sm">{text('pages.feeds.downloadLocked')}</StatusText> : null;
};

const FeedRow = ({
  administration,
  canManage,
  digest,
  legalEntityId,
  name,
  revision,
  settingsInvalid,
  target,
  url,
}: FeedProps) => {
  const { text } = useMarketText();
  const toaster = useToast();
  const [saving, setSaving] = useState(false);
  const [link, setLink] = useState<Effect.Success<typeof newFeedLink>>();
  const locked = digest !== undefined;
  const privateUrl =
    canManage && link !== undefined && link.tokenDigest === digest ? `${url}?token=${link.token}` : undefined;
  const active = administration?.feed.active;
  const sharedUrl = locked ? privateUrl : url;
  // The shop is on another domain, where browsers ignore `download`: its feed route names the file to save on request.
  const downloadUrl = sharedUrl === undefined ? undefined : `${sharedUrl}${locked ? '&' : '?'}download=1`;
  const copy = (value: string) => {
    const { clipboard } = navigator;
    if (clipboard === undefined) {
      toaster.create({ title: text('pages.feeds.copyFailed'), type: 'error' });
      return;
    }
    browserRuntime.runFork(
      Effect.tryPromise(clipboard.writeText.bind(clipboard, value)).pipe(
        Effect.timeout('5 seconds'),
        Effect.result,
        Effect.tap((result) =>
          Effect.sync(() => {
            if (Result.isFailure(result)) {
              toaster.create({ title: text('pages.feeds.copyFailed'), type: 'error' });
            } else {
              toaster.create({ title: text('pages.feeds.copied'), type: 'success' });
            }
          }),
        ),
      ),
    );
  };
  const change = (lock: boolean) => {
    setSaving(true);
    browserRuntime.runFork(
      changeFeed(lock, target, revision, legalEntityId, toaster, text, setLink).pipe(
        Effect.ensuring(Effect.sync(() => setSaving(false))),
      ),
    );
  };
  return (
    <div className="flex flex-wrap items-center justify-between gap-150 py-150">
      <div className="flex min-w-0 flex-col gap-50">
        <div className="flex items-center gap-100">
          <strong>{name}</strong>
          <ActivityBadge active={active} />
          <Badge severity={locked ? 'warning' : 'success'} size="sm">
            {text(locked ? 'pages.feeds.locked' : 'pages.feeds.public')}
          </Badge>
        </div>
        <span className="break-all text-fg-secondary text-sm">{privateUrl ?? url}</span>
        {privateUrl !== undefined && <StatusText status="warning">{text('pages.feeds.once')}</StatusText>}
        <DownloadNote active={active} url={downloadUrl} />
      </div>
      <div className="flex flex-wrap gap-100">
        <Button appearance="outline" onClick={() => copy(privateUrl ?? url)} severity="secondary" size="sm">
          {text('pages.feeds.copy')}
        </Button>
        <DownloadLink active={active} feed={target.feed} url={downloadUrl} />
        {canManage && locked && (
          <Button appearance="outline" disabled={saving} onClick={() => change(true)} severity="secondary" size="sm">
            {text('pages.feeds.rotate')}
          </Button>
        )}
        {canManage && (
          <Button disabled={saving} onClick={() => change(!locked)} severity="primary" size="sm">
            {text(locked ? 'pages.feeds.publish' : 'pages.feeds.lock')}
          </Button>
        )}
      </div>
      {settingsInvalid && <StatusText status="error">{text('pages.feeds.settingsInvalid')}</StatusText>}
      {administration !== undefined && (
        <FeedAdministrationPanel
          canManage={canManage}
          feed={administration.feed}
          legalEntityId={legalEntityId}
          name={name}
          readAt={administration.readAt}
          target={administration.target}
        />
      )}
    </div>
  );
};

const digestFor = (
  locks: readonly { readonly feed: string; readonly marketId?: string; readonly tokenDigest: string }[],
  marketId: string | null,
  feed: string,
) => locks.find((lock) => (lock.marketId ?? null) === marketId && lock.feed === feed)?.tokenDigest;

interface MarketFeedsProps {
  readonly base: string;
  readonly canManage: boolean;
  readonly legalEntityId: string;
  readonly locks: Parameters<typeof digestFor>[0];
  readonly revision: number;
  readonly storefrontAppId: string;
  readonly title: string;
}

/** The three feeds; only those of a market have settings and runs. */
const FeedRows = ({
  administration,
  base,
  canManage,
  legalEntityId,
  locks,
  marketId,
  revision,
  storefrontAppId,
}: Omit<MarketFeedsProps, 'title'> & {
  readonly administration?: Effect.Success<ReturnType<typeof feedsData.read>> | undefined;
  readonly marketId: string | null;
}) =>
  feeds.map(([feed, name]) => {
    const own = administration?.feeds.find((candidate) => candidate.feed === feed);
    const settingsInvalid = isInvalidFeedSettings(own);
    return (
      <FeedRow
        administration={
          administration === undefined || own === undefined || settingsInvalid || marketId === null
            ? undefined
            : { feed: own, readAt: administration.readAt, target: { feed, marketId, storefrontAppId } }
        }
        canManage={canManage}
        digest={digestFor(locks, marketId, feed)}
        key={feed}
        legalEntityId={legalEntityId}
        name={name}
        revision={revision}
        settingsInvalid={settingsInvalid}
        target={marketId === null ? { feed, storefrontAppId } : { feed, marketId, storefrontAppId }}
        url={`${base}/${feed}`}
      />
    );
  });

const MarketFeeds = ({ title, ...rows }: MarketFeedsProps & { readonly marketId: string }) => {
  const { text } = useMarketText();
  const { legalEntityId, marketId, storefrontAppId } = rows;
  const read = useSyncExternalStore(
    feedsData.subscribe,
    () => feedsData.snapshot({ legalEntityId, marketId, storefrontAppId }),
    () => pageDataPending,
  );
  useEffect(
    () => feedsData.ensure({ legalEntityId, marketId, storefrontAppId }),
    [legalEntityId, marketId, storefrontAppId],
  );
  const refresh = () => refreshAll(feedsData.refresh({ legalEntityId, marketId, storefrontAppId }));
  return (
    <SectionCard
      actions={
        <Button
          appearance="outline"
          disabled={read.state === 'pending' || read.refreshing}
          onClick={refresh}
          severity="secondary"
          size="sm"
        >
          {text('pages.feeds.refresh')}
        </Button>
      }
      title={title}
    >
      <p className="text-fg-secondary text-sm">{text('pages.feeds.activationHelp')}</p>
      {read.state === 'failed' && <LoadFailure message={text('pages.feeds.loadFailed')} onRetry={refresh} />}
      <FeedRows {...rows} administration={read.state === 'ready' ? read.value : undefined} />
    </SectionCard>
  );
};

const FeedList = ({ legalEntityId }: { readonly legalEntityId: string }) => {
  const { text } = useMarketText();
  const catalog = useCompanyData(marketCatalogData, legalEntityId);
  const storefronts = useCompanyData(storefrontsData, legalEntityId);
  const settings = useCompanyData(marketSettingsData, legalEntityId);
  const reload = () =>
    refreshAll(
      marketCatalogData.refresh(legalEntityId),
      storefrontsData.refresh(legalEntityId),
      marketSettingsData.refresh(legalEntityId),
    );
  if (catalog.state === 'pending' || storefronts.state === 'pending' || settings.state === 'pending') {
    return <StatusText>{text('eshops.loading')}</StatusText>;
  }
  if (
    catalog.state !== 'ready' ||
    storefronts.state !== 'ready' ||
    settings.state !== 'ready' ||
    settings.value.storefrontCatalogSettings === undefined
  ) {
    return <LoadFailure message={text('eshops.loadFailed')} onRetry={reload} />;
  }
  const { canManageCatalog, revision, storefrontCatalogSettings } = settings.value;
  const { associations, markets } = catalog.value;
  const { eshops } = eshopsOverview({
    associations,
    legalEntityId,
    markets,
    settings: settings.value.markets ?? [],
    storefronts: storefronts.value.applications,
    unnamed: (position) => text('eshops.unnamed', { position }),
  });
  const cards = eshops.flatMap((shop) => {
    const origin = storefrontUrl(shop.appId);
    const id = Schema.decodeUnknownOption(StorefrontAppIdSchema)(shop.appId);
    if (origin === undefined || Option.isNone(id)) {
      return [];
    }
    const locks = storefrontCatalogSettings[id.value]?.feedLocks ?? [];
    const entries =
      markets.length === 0 && !associations.some((association) => association.storefrontRef.appId === shop.appId)
        ? [{ code: 'CZ', locale: 'cs', marketId: null }]
        : shop.markets.filter((market) => market.channel === 'B2C');
    return entries.flatMap(({ code, locale, marketId }) => {
      if (locale === undefined) {
        return [];
      }
      const base = `${origin.replace(/\/$/u, '')}/api/feeds/${locale.split('-')[0]}`;
      const card = {
        base,
        canManage: canManageCatalog === true,
        legalEntityId,
        locks,
        revision,
        storefrontAppId: shop.appId,
      };
      const title = `${shop.name} · ${code}`;
      return [
        marketId === null ? (
          <SectionCard key={`${shop.appId}:cs`} title={title}>
            <FeedRows {...card} marketId={marketId} />
          </SectionCard>
        ) : (
          <MarketFeeds {...card} key={`${shop.appId}:${marketId}`} marketId={marketId} title={title} />
        ),
      ];
    });
  });
  return cards.length === 0 ? <EmptyState title={text('pages.feeds.empty')} /> : cards;
};

const FeedsPageContent = ({ context }: { readonly context: ModulePageProps['context'] }) => {
  const { text } = useMarketText();
  return (
    <div className="flex flex-col gap-300">
      <UltramodernRouteHead />
      <PageHeader description={text('pages.feeds.description')} title={text('pages.feeds.title')} />
      {context === undefined ? (
        <StatusText status="error">{text('eshops.forbidden')}</StatusText>
      ) : (
        <FeedList key={context.legalEntityId} legalEntityId={context.legalEntityId} />
      )}
      <Toaster />
    </div>
  );
};

export const FeedsPage = ({ context }: Partial<Pick<ModulePageProps, 'context'>>) => (
  <FederatedI18nBoundary
    defaultNamespace={NAMESPACE}
    fallbackLanguage="en"
    resources={commerceMarketCatalogI18nResources}
    supportedLanguages={['en', 'cs']}
  >
    <FeedsPageContent context={context} />
  </FederatedI18nBoundary>
);
export default FeedsPage;
