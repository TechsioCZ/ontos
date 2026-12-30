// "Revize" of the market detail: every definition revision, newest first, with what it changed. The revisions are
// history nobody needs to work with the market, so the page loads them when the section is opened.
import type { PageDataSnapshot } from '@app/shared-contracts/page-data';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Accordion } from '@techsio/ui-kit/molecules/accordion';
import type { MarketHistoryResponse } from '../../shared/apis/market-history.ts';
import { definitionPeriodText } from './definition-text.ts';
import { revisionRows } from './market-detail-model.ts';
import type { RevisionRow } from './market-detail-model.ts';
import { LoadFailure, useMarketText } from './market-ui.tsx';

const REVISIONS = 'revisions';

const RevisionList = ({
  currentRevision,
  rows,
}: {
  readonly currentRevision: number;
  readonly rows: readonly RevisionRow[];
}) => {
  const { text } = useMarketText();
  const summary = (row: RevisionRow) => {
    if (row.revision === 1) {
      return text('detail.revisions.created');
    }
    return row.changes.length === 0
      ? text('detail.revisions.unchanged')
      : text('detail.revisions.changed', {
          changes: row.changes.map((change) => text(`detail.revisions.change.${change}`)).join(', '),
        });
  };
  return (
    <ol className="divide-y divide-border-primary/60">
      {rows.map((row) => (
        <li className="flex flex-col gap-50 py-150" key={row.revision}>
          <span className="flex flex-wrap items-center gap-100 font-medium text-sm">
            {text('detail.revisions.revision', { revision: row.revision })}
            {row.revision === currentRevision && (
              <Badge severity="info" size="sm">
                {text('detail.revisions.current')}
              </Badge>
            )}
          </span>
          <span className="text-fg-secondary text-sm">{summary(row)}</span>
          <span className="text-sm">
            {row.definition.purpose} · {row.definition.channels.join(', ')} ·{' '}
            {row.definition.supportedLocales.join(', ')} · {definitionPeriodText(row.definition, text)}
          </span>
        </li>
      ))}
    </ol>
  );
};

export const RevisionsSection = <E,>({
  currentRevision,
  history,
  onOpenChange,
  onRetry,
  open,
}: {
  readonly currentRevision: number;
  readonly history: PageDataSnapshot<MarketHistoryResponse, E>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onRetry: () => void;
  readonly open: boolean;
}) => {
  const { text } = useMarketText();
  const handleChange = (opened: readonly string[]) => onOpenChange(opened.includes(REVISIONS));
  return (
    <Accordion collapsible multiple={false} onChange={handleChange} value={open ? [REVISIONS] : []}>
      <Accordion.Item value={REVISIONS}>
        <Accordion.Header aria-level={2}>
          <Accordion.Title>{text('detail.revisions.title')}</Accordion.Title>
          <Accordion.Indicator />
        </Accordion.Header>
        <Accordion.Content>
          {open && history.state === 'pending' && <StatusText>{text('detail.loading')}</StatusText>}
          {open && history.state === 'failed' && <LoadFailure message={text('detail.loadFailed')} onRetry={onRetry} />}
          {open && history.state === 'ready' && (
            <RevisionList currentRevision={currentRevision} rows={revisionRows(history.value)} />
          )}
        </Accordion.Content>
      </Accordion.Item>
    </Accordion>
  );
};
