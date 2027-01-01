// One SEO text of a product or a category: the field shows the value the e-shop publishes and says whether it is
// automatic or manual. The form holds `null` while it is automatic, so showing it never saves it.
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import type { FormReact, SuggestedTextAreaField, SuggestedTextField } from '@app/core-runtime/ui/form';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import type { FC } from 'react';
import { seoTextOf } from './product-content-extras-draft.ts';

type SeoFieldProps = Pick<
  FormReact.ExtractExtraProps<typeof SuggestedTextField> & FormReact.ExtractExtraProps<typeof SuggestedTextAreaField>,
  'disabled' | 'helpText' | 'id' | 'maxLength' | 'name' | 'suggestion'
> & { readonly label: string };

export const SeoText = ({
  automatic,
  disabled = false,
  field: SeoField,
  id,
  label,
  limit,
  name,
  onAutomatic,
  value,
}: {
  /** What the e-shop publishes without a manual value; '' when only the e-shop knows it. */
  readonly automatic: string;
  readonly disabled?: boolean;
  readonly field: FC<SeoFieldProps>;
  readonly id: string;
  readonly label: string;
  readonly limit: number;
  readonly name: string;
  /** Puts `null` into the form. */
  readonly onAutomatic: () => void;
  readonly value: string | null;
}) => {
  const { t } = useModernI18n();
  const manual = seoTextOf(value) !== '';
  const used = (value ?? automatic).trim().length;
  const automaticHelp = automatic === '' ? 'merchandise.ui.seoShopTextHelp' : 'merchandise.ui.seoAutomaticHelp';
  return (
    <div
      className="flex flex-col gap-50"
      onBlur={() => {
        // A cleared field shows the automatic value again.
        if (value !== null && !manual) {
          onAutomatic();
        }
      }}
    >
      <SeoField
        disabled={disabled}
        helpText={t(manual ? 'merchandise.ui.seoManualHelp' : automaticHelp, { limit, used })}
        id={id}
        label={label}
        maxLength={limit}
        name={name}
        suggestion={automatic}
      />
      <div className="flex flex-wrap items-center gap-100">
        <Badge data-testid={`${id}-state`} severity={manual ? 'info' : 'neutral'} size="sm">
          {t(manual ? 'merchandise.ui.seoManual' : 'merchandise.ui.seoAutomatic')}
        </Badge>
        {manual && !disabled ? (
          <Button
            appearance="ghost"
            aria-label={`${t('merchandise.ui.seoRestoreAutomatic')}: ${label}`}
            onClick={onAutomatic}
            severity="secondary"
            size="sm"
            type="button"
          >
            {t('merchandise.ui.seoRestoreAutomatic')}
          </Button>
        ) : null}
      </div>
    </div>
  );
};
