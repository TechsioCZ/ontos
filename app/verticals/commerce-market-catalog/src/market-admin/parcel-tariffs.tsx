import { FormInput, RadioGroup, Switch } from '@app/admin-ui/form-controls';
import { Schema } from 'effect';
import { AkrosParcelSettingsSchema } from '@app/merchandise-storefront-contracts/akros-shipping';
import type { AkrosOnlinePayment, AkrosParcelSettings } from '@app/merchandise-storefront-contracts/akros-shipping';

const cardServices = [
  { id: 'PPL', label: 'PPL na adresu' },
  { id: 'DPD', label: 'DPD na adresu' },
  { id: 'OSOBNI_ODBER', label: 'Osobní odběr' },
] as const;

export const OnlinePaymentByShipping = ({
  disabled,
  onChange,
  value,
}: {
  readonly disabled: boolean;
  readonly onChange: (value: AkrosOnlinePayment) => void;
  readonly value: AkrosOnlinePayment;
}) => (
  <fieldset className="grid w-full gap-150">
    <legend className="font-medium">Platba kartou přes Comgate</legend>
    {cardServices.map(({ id, label }) => (
      <Switch
        checked={value[id]}
        disabled={disabled}
        key={id}
        name={`comgate-${id}`}
        onCheckedChange={(checked) => onChange({ ...value, [id]: checked })}
      >
        {label}
      </Switch>
    ))}
    <p>U dopravy TOPTRANS není platba přes Comgate dostupná.</p>
  </fieldset>
);

const carriers = ['PPL', 'DPD'] as const;
const fields = [
  { decimals: 2, key: 'grossPriceMinor', label: 'Doprava s DPH (Kč)' },
  { decimals: 2, key: 'codMinor', label: 'Příplatek za dobírku (Kč)' },
  { decimals: 2, key: 'freeFromMinor', label: 'Doprava zdarma od (Kč)' },
  { decimals: 0, key: 'maxLengthCm', label: 'Maximální délka (cm)' },
  { decimals: 3, key: 'maxWeightGrams', label: 'Maximální hmotnost (kg, nepovinné)' },
] as const;
type Field = (typeof fields)[number];
type Tariff = Record<Field['key'], string> & {
  readonly weightLimitScope: AkrosParcelSettings['PPL']['weightLimitScope'];
};
export type ParcelDraft = Record<(typeof carriers)[number], Tariff>;

// Keep decimal text while editing; never round a fractional haléř or gram into a different tariff.
const decimalText = (value: number, decimals: number) => {
  const digits = String(value).padStart(decimals + 1, '0');
  const fraction = digits.slice(-decimals).replace(/0{1,3}$/u, '');
  return digits.slice(0, -decimals) + (fraction === '' ? '' : `,${fraction}`);
};
const tariffDraft = (value: AkrosParcelSettings['PPL']) => ({
  codMinor: decimalText(value.codMinor, 2),
  freeFromMinor: decimalText(value.freeFromMinor, 2),
  grossPriceMinor: decimalText(value.grossPriceMinor, 2),
  maxLengthCm: String(value.maxLengthCm),
  maxWeightGrams: value.maxWeightGrams === undefined ? '' : decimalText(value.maxWeightGrams, 3),
  weightLimitScope: value.weightLimitScope,
});
export const parcelDraft = (value: AkrosParcelSettings) => ({
  DPD: tariffDraft(value.DPD),
  PPL: tariffDraft(value.PPL),
});

const decimalPattern = /^(?<whole>\d+)(?:[,.](?<fraction>\d+))?$/u;
const units = (text: string, decimals: number) => {
  const match = decimalPattern.exec(text)?.groups;
  const fraction = match?.['fraction'] ?? '';
  if (match === undefined || fraction.length > decimals) {
    return Number.NaN;
  }
  return Number(`${match['whole']}${fraction.padEnd(decimals, '0')}`);
};
const invalid = (field: Field, text: string) => {
  if (field.key === 'maxWeightGrams' && text === '') {
    return false;
  }
  const value = units(text, field.decimals);
  return !Schema.is(AkrosParcelSettingsSchema.fields.PPL.fields[field.key])(value);
};
const tariffValue = (draft: Tariff) => {
  const base = {
    codMinor: units(draft.codMinor, 2),
    freeFromMinor: units(draft.freeFromMinor, 2),
    grossPriceMinor: units(draft.grossPriceMinor, 2),
    maxLengthCm: units(draft.maxLengthCm, 0),
  };
  const terms = draft.maxWeightGrams === '' ? base : { ...base, maxWeightGrams: units(draft.maxWeightGrams, 3) };
  return draft.weightLimitScope === undefined ? terms : { ...terms, weightLimitScope: draft.weightLimitScope };
};
export const parcelValue = (draft: ParcelDraft): AkrosParcelSettings => ({
  DPD: tariffValue(draft.DPD),
  PPL: tariffValue(draft.PPL),
});
export const validParcels = (draft: ParcelDraft) => Schema.is(AkrosParcelSettingsSchema)(parcelValue(draft));

const scopeLabels = {
  parcel: 'Na každý balík zvlášť',
  shipment: 'Na celou zásilku',
};
const isWeightScope = Schema.is(AkrosParcelSettingsSchema.fields.PPL.fields.weightLimitScope);

const errors = {
  0: 'Zadejte celé číslo větší než nula.',
  2: 'Zadejte nezápornou částku s nejvýše dvěma desetinnými místy.',
  3: 'Zadejte kladnou hmotnost s nejvýše třemi desetinnými místy, nebo pole nechte prázdné.',
};
export const ParcelTariffs = ({
  draft,
  onChange,
  readOnly,
  saving,
}: {
  readonly draft: ParcelDraft;
  readonly onChange: (value: ParcelDraft) => void;
  readonly readOnly: boolean;
  readonly saving: boolean;
}) => (
  <div className="grid w-full gap-200">
    {carriers.map((carrier) => (
      <fieldset className="min-w-0" key={carrier}>
        <legend className="font-medium">{carrier} na adresu</legend>
        <div className="grid gap-150 sm:grid-cols-2">
          {fields.map((field) => {
            const { decimals, key, label } = field;
            const value = draft[carrier][key];
            const error = invalid(field, value);
            return (
              <FormInput
                disabled={saving}
                helpText={error ? errors[decimals] : undefined}
                inputMode={decimals === 0 ? 'numeric' : 'decimal'}
                key={key}
                label={label}
                name={`${carrier}-${key}`}
                onChange={(event) =>
                  onChange({ ...draft, [carrier]: { ...draft[carrier], [key]: event.currentTarget.value } })
                }
                readOnly={readOnly}
                required={key !== 'maxWeightGrams'}
                size="sm"
                validateStatus={error ? 'error' : 'default'}
                value={value}
              />
            );
          })}
          {readOnly ? (
            <p>Hmotnostní limit: {scopeLabels[draft[carrier].weightLimitScope ?? 'shipment']}</p>
          ) : (
            <RadioGroup
              disabled={saving}
              name={`${carrier}-weightLimitScope`}
              onValueChange={(weightLimitScope) => {
                if (isWeightScope(weightLimitScope)) {
                  onChange({ ...draft, [carrier]: { ...draft[carrier], weightLimitScope } });
                }
              }}
              size="sm"
              value={draft[carrier].weightLimitScope ?? 'shipment'}
            >
              <RadioGroup.Label>Hmotnostní limit</RadioGroup.Label>
              <RadioGroup.ItemGroup>
                {(['shipment', 'parcel'] as const).map((scope) => (
                  <RadioGroup.Item key={scope} value={scope}>
                    <RadioGroup.ItemHiddenInput />
                    <RadioGroup.ItemControl />
                    <RadioGroup.ItemText>{scopeLabels[scope]}</RadioGroup.ItemText>
                  </RadioGroup.Item>
                ))}
              </RadioGroup.ItemGroup>
            </RadioGroup>
          )}
        </div>
        {draft[carrier].maxWeightGrams === '' && <p>Bez zadaného limitu je nutné hmotnost ověřit.</p>}
        {draft[carrier].maxWeightGrams !== '' && draft[carrier].weightLimitScope === 'parcel' && (
          <p>Bez rozdělení všech položek do balíků je nutné hmotnost ověřit.</p>
        )}
      </fieldset>
    ))}
  </div>
);
