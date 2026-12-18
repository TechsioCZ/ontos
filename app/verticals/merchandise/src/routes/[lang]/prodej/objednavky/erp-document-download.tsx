// Staff download of the ERP's PDF of an order's document. The bytes come through the governed media read under the
// staff member's own grants (each read is access evidence of the exact asset) and are saved from an in-memory URL.
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect, Random } from 'effect';
import { Base64 } from 'effect/encoding';
import { useState } from 'react';
import type { OrderErpDocument } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { Order } from '../../../../../shared/apis/records.ts';
import { executeMedia } from '../../../../api/media-client.ts';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';

const readDocument = Effect.fn('MerchandiseOrders.readErpDocument')(function* readDocument(
  orderId: Order['id'],
  document: Pick<OrderErpDocument, 'kind' | 'number'>,
) {
  const correlation = `merchandise:erp-document:${yield* Random.nextInt}`;
  const answer = yield* executeMedia(
    { orderDocument: { kind: document.kind, number: document.number, orderId } },
    correlation,
  );
  const bytes = yield* Effect.fromResult(Base64.decode(answer.contentBase64));
  return { blob: new Blob([new Uint8Array(bytes)], { type: answer.mimeType }), filename: answer.filename };
});

/** Saves the blob under its file name, as a click on a download link does. */
const save = ({ blob, filename }: { readonly blob: Blob; readonly filename: string | undefined }, fallback: string) => {
  const url = URL.createObjectURL(blob);
  const link = window.document.createElement('a');
  link.href = url;
  link.download = filename ?? fallback;
  link.click();
  URL.revokeObjectURL(url);
};

export const ErpDocumentDownload = ({
  document,
  orderId,
}: {
  readonly document: OrderErpDocument;
  readonly orderId: Order['id'];
}) => {
  const { t } = useModernI18n();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (document.file === undefined) {
    return null;
  }
  const { filename } = document.file;
  const download = () => {
    setBusy(true);
    setFailed(false);
    browserRuntime.runFork(
      readDocument(orderId, document).pipe(
        Effect.match({
          onFailure: (error) => {
            setBusy(false);
            setFailed(true);
            return error;
          },
          onSuccess: (file) => {
            setBusy(false);
            save(file, filename);
          },
        }),
      ),
    );
  };
  return (
    <span className="inline-flex items-center gap-100">
      <Button appearance="outline" disabled={busy} onClick={download} severity="secondary" size="sm" type="button">
        {t('merchandise.pages.orders.detail.erpDocumentDownload', { filename })}
      </Button>
      {failed && (
        <StatusText showIcon status="error">
          {t('merchandise.pages.orders.detail.erpDocumentDownloadFailed')}
        </StatusText>
      )}
    </span>
  );
};
