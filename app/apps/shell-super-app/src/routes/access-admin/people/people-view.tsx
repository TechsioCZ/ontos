import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Accordion } from '@techsio/ui-kit/molecules/accordion';
import { Dialog } from '@techsio/ui-kit/molecules/dialog';
import { useState } from 'react';

import { PeopleEditor } from './people-editor.tsx';
import type {
  PeopleCommand,
  PeopleFeedback,
  PeoplePendingChange,
  PeoplePersonView,
  PeopleProvenanceChangeView,
  PeopleProvenanceView,
  PeopleViewModel,
} from './people-view-model.ts';

const prefix = 'shell.accessAdmin.people';
const emptyLabel = 'shell.accessAdmin.common.none';

const ProvenanceChange = ({
  change,
  titleKey,
}: {
  readonly change: PeopleProvenanceChangeView;
  readonly titleKey: string;
}) => {
  const { t } = useModernI18n();
  return (
    <>
      <dt>{t(titleKey)}</dt>
      <dd>
        {change.state === 'unknown' ? (
          t(`${prefix}.provenance.unknown`)
        ) : (
          <dl className="grid gap-100">
            <dt>{t(`${prefix}.provenance.executor`)}</dt>
            <dd>
              {change.executor} · {t(`${prefix}.provenance.executorKind.${change.executorKind}`)} ·{' '}
              {t(`${prefix}.provenance.authMethod.${change.authMethod}`)}
            </dd>
            {change.impersonator === null ? null : (
              <>
                <dt>{t(`${prefix}.provenance.impersonator`)}</dt>
                <dd>{change.impersonator}</dd>
              </>
            )}
            <dt>{t(`${prefix}.provenance.requester`)}</dt>
            <dd>{change.requester ?? t(`${prefix}.provenance.noRequester`)}</dd>
            <dt>{t(`${prefix}.provenance.module`)}</dt>
            <dd>{change.module}</dd>
            <dt>{t(`${prefix}.provenance.recordedAt`)}</dt>
            <dd>{change.recordedAtLabel}</dd>
          </dl>
        )}
      </dd>
    </>
  );
};

/** Who an access row is attributed to and who really changed it: evidence for an audit, never an approval. */
const Provenance = ({ provenance }: { readonly provenance: PeopleProvenanceView | null }) => {
  const { t } = useModernI18n();
  return provenance === null ? null : (
    <Accordion collapsible>
      <Accordion.Item value="provenance">
        <Accordion.Header>
          <Accordion.Title>{t(`${prefix}.provenance.title`)}</Accordion.Title>
          <Accordion.Indicator />
        </Accordion.Header>
        <Accordion.Content>
          <dl className="grid gap-100">
            <dt>{t(`${prefix}.provenance.attributedTo`)}</dt>
            <dd>{provenance.attributedTo}</dd>
            <ProvenanceChange change={provenance.created} titleKey={`${prefix}.provenance.created`} />
            {provenance.ended === null ? null : (
              <ProvenanceChange change={provenance.ended} titleKey={`${prefix}.provenance.ended`} />
            )}
          </dl>
          <p>{t(`${prefix}.provenance.evidenceOnly`)}</p>
        </Accordion.Content>
      </Accordion.Item>
    </Accordion>
  );
};

const PersonDetails = ({
  busy,
  onPreview,
  person,
}: {
  readonly busy: boolean;
  readonly onPreview: (change: PeoplePendingChange) => void;
  readonly person: PeoplePersonView;
}) => {
  const { t } = useModernI18n();
  return (
    <li className="grid gap-200">
      <h3 className="text-xl">{person.label}</h3>
      {person.suspended ? <Badge severity="warning">{t(`${prefix}.status.suspended`)}</Badge> : null}
      <h4 className="text-lg">{t(`${prefix}.companyMemberships`)}</h4>
      {person.memberships.length === 0 ? (
        <p>{t(`${prefix}.noCompany`)}</p>
      ) : (
        <ul className="grid gap-150">
          {person.memberships.map((membership) => (
            <li className="flex flex-wrap gap-150" key={membership.id}>
              <span>{membership.scope}</span>
              <Badge appearance="outline" severity="neutral">
                {t(`${prefix}.kind.${membership.kind}`)}
              </Badge>
              <Badge severity={membership.status === 'active' ? 'info' : 'warning'}>
                {t(`${prefix}.status.${membership.status}`)}
              </Badge>
              <span>
                {membership.expiryLabel === null
                  ? t(`${prefix}.noExpiry`)
                  : t('shell.accessAdmin.deadline.expiresAt', { date: membership.expiryLabel })}
              </span>
              <Provenance provenance={membership.provenance} />
            </li>
          ))}
        </ul>
      )}
      {person.soleOwnerScopes.length > 0 ? (
        <div>
          <StatusText showIcon status="warning">
            {t(`${prefix}.lastOwnerTransfer`)}
          </StatusText>
          <ul>
            {person.soleOwnerScopes.map((scope) => (
              <li key={scope}>{scope}</li>
            ))}
          </ul>
          <p>{t(`${prefix}.transferUnavailable`)}</p>
        </div>
      ) : null}
      <h4 className="text-lg">{t(`${prefix}.roles`)}</h4>
      {person.assignments.length === 0 ? (
        <p>{t(emptyLabel)}</p>
      ) : (
        <ul className="grid gap-150">
          {person.assignments.map((assignment) => (
            <li className="grid gap-150" key={assignment.id}>
              <p>
                {assignment.role} · {assignment.scope}
              </p>
              <Badge appearance="outline" severity="neutral">
                {t(`${prefix}.status.${assignment.status}`)}
              </Badge>
              <p>
                {assignment.expiryLabel === null
                  ? t(`${prefix}.noExpiry`)
                  : t('shell.accessAdmin.deadline.expiresAt', { date: assignment.expiryLabel })}
              </p>
              <Provenance provenance={assignment.provenance} />
              {assignment.delegatedLimits === null ? null : (
                <div>
                  <p>{t(`${prefix}.delegationCeiling`)}</p>
                  <dl>
                    <dt>{t(`${prefix}.permissions`)}</dt>
                    <dd>{assignment.delegatedLimits.capabilities.join(', ')}</dd>
                    <dt>{t(`${prefix}.amountMinor`)}</dt>
                    <dd>{assignment.delegatedLimits.amount ?? t(`${prefix}.noAmountLimit`)}</dd>
                    <dt>{t(`${prefix}.endDate`)}</dt>
                    <dd>{assignment.delegatedLimits.expiryLabel}</dd>
                  </dl>
                </div>
              )}
              <Button
                aria-label={t('shell.accessAdmin.accessible.removeRoleNamed', {
                  person: person.label,
                  role: assignment.role,
                })}
                disabled={busy || !assignment.canRemove}
                onClick={() =>
                  onPreview({
                    command: { assignmentId: assignment.id, kind: 'remove-role' },
                    facts: [
                      person.label,
                      assignment.role,
                      assignment.scope,
                      t(`${prefix}.membershipHelp`),
                      ...(person.soleOwnerScopes.length > 0 ? [t(`${prefix}.lastOwnerTransfer`)] : []),
                    ],
                    titleKey: `${prefix}.confirmRemove`,
                  })
                }
                severity="secondary"
                type="button"
              >
                {t(`${prefix}.removeRole`)}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <h4 className="text-lg">{t(`${prefix}.teams`)}</h4>
      {person.teams.length === 0 ? (
        <p>{t(emptyLabel)}</p>
      ) : (
        <ul className="grid gap-150">
          {person.teams.map((team) => (
            <li key={team.id}>
              <p>
                {team.label} · {team.scope}
              </p>
              <Button
                disabled={busy || !team.canRemove}
                onClick={() =>
                  onPreview({
                    command: { action: 'leave', kind: 'team', personId: person.id, teamId: team.id },
                    facts: [person.label, team.label, team.scope],
                    titleKey: `${prefix}.teamRemove`,
                  })
                }
                severity="secondary"
                type="button"
              >
                {t(`${prefix}.teamRemove`)}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <h4 className="text-lg">{t(`${prefix}.delegation`)}</h4>
      {person.delegations.length === 0 ? (
        <p>{t(emptyLabel)}</p>
      ) : (
        <ul className="grid gap-200">
          {person.delegations.map((delegation) => (
            <li className="grid gap-150" key={delegation.id}>
              <dl className="grid gap-150">
                <dt>{t(`${prefix}.delegatedManager`)}</dt>
                <dd>{delegation.manager}</dd>
                <dt>{t(`${prefix}.scope`)}</dt>
                <dd>{delegation.scope}</dd>
                <dt>{t(`${prefix}.delegationPeople`)}</dt>
                <dd>{delegation.people.join(', ')}</dd>
                <dt>{t(`${prefix}.delegationRoles`)}</dt>
                <dd>{delegation.roles.join(', ')}</dd>
                <dt>{t(`${prefix}.permissions`)}</dt>
                <dd>{delegation.capabilities.join(', ')}</dd>
                <dt>{t(`${prefix}.amountMinor`)}</dt>
                <dd>{delegation.amount ?? t(`${prefix}.noAmountLimit`)}</dd>
                <dt>{t(`${prefix}.endDate`)}</dt>
                <dd>{delegation.expiryLabel}</dd>
              </dl>
              <Badge appearance="outline" severity="neutral">
                {t(`${prefix}.status.${delegation.status}`)}
              </Badge>
              <p>{t(`${prefix}.delegationHelp`)}</p>
              <Button
                disabled={busy || !delegation.canRevoke}
                onClick={() =>
                  onPreview({
                    command: { delegationId: delegation.id, kind: 'revoke-delegation' },
                    facts: [
                      delegation.manager,
                      delegation.scope,
                      ...delegation.people,
                      ...delegation.roles,
                      ...delegation.capabilities,
                    ],
                    titleKey: `${prefix}.delegationRevoke`,
                  })
                }
                severity="secondary"
                type="button"
              >
                {t(`${prefix}.delegationRevoke`)}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
};

export const PeopleView = ({
  feedback,
  model,
  onCommand,
  onNextPage,
  onRefresh,
}: {
  readonly feedback: PeopleFeedback;
  readonly model: PeopleViewModel;
  readonly onCommand: (command: PeopleCommand, revision: string) => void;
  readonly onNextPage: () => void;
  readonly onRefresh: () => void;
}) => {
  const { t } = useModernI18n();
  const [pending, setPending] = useState<(PeoplePendingChange & { readonly revision: string }) | null>(null);
  const busy = feedback === 'saving';
  const writesAvailable =
    model.writes.assign ||
    model.writes.delegate ||
    model.writes.team ||
    model.people.some(
      (person) =>
        person.assignments.some((assignment) => assignment.canRemove) ||
        person.teams.some((team) => team.canRemove) ||
        person.delegations.some((delegation) => delegation.canRevoke),
    );
  const preview = (change: PeoplePendingChange) => setPending({ ...change, revision: model.revision });
  const stale = pending !== null && pending.revision !== model.revision;
  return (
    <section aria-label={t(`${prefix}.title`)} className="grid w-full max-w-5xl gap-300">
      <p>{t(`${prefix}.description`)}</p>
      <p>{t('shell.accessAdmin.description')}</p>
      <StatusText showIcon status="default">
        {t(`${prefix}.membershipHelp`)}
      </StatusText>
      {writesAvailable ? null : (
        <StatusText showIcon status="warning">
          {t(`${prefix}.previewOnly`)}
        </StatusText>
      )}
      {feedback === 'idle' ? null : (
        <StatusText aria-live="polite" status={feedback === 'saved' ? 'success' : 'warning'}>
          {t(feedback === 'invalid' ? `${prefix}.invalid` : `shell.accessAdmin.common.${feedback}`)}
        </StatusText>
      )}
      <Button disabled={busy} onClick={onRefresh} severity="secondary" type="button">
        {t('shell.accessAdmin.common.refresh')}
      </Button>
      {model.people.length === 0 ? (
        <StatusText>{t(`${prefix}.empty`)}</StatusText>
      ) : (
        <ul aria-label={t('shell.accessAdmin.accessible.peopleList')} className="grid gap-300">
          {model.people.map((person) => (
            <PersonDetails busy={busy} key={person.id} onPreview={preview} person={person} />
          ))}
        </ul>
      )}
      {model.hasMore ? (
        <Button disabled={busy} onClick={onNextPage} severity="secondary" type="button">
          {t(`${prefix}.nextPage`)}
        </Button>
      ) : null}
      {model.scopes.length > 0 ? <PeopleEditor busy={busy} model={model} onPreview={preview} /> : null}
      <Dialog
        actions={
          <>
            <Button disabled={busy} onClick={() => setPending(null)} severity="secondary" type="button">
              {t('shell.accessAdmin.common.cancel')}
            </Button>
            <Button
              disabled={busy || stale || pending === null || !writesAvailable || feedback === 'conflict'}
              onClick={() => {
                if (pending !== null && !stale && !busy && writesAvailable && feedback !== 'conflict') {
                  onCommand(pending.command, pending.revision);
                  setPending(null);
                }
              }}
              type="button"
            >
              {t('shell.accessAdmin.common.confirm')}
            </Button>
          </>
        }
        closeOnEscape={!busy}
        closeOnInteractOutside={!busy}
        customTrigger
        hideCloseButton
        onOpenChange={({ open }) => {
          if (!open && !busy) {
            setPending(null);
          }
        }}
        open={pending !== null}
        title={t(pending?.titleKey ?? `${prefix}.title`)}
      >
        <ul className="grid gap-150">
          {pending?.facts.map((fact, index) => (
            <li key={`${index}-${fact}`}>{fact}</li>
          ))}
        </ul>
        {stale ? <StatusText status="warning">{t('shell.accessAdmin.common.stalePreview')}</StatusText> : null}
      </Dialog>
    </section>
  );
};
