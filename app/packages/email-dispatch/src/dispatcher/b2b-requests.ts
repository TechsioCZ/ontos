import { PgClient } from '@effect/sql-pg';
import { DateTime, Effect, Schema } from 'effect';

import type { PlannedEmail } from './contract.ts';
import type { DeliveryScope } from './scope.ts';
import { escapeHtml } from './templates.ts';

const B2B_TITLE_PREFIX = 'Žádost o B2B účet: ';
const B2B_REJECTION_PREFIX = 'B2B účet zamítnut:';

export const B2bRejectedRequestRowSchema = Schema.Struct({
  email: Schema.String,
  message: Schema.String,
  rejectionReason: Schema.String,
  taskId: Schema.String.pipe(Schema.brand('B2bRequestTaskId')),
  title: Schema.String,
  updatedAt: Schema.DateTimeUtcFromString,
});
export type B2bRejectedRequest = typeof B2bRejectedRequestRowSchema.Type;

/** Reads committed cancelled B2B registration tasks in the dispatcher's RLS scope. */
export const readB2bRejectedRequests = Effect.fn('B2bRequests.readRejected')(function* readRejected(
  scope: DeliveryScope,
  taskIds: readonly string[],
) {
  if (taskIds.length === 0) {
    return [];
  }
  const sql = yield* PgClient.PgClient;
  const rows = yield* sql<{ readonly request: unknown }>`
    select json_build_object(
      'email', coalesce(t->'storefrontInquiry'->>'email', ''),
      'message', coalesce(t->'storefrontInquiry'->>'message', t->>'description', ''),
      'rejectionReason', coalesce((
        select c->>'text'
        from jsonb_array_elements(coalesce(t->'comments', '[]'::jsonb)) c
        where c->>'text' like 'B2B účet zamítnut:%'
        order by c->>'createdAt' desc
        limit 1
      ), ''),
      'taskId', t->'ref'->>'resourceId',
      'title', t->>'title',
      'updatedAt', to_char((t->>'updatedAt')::timestamptz at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    ) as "request"
    from work_tasks.work_states s,
      jsonb_array_elements(coalesce(s.state->'tasks', '[]'::jsonb)) t
    where s.tenant_id = ${scope.tenantId}::uuid and s.legal_entity_id = ${scope.legalEntityId}::uuid
      and t->'ref'->>'resourceId' in ${sql.in(taskIds)}
      and t->>'state' = 'CANCELLED'
      and t->>'title' like ${`${B2B_TITLE_PREFIX}%`}
    order by t->>'updatedAt', t->'ref'->>'resourceId'`;
  return yield* Effect.forEach(rows, (row) => Schema.decodeUnknownEffect(B2bRejectedRequestRowSchema)(row.request), {
    concurrency: 1,
  });
});

const lineValue = (source: string, label: string): string | undefined => {
  const prefix = `${label}:`;
  const line = source
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  const value = line?.slice(prefix.length).trim();
  return value === undefined || value === '' ? undefined : value;
};

/** Czech rejection e-mail telling the applicant that the B2C account remains active. */
export const planB2bRejectionEmail = (
  request: B2bRejectedRequest,
  options: {
    readonly legalEntityId: string;
    readonly storefrontName: 'AKROS' | 'ŠroubShop';
    readonly tenantId: string;
  },
): PlannedEmail | null => {
  const recipient = request.email.trim();
  if (recipient === '') {
    return null;
  }
  const company =
    lineValue(request.message, 'Firma') ??
    (request.title.startsWith(B2B_TITLE_PREFIX) ? request.title.slice(B2B_TITLE_PREFIX.length).trim() : '');
  const contact = lineValue(request.message, 'Kontaktní osoba');
  const rejectionReason = request.rejectionReason.replace(B2B_REJECTION_PREFIX, '').trim();
  const subject = `Žádost o B2B účet byla zamítnuta – ${options.storefrontName}`;
  const text = [
    contact === undefined ? 'Dobrý den,' : `Dobrý den, ${contact},`,
    '',
    company === ''
      ? 'Vaše žádost o B2B účet byla zamítnuta.'
      : `Vaše žádost o B2B účet pro firmu ${company} byla zamítnuta.`,
    ...(rejectionReason === '' ? [] : [`Důvod zamítnutí: ${rejectionReason}`]),
    '',
    'Váš B2C zákaznický účet zůstává založený a můžete ho dál používat.',
    '',
    'S pozdravem,',
    options.storefrontName,
  ].join('\n');
  const html =
    `<!doctype html><html lang="cs"><meta charset="utf-8"><title>${escapeHtml(subject)}</title>` +
    `<body style="font-family:Arial,Helvetica,sans-serif;color:#18181b;line-height:1.5">` +
    `<p>${escapeHtml(text).replaceAll('\n', '<br>')}</p></body></html>`;
  return {
    dedupeKey: `b2b-request:${request.taskId}`,
    event: 'B2B_REQUEST_REJECTED',
    eventAt: DateTime.formatIso(request.updatedAt),
    eventLabel: 'B2B žádost zamítnuta',
    html,
    legalEntityId: options.legalEntityId,
    recipient,
    source: 'b2b-request',
    subject,
    subjectId: request.taskId,
    subjectNumber: '',
    tenantId: options.tenantId,
    text,
  };
};
