// The page's texts that more than one of its parts shows.
import { formatDateTime } from '@app/admin-ui';
import type { HomepageSectionValidity } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type { HomepageSectionVariantSummary } from '@app/merchandise-storefront-contracts/homepage-sections/management';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { DateTime } from 'effect';

/** Translates a key under the page's namespace. */
export const useSectionText = () => {
  const { t } = useModernI18n();
  return (path: string, values: Readonly<Record<string, number | string>> = {}): string =>
    t(`merchandise.pages.homepageSections.${path}`, values);
};
export type SectionText = ReturnType<typeof useSectionText>;

/** The storefront applications a section can be shown on. */
const SECTION_DOMAINS = ['akros-storefront', 'akros-b2b'] as const;

/** The sales channel a domain sells in; the preview of a section is asked for both. */
export const channelOf = (domain: string): 'B2B' | 'B2C' => (domain === 'akros-b2b' ? 'B2B' : 'B2C');

export const domainName = (k: SectionText, domain: string): string =>
  SECTION_DOMAINS.some((known) => known === domain) ? k(`domains.${domain}`) : domain;

/** The choices of a domain field; a stored domain without a name of its own stays selectable. */
export const domainChoices = (k: SectionText, stored: readonly string[]) =>
  [...new Set([...SECTION_DOMAINS, ...stored])].map((value) => ({ label: domainName(k, value), value }));

export const validityText = (k: SectionText, { validFrom, validUntil }: HomepageSectionValidity): string => {
  const [from, until] = [validFrom, validUntil].map((instant) =>
    instant === undefined ? undefined : instant.pipe(DateTime.formatIso, formatDateTime),
  );
  if (from === undefined) {
    return until === undefined ? k('validity.unlimited') : k('validity.until', { until });
  }
  return until === undefined ? k('validity.from', { from }) : k('validity.between', { from, until });
};

type NamedVariant = Pick<HomepageSectionVariantSummary, 'parameters' | 'productName' | 'variantCode' | 'variantName'>;

export const variantTitle = ({ productName, variantName }: NamedVariant): string =>
  variantName === undefined ? productName : `${productName} – ${variantName}`;

/** The code and the parameters, which tell two sizes of one product apart. */
export const variantDetail = ({ parameters, variantCode }: NamedVariant): string =>
  [variantCode, ...parameters.map(({ label, unit, value }) => `${label}: ${[value, unit].join(' ').trim()}`)].join(
    ' · ',
  );
