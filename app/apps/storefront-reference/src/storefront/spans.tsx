import type { RenderSpan, RenderSpans } from '@app/storefront-foundation/render/view';
import { Link } from '@techsio/ui-kit/atoms/link';

import { keyed } from './keyed.ts';

const SpanView = ({ span }: { readonly span: RenderSpan }) => {
  if (span.kind === 'link') {
    return (
      <Link external={span.external} href={span.href}>
        {span.text}
      </Link>
    );
  }
  if (span.emphasis === 'strong') {
    return <strong>{span.text}</strong>;
  }
  return span.emphasis === 'emphasis' ? <em>{span.text}</em> : span.text;
};

/** Inline text: a link is shown only where the view proved its target; everything else is text, never markup. */
export const SpansView = ({ spans }: { readonly spans: RenderSpans }) => (
  <>
    {keyed(spans, ({ text }) => text).map(({ item, key }) => (
      <SpanView key={key} span={item} />
    ))}
  </>
);
