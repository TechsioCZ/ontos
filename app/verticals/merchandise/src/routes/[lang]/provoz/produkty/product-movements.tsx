import {
  isStockQuantity,
  MAX_QUANTITY,
  MIN_STOCK_QUANTITY,
  normalizeQuantity,
} from '@app/merchandise-storefront-contracts/order-quantity';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Table } from '@techsio/ui-kit/organisms/table';
import { SelectTemplate } from '@app/admin-ui/select-template';
import { selectItem } from '../../../../ui/select-item.ts';
import { formatDateTime } from '@app/admin-ui';
import {
  FormBuilder,
  FormReact,
  FormRoot,
  NumberTextSchema,
  NumericField,
  TextField,
  unrenderedField,
  useAtomSet,
  useAtomValue,
} from '@app/core-runtime/ui/form';
import {
  claimKeptDraft,
  isKeptDraftCurrent,
  keepDraftOnReload,
  keptDraft,
  observeKeptDraft,
  persistKeptDraft,
} from '@app/shared-contracts';
import { DateTime, Effect, Option, Schema } from 'effect';
import { Atom } from 'effect/reactivity';
import { useEffect, useRef, useState } from 'react';
import { RecordStockMovementPayloadSchema } from '../../../../../shared/actions/record-stock-movement.ts';
import type { LedgerMovement, ProductRecord } from '../../../../../shared/apis/records.ts';
import { QUANTITY_FORMAT } from '../../../../form-number.ts';
import { canReleaseStockSave, loadOlderMovements, runStockProjection } from './products-api.ts';
import type { SymmyStockResult, SymmyStockSave } from './symmy-write-through.ts';
import {
  changedStockDraft,
  checkpointedStockCommand,
  pendingStockCommand,
  stockCheckpointFailed,
  writeThroughSymmyVariant,
} from './symmy-write-through.ts';
import { browserAtomRuntime, browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { formatDelta, formatQuantity } from './products-format.ts';
import { PRODUCT_LIMITS, fieldVerdict, focusFirstInvalid, tooLongMessage } from './product-form-validation.ts';
import { useCommandFailure, useProductLabel } from './product-form-labels.ts';
import {
  EMPTY_MOVEMENT_DRAFT,
  isMovementDraftDirty,
  ManualReasonSchema,
  MovementFormReasonSchema,
} from './product-movement-draft.ts';
import type { ManualReason, MovementDraft, MovementFormReason } from './product-movement-draft.ts';
import { VariantIdSchema, WholeBarCountSchema } from '@app/merchandise-storefront-contracts/merchandise-model';

type VariantRow = NonNullable<ProductRecord['variantRecords']>[number];
const NO_VARIANTS: readonly VariantRow[] = [];
const variantLabel = (variant: VariantRow) => `${variant.name} (${variant.sku})`;
const MANUAL_REASONS: readonly ManualReason[] = ManualReasonSchema.literals;
type MovementCommand = typeof RecordStockMovementPayloadSchema.Type.command;
const sameMovement = Schema.toEquivalence(RecordStockMovementPayloadSchema.fields.command);

const staleMovement = 'Stav skladového pohybu se změnil. Otevřete formulář znovu a zkontrolujte původní pohyb.';

/**
 * The stock movement being typed on the product page. Its button records it; Enter in a field does not, so the form
 * itself is never submitted. The reason and the variant are picked in selects that write the form's fields.
 */
const movementForm = FormReact.make(
  FormBuilder.empty
    .addField('note', Schema.String)
    .addField('quantity', NumberTextSchema)
    .addField('reason', MovementFormReasonSchema)
    .addField('variantId', Schema.OptionFromUndefinedOr(VariantIdSchema)),
  {
    // The reason and the variant are picked in selects that write these fields.
    fields: {
      note: TextField,
      quantity: NumericField,
      reason: unrenderedField<MovementFormReason>(),
      variantId: unrenderedField<string | undefined>(),
    },
    onSubmit: () => Effect.void,
    runtime: browserAtomRuntime,
  },
);
type MovementValues = typeof movementForm.schema.Encoded;

const movementValuesOf = (draft: MovementDraft): MovementValues => ({
  note: draft.note,
  quantity: { number: draft.quantity, text: draft.quantityText },
  reason: draft.reason,
  variantId: draft.variantId,
});

const movementDraftOf = (values: MovementValues): MovementDraft => ({
  note: values.note,
  quantity: values.quantity.number,
  quantityText: values.quantity.text,
  reason: values.reason,
  variantId: values.variantId,
});

const movementDraft = movementForm.values.pipe(
  Atom.map(Option.match({ onNone: () => EMPTY_MOVEMENT_DRAFT, onSome: movementDraftOf })),
);
const movementDraftDirty = movementDraft.pipe(Atom.map(isMovementDraftDirty));

/**
 * The page's view of the movement form: whether it holds an unsent movement, and how to drop it. A movement is its
 * own command with its own button; leaving the page would lose it all the same, so the page's guard asks about it.
 */
export const useMovementDraft = () => {
  const setValues = useAtomSet(movementForm.setValues);
  return {
    dirty: useAtomValue(movementDraftDirty),
    discard: () => setValues(movementValuesOf(EMPTY_MOVEMENT_DRAFT)),
  };
};

const movementVariant = {
  ADJUSTMENT: 'warning',
  ISSUE: 'info',
  ORDER: 'neutral',
  RECEIPT: 'success',
} as const;

/** Výdej is a negative delta, příjem a positive one, korekce keeps the signed value as typed. */
const signedDelta = (reason: ManualReason, quantity: number): number => {
  const magnitude = Math.abs(quantity);
  if (reason === 'ISSUE') {
    return -magnitude;
  }
  if (reason === 'RECEIPT') {
    return magnitude;
  }
  return quantity;
};

/**
 * Stock ledger rows for one product, newest recorded first, each with the stock right after it; products with variants
 * show which variant moved. `movements` is the newest page of the ledger in ledger order (oldest first); older pages
 * load on request and stay below it. Remount it (key) when the newest page changes, so loaded pages never leave a gap.
 */
export const MovementsTable = ({
  hasOlder,
  movements,
  productId,
  variants = NO_VARIANTS,
}: {
  readonly hasOlder: boolean;
  readonly movements: readonly LedgerMovement[];
  readonly productId: ProductRecord['id'];
  readonly variants?: readonly VariantRow[] | undefined;
}) => {
  const k = useProductLabel();
  const byId = new Map(variants.map((variant) => [variant.id, variant] as const));
  const showVariant = variants.length > 0;
  const [older, setOlder] = useState<{ readonly hasOlder: boolean; readonly rows: readonly LedgerMovement[] }>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const rows = [...movements.toReversed(), ...(older?.rows ?? [])];
  const moreOlder = older?.hasOlder ?? hasOlder;
  const loadOlder = () => {
    const oldest = rows.at(-1);
    if (loading || oldest === undefined) {
      return;
    }
    setLoading(true);
    setFailed(false);
    loadOlderMovements(productId, oldest.id, (outcome) => {
      setLoading(false);
      if (!outcome.ok) {
        setFailed(true);
        return;
      }
      setOlder((current) => ({
        hasOlder: outcome.hasOlder,
        rows: [...(current?.rows ?? []), ...outcome.movements.toReversed()],
      }));
    });
  };

  if (rows.length === 0) {
    return <p className="text-fg-secondary text-sm">{k('movements.empty')}</p>;
  }
  return (
    <div className="flex flex-col gap-200">
      <Table appearance="line" size="sm">
        <Table.Header>
          <Table.Row>
            <Table.ColumnHeader>{k('movements.columnDate')}</Table.ColumnHeader>
            <Table.ColumnHeader>{k('movements.columnType')}</Table.ColumnHeader>
            {showVariant && <Table.ColumnHeader>Varianta</Table.ColumnHeader>}
            <Table.ColumnHeader align="end">{k('movements.columnDelta')}</Table.ColumnHeader>
            <Table.ColumnHeader align="end">{k('movements.columnBalance')}</Table.ColumnHeader>
            <Table.ColumnHeader>{k('movements.columnNote')}</Table.ColumnHeader>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {rows.map((movement) => (
            <Table.Row key={movement.id}>
              <Table.Cell>{movement.at.pipe(DateTime.formatIso, formatDateTime)}</Table.Cell>
              <Table.Cell>
                <Badge severity={movementVariant[movement.reason]} size="sm">
                  {k(`movementType.${movement.reason}`)}
                </Badge>
              </Table.Cell>
              {showVariant && (
                <Table.Cell>
                  {movement.variantId === undefined
                    ? 'Celý produkt (bez varianty)'
                    : (() => {
                        const variant = byId.get(movement.variantId);
                        return variant === undefined ? movement.variantId : variantLabel(variant);
                      })()}
                </Table.Cell>
              )}
              <Table.Cell align="end" className="tabular-nums">
                {formatDelta(movement.delta)}
              </Table.Cell>
              <Table.Cell align="end" className="tabular-nums">
                {formatQuantity(movement.balanceAfter)}
              </Table.Cell>
              <Table.Cell>
                {movement.note ?? movement.reference ?? '—'}
                {movement.wholeBarCount !== undefined && (
                  <span className="block text-fg-secondary text-xs">
                    Celé tyče pro dělení: {movement.wholeBarCount}
                  </span>
                )}
              </Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
      {failed && (
        <StatusText showIcon status="error">
          {k('movements.loadOlderFailed')}
        </StatusText>
      )}
      {moreOlder && (
        <div className="flex justify-center">
          <Button
            appearance="outline"
            isLoading={loading}
            loadingText={k('movements.loadOlder')}
            onClick={loadOlder}
            severity="secondary"
            size="sm"
            type="button"
          >
            {k('movements.loadOlder')}
          </Button>
        </div>
      )}
    </div>
  );
};

/** Validation message key for a typed quantity, or undefined when the movement can be sent. */
const quantityErrorKey = (
  reason: ManualReason,
  quantity: number,
  stockOnHand: number | undefined,
): string | undefined => {
  if (!isStockQuantity(quantity)) {
    return reason === 'ADJUSTMENT' ? 'validation.delta' : 'validation.quantity';
  }
  if (reason !== 'ADJUSTMENT' && quantity < 0) {
    return 'validation.quantity';
  }
  return stockOnHand !== undefined && normalizeQuantity(stockOnHand + signedDelta(reason, quantity)) < 0
    ? 'validation.stock'
    : undefined;
};

const movementCommand = (
  productId: ProductRecord['id'],
  { note, quantity, reason }: MovementDraft,
  variant: VariantRow | undefined,
): MovementCommand => ({
  _tag: 'RecordStockMovement',
  ...(reason === 'WHOLE_BAR_COUNT'
    ? { delta: 0, reason: 'ADJUSTMENT' as const, wholeBarCount: quantity }
    : { delta: signedDelta(reason, quantity), reason }),
  productId,
  ...(variant !== undefined && { variantId: variant.id }),
  ...(note.trim() !== '' && { note: note.trim() }),
});

interface MovementFormProps {
  readonly onCommitted: (message: string) => void;
  readonly onReload: () => void;
  readonly productId: ProductRecord['id'];
  readonly revision: number;
  readonly stockOnHand: number;
  /** A Symmy product: the Pricing/Inventory variant the new on-hand is written to first, so Symmy reads it back. */
  readonly symmyTarget?:
    | ((
        variantId: string | undefined,
      ) => { readonly catalogProductId: string; readonly catalogVariantId: string } | undefined)
    | undefined;
  readonly variants?: readonly VariantRow[] | undefined;
}

interface MovementInputsProps {
  readonly available: number;
  readonly barMetres: number | undefined;
  readonly errorMessage: string | undefined;
  readonly noteError: string | undefined;
  readonly reason: MovementFormReason;
  readonly submitted: boolean;
  readonly variantId: string | undefined;
  readonly variantMissing: boolean;
  readonly variants: readonly VariantRow[];
}

const cutStockLengthMetresOf = (variant: VariantRow | undefined) =>
  variant?.cutting?.enabled === true && variant.unit === 'm' ? variant.cutting.productionLengthMm / 1000 : undefined;
const fieldsMinimum = (reason: MovementFormReason, available: number) => {
  if (reason === 'WHOLE_BAR_COUNT') {
    return 0;
  }
  return reason === 'ADJUSTMENT' ? -Math.min(available, MAX_QUANTITY) : MIN_STOCK_QUANTITY;
};

const MovementInputs = ({
  available,
  barMetres,
  errorMessage,
  noteError,
  reason,
  submitted,
  variantId,
  variantMissing,
  variants,
}: MovementInputsProps) => {
  const { t } = useModernI18n();
  const k = useProductLabel();
  const setReasonField = useAtomSet(movementForm.getFieldAtoms(movementForm.fields.reason).setValue);
  const setVariantField = useAtomSet(movementForm.getFieldAtoms(movementForm.fields.variantId).setValue);
  const confirmsBars = reason === 'WHOLE_BAR_COUNT';
  const isAdjustment = reason === 'ADJUSTMENT';
  const needsVariant = variants.length > 0;
  const maximumBars = barMetres === undefined ? 0 : Math.floor(available / barMetres);
  return (
    <>
      {needsVariant && (
        <div className="flex flex-col gap-100">
          <SelectTemplate
            id="movement-variant"
            items={variants.map((entry) =>
              selectItem(entry.id, `${variantLabel(entry)} – skladem ${entry.stockOnHand}`),
            )}
            label={t('merchandise.ui.variant')}
            name="movementVariant"
            onValueChange={(details) => {
              const [next] = details.value;
              const chosen = variants.find((entry) => entry.id === next);
              setVariantField(chosen?.id);
              if (confirmsBars && cutStockLengthMetresOf(chosen) === undefined) {
                setReasonField('ADJUSTMENT');
              }
            }}
            placeholder={t('merchandise.ui.selectVariant')}
            value={variantId === undefined ? [] : [variantId]}
          />
          {submitted && variantMissing ? (
            <StatusText showIcon status="error">
              Vyberte variantu. E-shop prodává sklad jednotlivých variant.
            </StatusText>
          ) : (
            <p className="text-fg-secondary text-xs">
              E-shop prodává sklad jednotlivých variant, proto pohyb patří k jedné variantě.
            </p>
          )}
        </div>
      )}
      <div className="grid grid-cols-1 gap-200 sm:grid-cols-2">
        <SelectTemplate
          items={[
            ...MANUAL_REASONS.map((value) => selectItem(value, k(`movementType.${value}`))),
            ...(barMetres === undefined ? [] : [selectItem('WHOLE_BAR_COUNT', 'Potvrzení celých tyčí pro dělení')]),
          ]}
          label={k('movements.typeField')}
          name="movementType"
          onValueChange={(details) => {
            const [next] = details.value;
            const picked = MovementFormReasonSchema.literals.find((value) => value === next);
            if (picked !== undefined) {
              setReasonField(picked);
            }
          }}
          placeholder={k('selectPlaceholder')}
          value={[reason]}
        />
        {/* Real bounds for the ARIA range, without clamping on blur: an out-of-range quantity stays visible to validation. */}
        <movementForm.quantity
          clampValueOnBlur={false}
          formatOptions={QUANTITY_FORMAT}
          hideValueMax
          id="movement-quantity"
          label={confirmsBars ? 'Počet celých tyčí' : k('fields.quantity')}
          locale="cs-CZ"
          max={confirmsBars ? maximumBars : MAX_QUANTITY}
          min={fieldsMinimum(reason, available)}
          name="movementQuantity"
          step={1}
          {...fieldVerdict(submitted, errorMessage)}
        />
      </div>
      {isAdjustment && <p className="text-fg-secondary text-xs">{k('movements.quantityHint')}</p>}
      <movementForm.note
        autoComplete="off"
        id="movement-note"
        label={k('fields.note')}
        name="movementNote"
        {...fieldVerdict(submitted, noteError)}
      />
    </>
  );
};

const movementQuantityError = (
  t: ReturnType<typeof useProductLabel>,
  draft: MovementDraft,
  barMetres: number | undefined,
  available: number | undefined,
) => {
  if (draft.reason !== 'WHOLE_BAR_COUNT') {
    const key = quantityErrorKey(draft.reason, draft.quantity, available);
    return key === undefined ? undefined : t(key);
  }
  const invalidCount =
    barMetres === undefined ||
    !Schema.is(WholeBarCountSchema)(draft.quantity) ||
    (available !== undefined && draft.quantity * barMetres > available);
  return invalidCount ? 'Zadejte počet ověřených celých tyčí v dostupné zásobě.' : undefined;
};

const MovementFields = ({
  onCommitted,
  onReload,
  productId,
  revision,
  stockOnHand,
  symmyTarget,
  variants = NO_VARIANTS,
}: MovementFormProps) => {
  const k = useProductLabel();
  const failure = useCommandFailure();
  const draft = useAtomValue(movementDraft);
  const setValues = useAtomSet(movementForm.setValues);
  // A half-filled stock movement comes back after "Načíst novou verzi a obnovit úpravy" like the forms' drafts.
  const keepKey = `merchandise:product-movement:${productId}`;
  const [submission, setSubmission] = useState(() => ({
    busy: false,
    cursor: observeKeptDraft({ key: keepKey, pathname: globalThis.location?.pathname ?? '' }),
    restored: keptDraft<MovementDraft & { stockSave?: SymmyStockSave }>(keepKey)?.stockSave,
  }));
  const { busy, cursor, restored } = submission;
  const setBusy = (next: boolean) => setSubmission((current) => ({ ...current, busy: next }));
  const stockSave = useRef<SymmyStockSave>(restored ?? {});
  const [pending, setPending] = useState(() => pendingStockCommand(restored));
  const [serverError, setServerError] = useState<string | null>(null);
  const { note, reason, variantId } = draft;
  const variant = variants.find((entry) => entry.id === variantId);
  useEffect(
    () =>
      keepDraftOnReload(keepKey, () => {
        const saved = stockSave.current;
        const hasDraft = isMovementDraftDirty(draft) || saved.movement !== undefined || saved.projection !== undefined;
        if (hasDraft && !isKeptDraftCurrent(cursor)) {
          setServerError(staleMovement);
          return false;
        }
        const original = checkpointedStockCommand(saved);
        if (original !== undefined && !sameMovement(original, movementCommand(productId, draft, variant))) {
          setServerError(changedStockDraft);
          return false;
        }
        return hasDraft ? { ...draft, stockSave: saved } : undefined;
      }),
    [cursor, draft, keepKey, productId, variant],
  );
  const needsVariant = variants.length > 0;
  const variantMissing = needsVariant && variant === undefined;
  const available = needsVariant ? (variant?.stockOnHand ?? 0) : stockOnHand;
  const [submitted, setSubmitted] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  // Only read when sending, so a ref: the revision the last own command returned.
  const savedRevision = useRef(revision);

  const confirmsBars = reason === 'WHOLE_BAR_COUNT';
  const barMetres = cutStockLengthMetresOf(variant);
  const movement = movementCommand(productId, draft, variant);
  // The refreshed balance may already include this issue. Checking it again would debit it twice in validation.
  const replay = pending !== undefined && sameMovement(pending, movement);
  const errorMessage = movementQuantityError(k, draft, barMetres, replay ? undefined : available);
  const noteError =
    confirmsBars && note.trim() === ''
      ? 'Popište, kde jste ověřili celé tyče vyhrazené pro řezání.'
      : tooLongMessage(k, note, PRODUCT_LIMITS.note);

  const submit = (form: HTMLFormElement | null) => {
    if (busy) {
      return;
    }
    setSubmitted(true);
    if (variantMissing || errorMessage !== undefined || noteError !== undefined) {
      focusFirstInvalid([
        ['movement-variant', variantMissing],
        ['movement-quantity', errorMessage !== undefined],
        ['movement-note', noteError !== undefined],
      ]);
      return;
    }
    if (pending !== undefined && !replay) {
      setServerError('Nejprve dokončete ověření původního skladového pohybu.');
      return;
    }
    const checkpoint = claimKeptDraft(cursor);
    if (checkpoint === undefined) {
      setServerError(staleMovement);
      return;
    }
    setBusy(true);
    setServerError(null);
    setDone(null);
    const expected = Math.max(revision, savedRevision.current);
    const persist = () => persistKeptDraft(checkpoint, () => ({ ...draft, stockSave: stockSave.current }));
    const record = (stock?: SymmyStockResult) =>
      runStockProjection(
        stockSave.current,
        movement,
        expected,
        available,
        stockOnHand,
        stock?.after,
        (outcome) => {
          setBusy(false);
          if (canReleaseStockSave(stockSave.current, outcome)) {
            if (!persistKeptDraft(checkpoint)) {
              setPending(pendingStockCommand(stockSave.current));
              setServerError(stockCheckpointFailed);
              return;
            }
            stockSave.current = {};
          }
          setPending(pendingStockCommand(stockSave.current));
          if (!outcome.ok) {
            setServerError(
              outcome.reason === 'stock-checkpoint-failed'
                ? stockCheckpointFailed
                : failure(outcome.reason, onReload, outcome.proposal),
            );
            return;
          }
          savedRevision.current = outcome.revision;
          // The form atoms are shared. A late receipt must not reset another mount's input.
          if (form?.isConnected === true) {
            setValues(movementValuesOf(EMPTY_MOVEMENT_DRAFT));
          }
          setSubmitted(false);
          const recorded = k('messages.movementRecorded');
          const message =
            stock === undefined || stock.before === available
              ? recorded
              : `${recorded} Stav byl srovnán se skladem v ERP: ${stock.after}.`;
          setDone(message);
          onCommitted(message);
        },
        persist,
      );
    // An unknown Merchandise result must replay exactly, even if a refresh shows different balances.
    const { projection } = stockSave.current;
    if (
      projection !== undefined &&
      (projection.revisionRejected !== true || stockSave.current.movement === undefined)
    ) {
      record();
      return;
    }
    const target = confirmsBars ? undefined : symmyTarget?.(variant?.id);
    if (target === undefined) {
      if (stockSave.current.movement !== undefined && stockSave.current.movement.rejected !== true) {
        setBusy(false);
        setServerError('Nejprve dokončete ověření původního skladového pohybu.');
        return;
      }
      // The new Merchandise checkpoint replaces any definitively rejected owner movement atomically.
      stockSave.current = {};
      record();
      return;
    }
    // A Symmy product: the movement is applied to Inventory's CURRENT on-hand first (never to this row's figure, which
    // can lag behind the ERP); when that fails, nothing is recorded here. The projection preserves the staff movement
    // and aligns Merchandise with the confirmed owner balance.
    // Capture the logical command before the owner write: a reload can happen before its first reply.
    stockSave.current = { ...stockSave.current, command: movement };
    void browserRuntime.runPromise(
      writeThroughSymmyVariant({
        ...target,
        merchandiseOnHand: available,
        merchandiseTotalOnHand: stockOnHand,
        persistStock: persist,
        reason: movement.note ?? 'Úprava v Produkty',
        stockDelta: movement.delta,
        stockSave: stockSave.current,
      }).pipe(
        Effect.match({
          onFailure: (message) => {
            setPending(pendingStockCommand(stockSave.current));
            setBusy(false);
            setServerError(
              stockSave.current.movement?.rejected === true && !persist() ? stockCheckpointFailed : message,
            );
          },
          onSuccess: ({ stock }) => {
            setPending(pendingStockCommand(stockSave.current));
            if (stock === undefined) {
              setBusy(false);
              setServerError('Sklad nepotvrdil stav pozice.');
              return;
            }
            record(stock);
          },
        }),
      ),
    );
  };

  return (
    <>
      <h3 className="font-semibold text-md">{k('movements.recordTitle')}</h3>
      {serverError !== null && (
        <StatusText showIcon status="error">
          {serverError}
        </StatusText>
      )}
      {done !== null && (
        <StatusText showIcon status="success">
          {done}
        </StatusText>
      )}
      <MovementInputs
        available={available}
        barMetres={barMetres}
        errorMessage={errorMessage}
        noteError={noteError}
        reason={reason}
        submitted={submitted}
        variantId={variantId}
        variantMissing={variantMissing}
        variants={variants}
      />
      <div className="flex justify-end">
        <Button
          appearance="outline"
          isLoading={busy}
          loadingText={k('movements.submit')}
          onClick={(event) => submit(event.currentTarget.form)}
          severity="secondary"
          type="button"
        >
          {k('movements.submit')}
        </Button>
      </div>
    </>
  );
};

/**
 * Manual stock movement. Výdej is sent as a negative delta; korekce takes the signed value as typed.
 * The form stays open after a save, so it sends the newer of the page revision and the one its own
 * last command returned; a second movement before the page reload finishes is not a false conflict.
 */
export const MovementForm = (props: MovementFormProps) => {
  const { t } = useModernI18n();
  // The movement a reload kept for this product opens unsent, as typed.
  const kept = keptDraft<MovementDraft>(`merchandise:product-movement:${props.productId}`);
  return (
    <FormRoot
      className="flex flex-col gap-200 border-border-primary border-t pt-200"
      defaultValues={movementValuesOf({ ...EMPTY_MOVEMENT_DRAFT, ...kept })}
      form={movementForm}
      key={props.productId}
      translateMessage={t}
    >
      <MovementFields {...props} />
    </FormRoot>
  );
};
