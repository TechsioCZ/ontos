// The company owns the sender identity; deployment settings may override its address.
import { Config, ConfigProvider, Effect, Option, Schema } from 'effect';

import type { EmailEnvironment, EmailTransportRuntime } from '../transport-runtime.ts';
import type { AgendaRecipientInput, PlannedEmail } from './contract.ts';
import { AKROS_LEGAL_ENTITY_ID, OBCHODNI_FIRMA_LEGAL_ENTITY_ID, SIAMPARK_LEGAL_ENTITY_ID } from './contract.ts';
import { companyDisplayName } from './templates.ts';

const SenderOverrideKeySchema = Schema.Literals([
  'AKROS_CUSTOMER_ORDER_EMAIL_FROM',
  'AKROS_EMAIL_FROM',
  'OBCHODNI_FIRMA_EMAIL_FROM',
  'SIAMPARK_EMAIL_FROM',
]);
interface KnownSender {
  readonly defaultAddress: string;
  readonly displayName: string;
  readonly envKey: typeof SenderOverrideKeySchema.Type;
}
/** The company the AKROS storefront sells for is deployment configuration (ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID). */
const akrosStorefrontSender: KnownSender = {
  defaultAddress: 'eshop@akros.demo',
  displayName: 'AKROS e-shop',
  envKey: 'AKROS_CUSTOMER_ORDER_EMAIL_FROM',
};
const knownSenders = new Map<string, KnownSender>([
  [
    AKROS_LEGAL_ENTITY_ID,
    { defaultAddress: 'eshop@sroubarna.demo', displayName: 'ŠroubShop e-shop', envKey: 'AKROS_EMAIL_FROM' },
  ],
  [
    OBCHODNI_FIRMA_LEGAL_ENTITY_ID,
    {
      defaultAddress: 'ucetni@demo.ontos',
      displayName: 'Obchodní firma – účtárna',
      envKey: 'OBCHODNI_FIRMA_EMAIL_FROM',
    },
  ],
  [
    SIAMPARK_LEGAL_ENTITY_ID,
    {
      defaultAddress: 'finance@najempark.demo',
      displayName: 'Nájempark – finanční oddělení',
      envKey: 'SIAMPARK_EMAIL_FROM',
    },
  ],
]);
const DEFAULT_FALLBACK_ADDRESS = 'oznameni@ontos.demo';

/** Extract a mailbox from a display-name address, retaining the original fallback behavior. */
export const addressOf = (value: string): string | null => {
  const trimmed = value.trim();
  const open = trimmed.lastIndexOf('<');
  const candidate = trimmed.endsWith('>') && open !== -1 ? trimmed.slice(open + 1, -1) : trimmed;
  return /^[^<>\s@]+@[^<>\s]+$/u.test(candidate) ? candidate : null;
};

/** Company override, then SMTP address with company display name, then the company's demo address. */
export const senderFor = Effect.fn('EmailSender.senderFor')(function* companySender(
  planned: Pick<PlannedEmail, 'legalEntityId'>,
  legalName: string | null,
  environment: EmailEnvironment,
  transport: EmailTransportRuntime['kind'] = 'smtp',
) {
  const known =
    planned.legalEntityId === environment.ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID
      ? akrosStorefrontSender
      : knownSenders.get(planned.legalEntityId);
  const displayName = known?.displayName ?? `${companyDisplayName(legalName)} – finanční oddělení`;
  const provider = ConfigProvider.fromUnknown(environment);
  if (transport === 'cloudflare') {
    const from = yield* Config.String('ONTOS_EMAIL_FROM').pipe(Config.withDefault('')).parse(provider);
    return `${displayName} <${from}>`;
  }
  if (known !== undefined) {
    const explicit = yield* Config.schema(Schema.Trim, known.envKey).pipe(Config.option).parse(provider);
    if (Option.isSome(explicit) && explicit.value !== '') {
      return explicit.value;
    }
  }
  const smtpFrom = yield* Config.String('SMTP_FROM').pipe(Config.option).parse(provider);
  const fallback = Option.isSome(smtpFrom) ? addressOf(smtpFrom.value) : null;
  return `${displayName} <${fallback ?? known?.defaultAddress ?? DEFAULT_FALLBACK_ADDRESS}>`;
});

/** Agenda notifications have a distinct company sender, with a Nájempark-specific override. */
export const agendaSenderFor = Effect.fn('EmailSender.agendaSenderFor')(function* agendaSender(
  person: Pick<AgendaRecipientInput, 'legalEntityId' | 'legalName'>,
  environment: EmailEnvironment,
  transport: EmailTransportRuntime['kind'] = 'smtp',
) {
  const provider = ConfigProvider.fromUnknown(environment);
  if (transport === 'cloudflare') {
    const from = yield* Config.String('ONTOS_EMAIL_FROM').pipe(Config.withDefault('')).parse(provider);
    return `${companyDisplayName(person.legalName)} – upozornění <${from}>`;
  }
  if (person.legalEntityId === SIAMPARK_LEGAL_ENTITY_ID) {
    const explicit = yield* Config.schema(Schema.Trim, 'SIAMPARK_AGENDA_EMAIL_FROM')
      .pipe(Config.option)
      .parse(provider);
    if (Option.isSome(explicit) && explicit.value !== '') {
      return explicit.value;
    }
  }
  const smtpFrom = yield* Config.String('SMTP_FROM').pipe(Config.option).parse(provider);
  const fallback = Option.isSome(smtpFrom) ? addressOf(smtpFrom.value) : null;
  const defaultAddress =
    person.legalEntityId === SIAMPARK_LEGAL_ENTITY_ID ? 'provoz@najempark.demo' : DEFAULT_FALLBACK_ADDRESS;
  return `${companyDisplayName(person.legalName)} – upozornění <${fallback ?? defaultAddress}>`;
});
