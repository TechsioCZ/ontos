import { Chart } from '@techsio/ui-kit/molecules/chart';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { Effect } from 'effect';
import { afterEach, expect, it } from 'effect-rstest';

const kc = new Intl.NumberFormat('cs-CZ', { currency: 'CZK', maximumFractionDigits: 0, style: 'currency' });
afterEach(() => {
  cleanup();
});

const chartSurface = (container: HTMLElement): SVGSVGElement => {
  const svg = container.querySelector<SVGSVGElement>('svg.ts-chart');
  if (svg === null) {
    throw new Error('Chart did not render its SVG surface');
  }
  return svg;
};

const visibleTooltip = (container: HTMLElement): HTMLElement => {
  const tooltip = container.querySelector<HTMLElement>('.ts-chart-tooltip');
  if (tooltip === null || tooltip.hasAttribute('hidden') || !tooltip.querySelector('.ts-chart-tooltip__row')) {
    throw new Error('Tooltip is not visible yet');
  }
  return tooltip;
};

/** Keyboard users reach the data like pointer users: focusing the chart selects a point, arrows move it. */
const tooltipOf = (container: HTMLElement) =>
  Effect.gen(function* openTooltipByKeyboard() {
    const svg = chartSurface(container);
    fireEvent.focus(svg);
    fireEvent.keyDown(svg, { key: 'ArrowRight' });
    return yield* Effect.promise(() => waitFor(() => visibleTooltip(container)));
  });

it.live('opens a single-series tooltip with a swatch by keyboard', () =>
  Effect.gen(function* chartTooltipCase() {
    const { container } = render(
      <Chart
        ariaLabel="Tržby z faktur"
        data={[
          { label: '19. 4. 2026', value: 120_500 },
          { label: '20. 4. 2026', value: 614_027 },
        ]}
        formatValue={(value) => kc.format(value)}
        height={260}
        initialWidth={640}
        locale="cs-CZ"
        type="bar"
        valueLabel="Tržby"
        x="label"
        y="value"
      />,
    );
    const tooltip = yield* tooltipOf(container);
    const row = tooltip.querySelector('.ts-chart-tooltip__row');
    expect(row?.querySelector('.ts-chart-tooltip__swatch')).not.toBeNull();
    expect(tooltip.classList.contains('chart-tooltip')).toBe(true);
  }),
);

it.live('opens a swatch for each series in a stacked column', () =>
  Effect.gen(function* chartTooltipCase() {
    const { container } = render(
      <Chart
        ariaLabel="Příjmy a výdaje"
        data={[
          { label: 'led 26', series: 'Příjmy uhrazené', value: 1000 },
          { label: 'led 26', series: 'Výdaje uhrazené', value: 400 },
          { label: 'úno 26', series: 'Příjmy uhrazené', value: 2000 },
          { label: 'úno 26', series: 'Výdaje uhrazené', value: 800 },
        ]}
        formatValue={(value) => kc.format(value)}
        height={260}
        initialWidth={640}
        locale="cs-CZ"
        series="series"
        stacked
        type="bar"
        x="label"
        y="value"
      />,
    );
    const tooltip = yield* tooltipOf(container);
    const rows = [...tooltip.querySelectorAll('.ts-chart-tooltip__row')];
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.querySelector('.ts-chart-tooltip__swatch') !== null)).toBe(true);
  }),
);
