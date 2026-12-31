import { useEffect, useState } from 'react';
import { Effect } from 'effect';
import { Button } from '@techsio/ui-kit/atoms/button';
import { SidePanel } from '@app/admin-ui';
import { readAkrosActivationPreview } from '@app/shared-contracts/akros-activation-preview';
import type { AkrosActivationPreviewSchema } from '@app/shared-contracts/akros-activation-preview';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import type { CustomerListItem } from '../../../../api/customers-client.ts';
import { uniqueActiveEmailCount } from './customers-model.ts';

const key = 'party-registry.pages.customers.activation';
interface CustomerActivationPreviewProps {
  readonly items: readonly CustomerListItem[];
  readonly sentAt: number;
}

type PreviewState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly preview: typeof AkrosActivationPreviewSchema.Type }
  | { readonly cause: Effect.Error<ReturnType<typeof readAkrosActivationPreview>>; readonly kind: 'unavailable' };

/** Mounted with the open panel, so every opening reads the current e-mail and closing cancels the read. */
const ActivationEmail = ({ sentAt }: Pick<CustomerActivationPreviewProps, 'sentAt'>) => {
  const { t } = useModernI18n();
  const [state, setState] = useState<PreviewState>({ kind: 'loading' });
  useEffect(() => {
    const fiber = browserRuntime.runFork(
      readAkrosActivationPreview(sentAt).pipe(
        Effect.match({
          onFailure: (cause): PreviewState => ({ cause, kind: 'unavailable' }),
          onSuccess: (preview): PreviewState => ({ kind: 'ready', preview }),
        }),
        Effect.map(setState),
      ),
    );
    return () => {
      fiber.interruptUnsafe();
    };
  }, [sentAt]);
  if (state.kind !== 'ready') {
    return <p className="text-fg-secondary text-sm">{t(`${key}.${state.kind}`)}</p>;
  }
  const { html, subject } = state.preview;
  return (
    <>
      <p className="font-semibold">{t(`${key}.subject`, { subject })}</p>
      <iframe
        className="w-full border-0"
        height={736}
        referrerPolicy="no-referrer"
        sandbox=""
        srcDoc={html}
        title={subject}
      />
    </>
  );
};

export const CustomerActivationPreview = ({ items, sentAt }: CustomerActivationPreviewProps) => {
  const { t } = useModernI18n();
  const [open, setOpen] = useState(false);
  const unique = uniqueActiveEmailCount(items);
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
            <ActivationEmail sentAt={sentAt} />
          </div>
        </SidePanel>
      )}
    </>
  );
};
