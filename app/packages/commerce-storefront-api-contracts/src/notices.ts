import { Schema } from 'effect';

import { storefrontNoticeCatalogue } from './error-catalogue.ts';
import type { StorefrontNoticeCode } from './error-catalogue.ts';

const noticeSchema = <const Code extends StorefrontNoticeCode>(code: Code) => {
  const entry: (typeof storefrontNoticeCatalogue)[Code] = storefrontNoticeCatalogue[code];
  return Schema.Struct({
    code: Schema.Literal(code),
    component: Schema.Literal<(typeof storefrontNoticeCatalogue)[Code]['component']>(entry.component),
    messageKey: Schema.Literal<(typeof storefrontNoticeCatalogue)[Code]['messageKey']>(entry.messageKey),
    retryable: Schema.Literal<(typeof storefrontNoticeCatalogue)[Code]['retryable']>(entry.retryable),
    severity: Schema.Literal<(typeof storefrontNoticeCatalogue)[Code]['severity']>(entry.severity),
  });
};

/** One partial notice of a successful answer; every code fixes its component, severity and hint. */
export const StorefrontNoticeSchema = Schema.Union([
  noticeSchema('AVAILABILITY_INDETERMINATE'),
  noticeSchema('INVITATION_DELIVERY_UNCONFIRMED'),
  noticeSchema('OPTIONAL_CONTENT_UNAVAILABLE'),
  noticeSchema('PRICE_CONFIGURATION_ERROR'),
  noticeSchema('PRICE_CONTEXT_CONFLICT'),
  noticeSchema('PRICE_NOT_APPLICABLE'),
  noticeSchema('PRICE_STALE'),
  noticeSchema('PRICE_TEMPORARILY_UNAVAILABLE'),
  noticeSchema('PRODUCT_NOT_AVAILABLE'),
  noticeSchema('PRODUCT_TRANSLATION_MISSING'),
]);
export type StorefrontNotice = typeof StorefrontNoticeSchema.Type;

/** The notices of one resource: at most one per code. */
export const StorefrontNoticesSchema = Schema.Array(StorefrontNoticeSchema).check(
  Schema.isMaxLength(StorefrontNoticeSchema.members.length),
  Schema.makeFilter((notices) =>
    new Set(notices.map(({ code }) => code)).size === notices.length ? undefined : 'A notice code appears once',
  ),
);

type NoticeFacts<Code extends StorefrontNoticeCode> = { readonly code: Code } & Pick<
  (typeof storefrontNoticeCatalogue)[Code],
  'component' | 'messageKey' | 'retryable' | 'severity'
>;

export const storefrontNotice = <const Code extends StorefrontNoticeCode>(code: Code): NoticeFacts<Code> => {
  const entry: (typeof storefrontNoticeCatalogue)[Code] = storefrontNoticeCatalogue[code];
  const { component, messageKey, retryable, severity } = entry;
  return { code, component, messageKey, retryable, severity };
};
