// The administration of one product feed: whether it is on, its settings, its next and last run. Every command names
// one feed and that feed's own revision, and none touches the link lock.
import {
  formatDateTime,
  formatNumber,
  saveLabelsFor,
  SaveBar,
  UnsavedChangesDialog,
  useRecordDraft,
  useUnsavedChangesGuard,
} from '@app/admin-ui';
import { FormInput } from '@app/admin-ui/form-controls';
import { SelectTemplate } from '@app/admin-ui/select-template';
import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import { FeedSettingsSchema, FeedSourceDomainSchema } from '@app/merchandise-storefront-contracts/feed-settings';
import type { InvalidFeedSettings } from '@app/merchandise-storefront-contracts/feed-settings';
import { useBlocker } from '@modern-js/plugin-tanstack/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { useToast } from '@techsio/ui-kit/molecules/toast';
import { DateTime, Duration, Effect, Equal, Option, Schema } from 'effect';
import { useState } from 'react';
import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
import { CategoryMappings, ExcludedItems } from './feed-lists.tsx';
import type { FeedSettingsDraft } from './feed-lists.tsx';
import { failureText, useMarketText } from './market-ui.tsx';
import { feedsData, refreshAll, requestFeedRun, saveFeedSettings } from './page-data.ts';
import type { FeedTarget, WriteFailure } from './page-data.ts';

type Feeds = Effect.Success<ReturnType<typeof feedsData.read>>;
export type FeedAdministration = Exclude<Feeds['feeds'][number], InvalidFeedSettings>;
type Text = ReturnType<typeof useMarketText>['text'];

export interface FeedAdministrationProps {
  readonly canManage: boolean;
  readonly feed: FeedAdministration;
  readonly legalEntityId: string;
  readonly name: string;
  readonly readAt: Feeds['readAt'];
  readonly target: FeedTarget;
}

const isProposal = Schema.is(ActionProposalAcceptedSchema);
const isSourceDomain = Schema.is(FeedSourceDomainSchema);
const moment = (at: DateTime.Utc) => at.pipe(DateTime.formatIso, formatDateTime);
const feedFailure = (text: Text, reason: WriteFailure) =>
  reason === 'conflict' ? text('pages.feeds.conflict') : failureText(text, reason);

const nextRunText = (
  { active, lastRun, nextRunAt, runRequestedAt }: FeedAdministration,
  readAt: DateTime.Utc,
  text: Text,
) => {
  if (!active) {
    return text('pages.feeds.status.nextInactive');
  }
  if (
    runRequestedAt !== undefined &&
    (lastRun === undefined || DateTime.isGreaterThan(runRequestedAt, lastRun.startedAt))
  ) {
    return text('pages.feeds.status.nextRequested', { at: moment(runRequestedAt) });
  }
  if (lastRun?.result === 'FAILED') {
    return text('pages.feeds.status.nextRetry');
  }
  if (nextRunAt === undefined) {
    return text('pages.feeds.status.nextUnknown');
  }
  return DateTime.isLessThanOrEqualTo(nextRunAt, readAt) ? text('pages.feeds.status.nextSoon') : moment(nextRunAt);
};

const RunProblems = ({ run }: { readonly run: NonNullable<FeedAdministration['lastRun']> }) => {
  const { text } = useMarketText();
  const [open, setOpen] = useState(false);
  const total = run.counts.problems;
  if (run.problems.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-col items-start gap-100">
      <Button appearance="outline" onClick={() => setOpen(!open)} severity="secondary" size="sm">
        {open ? text('pages.feeds.problems.hide') : text('pages.feeds.problems.show', { total })}
      </Button>
      {open && (
        <ul className="w-full divide-y divide-border-primary/60 text-sm">
          {run.problems.map(({ name, productId, reason, sku, variantId }) => (
            <li
              className="flex flex-wrap justify-between gap-150 py-100"
              key={`${productId}|${variantId ?? ''}|${reason}`}
            >
              <span>
                <span className="font-medium">{name}</span>
                <span className="text-fg-secondary"> · {sku ?? variantId ?? productId}</span>
              </span>
              <span>{text(`pages.feeds.problems.${reason}`)}</span>
            </li>
          ))}
        </ul>
      )}
      {open && total > run.problems.length && (
        <p className="text-fg-secondary text-sm">
          {text('pages.feeds.problems.truncated', { shown: run.problems.length, total })}
        </p>
      )}
    </div>
  );
};

const RunStatus = ({ feed, readAt }: Pick<FeedAdministrationProps, 'feed' | 'readAt'>) => {
  const { text } = useMarketText();
  const { lastRun, lastRunInvalid } = feed;
  const noRun = text(lastRunInvalid === true ? 'pages.feeds.status.lastRunInvalid' : 'pages.feeds.status.never');
  return (
    <div className="flex flex-col gap-100 text-sm">
      <p>
        {text('pages.feeds.status.nextRun')}: {nextRunText(feed, readAt, text)}
      </p>
      <div className="flex flex-wrap items-center gap-100">
        <span>
          {text('pages.feeds.status.lastRun')}: {lastRun === undefined ? noRun : moment(lastRun.finishedAt)}
        </span>
        {lastRun !== undefined && (
          <Badge severity={lastRun.result === 'SUCCEEDED' ? 'success' : 'danger'} size="sm">
            {text(`pages.feeds.status.${lastRun.result}`)}
          </Badge>
        )}
      </div>
      {lastRun?.failure !== undefined && <StatusText status="error">{lastRun.failure}</StatusText>}
      {lastRun?.notes?.map((note) => (
        <StatusText key={note} status="warning">
          {text(`pages.feeds.notes.${note}`)}
        </StatusText>
      ))}
      {lastRun !== undefined && (
        <p className="text-fg-secondary">
          {(['offers', 'products', 'excluded', 'problems'] as const)
            .map((count) => [text(`pages.feeds.status.${count}`), formatNumber(lastRun.counts[count])].join(': '))
            .join(' · ')}
        </p>
      )}
      {lastRun !== undefined && <RunProblems run={lastRun} />}
    </div>
  );
};

const INTERVALS = [15, 30, 60, 120, 180, 360, 720, 1440];
const intervalText = (minutes: number, text: Text) => {
  const hours = Duration.toHours(Duration.minutes(minutes));
  if (!Number.isInteger(hours)) {
    return text('pages.feeds.settings.minutes', { value: minutes });
  }
  if (hours === 1) {
    return text('pages.feeds.settings.hour');
  }
  return text(hours < 5 ? 'pages.feeds.settings.hoursFew' : 'pages.feeds.settings.hours', { value: hours });
};

const settingsOf = (feed: FeedAdministration): FeedSettingsDraft => ({
  categoryMapping: feed.categoryMapping,
  excludedItems: feed.excludedItems,
  refreshMinutes: feed.refreshMinutes,
  sourceDomain: feed.sourceDomain,
});

/** Only what differs from the confirmed settings is sent: a list is replaced whole. */
const changedSettings = (value: FeedSettingsDraft, confirmed: FeedSettingsDraft) => {
  const changed: { -readonly [Key in keyof FeedSettingsDraft]?: FeedSettingsDraft[Key] } = {};
  if (!Equal.equals(value.categoryMapping, confirmed.categoryMapping)) {
    changed.categoryMapping = value.categoryMapping;
  }
  if (!Equal.equals(value.excludedItems, confirmed.excludedItems)) {
    changed.excludedItems = value.excludedItems;
  }
  if (value.refreshMinutes !== confirmed.refreshMinutes) {
    changed.refreshMinutes = value.refreshMinutes;
  }
  if (value.sourceDomain !== confirmed.sourceDomain) {
    changed.sourceDomain = value.sourceDomain;
  }
  return changed;
};

const FeedSettingsForm = ({
  canManage,
  feed,
  legalEntityId,
  name,
  target,
}: Omit<FeedAdministrationProps, 'readAt'>) => {
  const { language, text } = useMarketText();
  const toaster = useToast();
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const refresh = feedsData.refresh({
    legalEntityId,
    marketId: target.marketId,
    storefrontAppId: target.storefrontAppId,
  });
  const record = useRecordDraft<FeedSettingsDraft, never>({
    isValid: (value) =>
      canManage && Option.isSome(Schema.decodeUnknownOption(FeedSettingsSchema)({ ...value, active: feed.active })),
    refresh,
    revision: feed.revision,
    runtime: browserRuntime,
    save: (value, revision, confirmed) =>
      saveFeedSettings(target, changedSettings(value, confirmed), revision).pipe(
        Effect.map((outcome) => {
          refreshAll(refresh);
          if (!outcome.ok) {
            setFailure(outcome.reason);
            // The save bar says why, also when Save came from the question on leaving.
            setOpen(true);
            return outcome.reason === 'conflict' ? ('conflict' as const) : ('failed' as const);
          }
          if (isProposal(outcome.value)) {
            return 'proposed' as const;
          }
          toaster.create({ title: text('pages.feeds.saved'), type: 'success' });
          return outcome.value.revision;
        }),
      ),
    server: settingsOf(feed),
  });
  const blocker = useBlocker({ enableBeforeUnload: false, shouldBlockFn: () => record.dirty, withResolver: true });
  const guard = useUnsavedChangesGuard({ draft: record, navigation: blocker, onDiscard: record.discard });
  const { draft, reloadLatest: handleReload, save: handleSave } = record;
  const labels = saveLabelsFor(language);
  const disabled = !canManage || record.status === 'saving';
  const change = (next: Partial<FeedSettingsDraft>) => record.setDraft((current) => ({ ...current, ...next }));
  const intervals = INTERVALS.includes(draft.refreshMinutes)
    ? INTERVALS
    : [...INTERVALS, draft.refreshMinutes].toSorted((left, right) => left - right);
  return (
    <div className="flex flex-col gap-200">
      <div className="flex flex-wrap items-center gap-100">
        <Button appearance="outline" onClick={() => setOpen(!open)} severity="secondary" size="sm">
          {text(open ? 'pages.feeds.settings.hide' : 'pages.feeds.settings.show')}
        </Button>
        {!open && record.dirty && <StatusText size="sm">{labels.unsaved}</StatusText>}
      </div>
      {open && (
        <div className="flex flex-col gap-250">
          <div className="grid gap-150 sm:grid-cols-3">
            <SelectTemplate
              disabled={disabled}
              items={intervals.map((minutes) => ({ label: intervalText(minutes, text), value: String(minutes) }))}
              label={text('pages.feeds.settings.interval')}
              name={`feed-interval-${target.feed}`}
              onValueChange={({ value: [minutes] }) => {
                if (minutes !== undefined) {
                  change({ refreshMinutes: Number(minutes) });
                }
              }}
              size="sm"
              value={[String(draft.refreshMinutes)]}
            />
            <SelectTemplate
              disabled={disabled}
              helpText={text('pages.feeds.settings.domainHelp')}
              items={feed.sourceDomains.map(({ domain, origin }) => ({
                label: [text(`pages.feeds.settings.${domain}`), ...(origin === undefined ? [] : [origin])].join(' · '),
                value: domain,
              }))}
              label={text('pages.feeds.settings.domain')}
              name={`feed-domain-${target.feed}`}
              onValueChange={({ value: [sourceDomain] }) => {
                if (isSourceDomain(sourceDomain)) {
                  change({ sourceDomain });
                }
              }}
              size="sm"
              value={[draft.sourceDomain]}
            />
            <FormInput
              helpText={text('pages.feeds.settings.priceHelp')}
              label={text('pages.feeds.settings.price')}
              name={`feed-price-${target.feed}`}
              readOnly
              size="sm"
              value={text('pages.feeds.settings.priceValue')}
            />
          </div>
          <ExcludedItems
            disabled={disabled}
            items={draft.excludedItems}
            legalEntityId={legalEntityId}
            name={name}
            onChange={(excludedItems) => change({ excludedItems })}
          />
          <CategoryMappings
            disabled={disabled}
            items={draft.categoryMapping}
            legalEntityId={legalEntityId}
            name={name}
            onChange={(categoryMapping) => change({ categoryMapping })}
          />
          {canManage && (
            <SaveBar
              error={failure === null ? null : feedFailure(text, failure)}
              labels={labels}
              onReloadLatest={handleReload}
              onSave={handleSave}
              size="sm"
              status={record.status}
            />
          )}
        </div>
      )}
      <UnsavedChangesDialog labels={labels} prompt={guard.prompt} />
    </div>
  );
};

/** Sends one command of one feed, says how it ended and reads the feeds again. */
const sendCommand = Effect.fn('Feeds.sendCommand')(function* sendCommand(
  command: ReturnType<typeof requestFeedRun>,
  refresh: Effect.Effect<void>,
  done: string,
  toaster: ReturnType<typeof useToast>,
  text: Text,
) {
  const outcome = yield* command;
  if (!outcome.ok) {
    toaster.create({ title: feedFailure(text, outcome.reason), type: 'error' });
  } else if (isProposal(outcome.value)) {
    toaster.create({ title: text('eshops.listing.proposed'), type: 'warning' });
  } else {
    toaster.create({ title: done, type: 'success' });
  }
  yield* refresh;
});

export const FeedAdministrationPanel = ({
  canManage,
  feed,
  legalEntityId,
  name,
  readAt,
  target,
}: FeedAdministrationProps) => {
  const { text } = useMarketText();
  const toaster = useToast();
  const [sending, setSending] = useState(false);
  const { active, revision } = feed;
  const send = (command: ReturnType<typeof requestFeedRun>, done: string) => {
    setSending(true);
    const refresh = feedsData.refresh({
      legalEntityId,
      marketId: target.marketId,
      storefrontAppId: target.storefrontAppId,
    });
    browserRuntime.runFork(
      sendCommand(command, refresh, done, toaster, text).pipe(Effect.ensuring(Effect.sync(() => setSending(false)))),
    );
  };
  return (
    <div className="flex w-full flex-col gap-150">
      <RunStatus feed={feed} readAt={readAt} />
      {canManage && (
        <div className="flex flex-wrap gap-100">
          <Button
            appearance="outline"
            disabled={sending || !active}
            onClick={() => send(requestFeedRun(target, revision), text('pages.feeds.runRequested', { name }))}
            severity="secondary"
            size="sm"
          >
            {text('pages.feeds.run')}
          </Button>
          <Button
            appearance="outline"
            disabled={sending}
            onClick={() =>
              send(
                saveFeedSettings(target, { active: !active }, revision),
                text(active ? 'pages.feeds.deactivated' : 'pages.feeds.activated', { name }),
              )
            }
            severity={active ? 'danger' : 'primary'}
            size="sm"
          >
            {text(active ? 'pages.feeds.deactivate' : 'pages.feeds.activate')}
          </Button>
        </div>
      )}
      <FeedSettingsForm canManage={canManage} feed={feed} legalEntityId={legalEntityId} name={name} target={target} />
    </div>
  );
};
