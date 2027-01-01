"use client";

import { useMemo, useState } from "react";
import type { InputEvent, KeyboardEvent, PointerEvent } from "react";
import { Schema } from "effect";
import { NumericInput } from "@techsio/ui-kit/atoms/numeric-input";
import { Slider } from "@techsio/ui-kit/molecules/slider";
import type {
  NumericRange,
  VariantRangeFilter as FilterDefinition,
} from "@app/merchandise-storefront-contracts/variant-ranges";
import { useDictionary } from "@/ontos/market-context";

// The kit's numeric inputs parse Czech decimals (comma) in every market; a typed dot is normalized below.
const formatter = new Intl.NumberFormat("cs-CZ", { maximumFractionDigits: 6 });
const isHTMLElement = (value: EventTarget): value is HTMLElement =>
  Object.prototype.isPrototypeOf.call(HTMLElement.prototype, value);

// The kit's Czech parser rejects a dot before onValueChange can normalize it.
const validateDecimalInput = (event: InputEvent<HTMLInputElement>) => {
  const data = "data" in event.nativeEvent ? event.nativeEvent.data : null;
  if (!Schema.is(Schema.String)(data)) {
    return;
  }
  const input = event.currentTarget;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  const next = (input.value.slice(0, start) + data + input.value.slice(end)).replaceAll(/\s/gu, "");
  if (!/^\d*(?:[.,]\d*)?$/u.test(next)) {
    event.preventDefault();
  }
};

export const VariantRangeFilter = ({
  filter,
  onChange,
  onReach,
  value,
}: {
  filter: FilterDefinition;
  onChange: (value: NumericRange) => void;
  /** The shopper is about to type a limit: a field got the focus or the mouse. */
  onReach: () => void;
  value: NumericRange;
}) => {
  const cs = useDictionary();
  const label = filter.dimension
    ? cs.variants.dimensionLabel(cs.variants.dimensions[filter.dimension], filter.unit ?? "mm")
    : filter.label;
  // Controlled strings preserve empty/trailing-decimal text and accept both separators.
  const [inputs, setInputs] = useState(() => value.map((number) => formatter.format(number)));
  const [sliderRevision, setSliderRevision] = useState(0);
  const stops = useMemo(
    () => [...new Set(filter.values.values())].toSorted((left, right) => left - right),
    [filter.values],
  );
  const reachByMouse = ({ pointerType }: PointerEvent) => {
    // A finger that only scrolls past enters the field too.
    if (pointerType === "mouse") {
      onReach();
    }
  };
  const updateSlider = (next: NumericRange) => {
    onChange(next);
    setInputs(next.map((number) => formatter.format(number)));
    setSliderRevision((revision) => revision + 1);
  };
  const snap = (number: number, index: 0 | 1) => {
    const [first, ...remaining] = stops.filter((stop) =>
      index === 0 ? stop <= value[1] : stop >= value[0],
    );
    if (first === undefined) {
      throw new TypeError("Reduce of empty array with no initial value");
    }
    let closest = first;
    for (const stop of remaining) {
      if (Math.abs(stop - number) < Math.abs(closest - number)) {
        closest = stop;
      }
    }
    return closest;
  };
  // Keep the real measurement scale (including ARIA values). The kit supports a fixed
  // step, so arrows and Page keys must move to the next existing dimension across uneven gaps.
  const stepSlider = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isHTMLElement(event.target) || event.target.getAttribute("role") !== "slider") {
      return;
    }
    const forward = ["ArrowRight", "ArrowUp", "PageUp"].includes(event.key);
    const backward = ["ArrowLeft", "ArrowDown", "PageDown"].includes(event.key);
    if (!forward && !backward) {
      return;
    }
    const index = event.target.dataset.index === "0" ? 0 : 1;
    const next = forward
      ? stops.find((stop) => stop > value[index])
      : stops.findLast((stop) => stop < value[index]);
    event.preventDefault();
    event.stopPropagation();
    if (next === undefined || (index === 0 ? next > value[1] : next < value[0])) {
      return;
    }
    updateSlider(index === 0 ? [next, value[1]] : [value[0], next]);
  };
  const updateEndpoint = (index: 0 | 1, next: number) => {
    if (!Number.isFinite(next) || next < filter.bounds[0] || next > filter.bounds[1]) {
      return;
    }
    if (index === 0 ? next > value[1] : next < value[0]) {
      return;
    }
    onChange(index === 0 ? [next, value[1]] : [value[0], next]);
  };
  const updateInput = (index: 0 | 1, text: string) => {
    const normalized = text.replace(".", ",");
    setInputs((current) =>
      current.map((input, position) => (position === index ? normalized : input)),
    );
    const number = normalized.replaceAll(/\s/gu, "").replace(",", ".");
    if (/^\d+(?:\.\d+)?$/u.test(number)) {
      updateEndpoint(index, Number(number));
    }
  };

  return (
    <div
      className="sf-variant-filter-range w-full min-w-0 py-(--dimension-12) md:w-(--sf-variant-filter-measurement-width) md:px-(--dimension-12) md:py-0"
      onKeyDownCapture={stepSlider}
    >
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-end gap-(--dimension-8)">
        <NumericInput
          allowMouseWheel={false}
          className="w-(--sf-variant-filter-input-width)"
          key={`minimum-${sliderRevision}`}
          locale="cs-CZ"
          max={value[1]}
          min={filter.bounds[0]}
          onValueChange={({ value: text }) => updateInput(0, text)}
          precision={6}
          size="sm"
          step={filter.step}
          value={inputs[0]}
        >
          <NumericInput.Control>
            <NumericInput.Input
              aria-label={`${cs.filters.minimum} – ${label}`}
              onBeforeInput={validateDecimalInput}
              onFocus={onReach}
              onPointerEnter={reachByMouse}
            />
          </NumericInput.Control>
        </NumericInput>
        <Slider
          aria-label={[`${cs.filters.minimum} – ${label}`, `${cs.filters.maximum} – ${label}`]}
          className="[&>div:first-child]:justify-center [&_label]:whitespace-nowrap [&_label]:text-(length:--sf-variant-filter-label-font-size) [&_label]:leading-(--sf-variant-filter-label-line-height) [&_[data-part=control]]:min-h-(--height-form-control-sm)"
          formatValue={(next) => formatter.format(next)}
          label={label}
          max={filter.bounds[1]}
          min={filter.bounds[0]}
          minStepsBetweenThumbs={0}
          onChange={(next) => {
            if (next[0] !== undefined && next[1] !== undefined) {
              updateSlider([
                next[0] === value[0] ? value[0] : snap(next[0], 0),
                next[1] === value[1] ? value[1] : snap(next[1], 1),
              ]);
            }
          }}
          size="sm"
          step={filter.step}
          value={value}
        />
        <NumericInput
          allowMouseWheel={false}
          className="w-(--sf-variant-filter-input-width)"
          key={`maximum-${sliderRevision}`}
          locale="cs-CZ"
          max={filter.bounds[1]}
          min={value[0]}
          onValueChange={({ value: text }) => updateInput(1, text)}
          precision={6}
          size="sm"
          step={filter.step}
          value={inputs[1]}
        >
          <NumericInput.Control>
            <NumericInput.Input
              aria-label={`${cs.filters.maximum} – ${label}`}
              onBeforeInput={validateDecimalInput}
              onFocus={onReach}
              onPointerEnter={reachByMouse}
            />
          </NumericInput.Control>
        </NumericInput>
      </div>
    </div>
  );
};
