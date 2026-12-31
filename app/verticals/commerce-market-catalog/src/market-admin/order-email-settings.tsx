import { Switch } from '@app/admin-ui/form-controls';
import { availableOrderEmails } from '@app/shared-contracts/order-email-policy';
import type { OrderEmailEvent } from '@app/shared-contracts/order-email-policy';

const labels = {
  CANCELLED: 'Storno objednávky',
  CONFIRMED: 'Zahájení zpracování objednávky',
  DELIVERED: 'Dokončení objednávky',
  ERP_DOCUMENT: 'Doklad z ERP',
  ORDER_CREATED: 'Přijetí objednávky',
  PAYMENT_CONFIRMED: 'Potvrzení úhrady',
  PAYMENT_PENDING: 'Čekání na platbu',
  SHIPPED: 'Odeslání nebo připravení k vyzvednutí',
} satisfies Record<OrderEmailEvent, string>;

export const OrderEmailSettings = ({
  appId,
  disabled,
  onChange,
  value,
}: {
  readonly appId: string;
  readonly disabled: boolean;
  readonly onChange: (value: readonly OrderEmailEvent[]) => void;
  readonly value: readonly OrderEmailEvent[];
}) => {
  const selected = new Set(value);
  const choices = availableOrderEmails(appId);
  return (
    <fieldset className="grid w-full gap-150">
      <legend className="font-medium">E-maily zákazníkům k objednávce</legend>
      <p>
        Po uložení bude OntOS posílat jen vybrané zprávy, pokud je pro e-shop aktivní odesílání. Zprávy z ERP nechte
        vypnuté.
      </p>
      {choices.map((event) => (
        <Switch
          checked={selected.has(event)}
          disabled={disabled}
          key={event}
          name={`order-email-${appId}-${event}`}
          onCheckedChange={(checked) =>
            onChange(choices.filter((candidate) => (candidate === event ? checked : selected.has(candidate))))
          }
        >
          {labels[event]}
        </Switch>
      ))}
      {choices.includes('PAYMENT_PENDING') && (
        <p>
          Platební zprávy vyžadují aktivní oznámení o platbách. Expedici, dokončení, storno a doklady zajišťuje ABRA.
        </p>
      )}
    </fieldset>
  );
};
