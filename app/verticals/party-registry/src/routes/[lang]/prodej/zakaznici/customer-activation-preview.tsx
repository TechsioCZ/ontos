import { useState } from 'react';
import { Button } from '@techsio/ui-kit/atoms/button';
import { SidePanel } from '@app/admin-ui';
import { akrosActivationPreview } from '@app/email-dispatch/akros-activation';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import type { CustomerListItem } from '../../../../api/customers-client.ts';
import { uniqueActiveEmailCount } from './customers-model.ts';

const key = 'party-registry.pages.customers.activation';
interface CustomerActivationPreviewProps {
  readonly items: readonly CustomerListItem[];
  readonly origin: string;
  readonly sentAt: number;
}

export const CustomerActivationPreview = ({ items, origin, sentAt }: CustomerActivationPreviewProps) => {
  const { t } = useModernI18n();
  const [open, setOpen] = useState(false);
  const unique = uniqueActiveEmailCount(items);
  const { html, subject } = akrosActivationPreview(origin, sentAt);
  return (
    <>
      <Button
        appearance="outline"
        icon="icon-[mdi--email-outline]"
        onClick={() => setOpen(true)}
        severity="secondary"
        size="sm"
      >
        {t(`${key}.preview`)}
      </Button>
      {open && (
        <SidePanel
          description={t(`${key}.summary`, { excluded: items.length - unique, total: items.length, unique })}
          onOpenChange={setOpen}
          open
          resizeLabel={t(`${key}.resize`)}
          size="lg"
          title={t(`${key}.title`)}
        >
          <div className="flex flex-col gap-200 py-200">
            <p className="text-sm">{t(`${key}.notice`)}</p>
            <p className="font-semibold">{t(`${key}.subject`, { subject })}</p>
            <iframe
              className="w-full border-0"
              height={736}
              referrerPolicy="no-referrer"
              sandbox=""
              srcDoc={html}
              title={subject}
            />
          </div>
        </SidePanel>
      )}
    </>
  );
};
