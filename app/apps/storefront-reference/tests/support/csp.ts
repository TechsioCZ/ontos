import { inlineScriptHashSources } from '@app/storefront-foundation/bff';
import { Layer, Effect } from 'effect';
import { Digest } from 'effect/crypto';

/** An inline script of a page and whether a browser enforcing the page's policy would run it. */
export interface InlineScriptVerdict {
  readonly allowed: boolean;
  readonly text: string;
}

const INLINE_SCRIPT = /<script(?<attributes>\s[^>]*)?>(?<text>[\s\S]*?)<\/script>/giu;

/** Whether a browser enforcing the policy of a page of this origin loads an image from this address. */
export const imageAllowed = (policy: string, pageOrigin: string, src: string): boolean => {
  const [, ...sources] = (policy.split(';').find((part) => part.trim().startsWith('img-src')) ?? '')
    .trim()
    .split(/\s+/u);
  const { origin } = new URL(src, pageOrigin);
  return sources.includes(origin) || (sources.includes("'self'") && origin === pageOrigin);
};

/**
 * What a browser does with the inline scripts of a page under its `script-src`: one runs only if it carries a nonce the
 * policy states, or its text hashes to a source the policy states. (`'self'` covers external scripts, not inline ones.)
 */
export const inlineScriptVerdicts = (policy: string, html: string) =>
  Effect.gen(function* verdicts() {
    const crypto = yield* Layer.build(Digest.layerWebCrypto);
    const sources = new Set(
      (policy.split(';').find((part) => part.trim().startsWith('script-src')) ?? '').trim().split(/\s+/u).slice(1),
    );
    const scripts = [...html.matchAll(INLINE_SCRIPT)].filter(
      ({ groups }) => !/\ssrc\s*=/iu.test(groups?.['attributes'] ?? ''),
    );
    return yield* Effect.forEach(
      scripts,
      ({ groups }) =>
        Effect.gen(function* verdict() {
          const text = groups?.['text'] ?? '';
          const nonce = /\snonce="(?<value>[^"]*)"/iu.exec(groups?.['attributes'] ?? '')?.groups?.['value'];
          const [hash] = yield* inlineScriptHashSources(`<script>${text}</script>`).pipe(Effect.provideContext(crypto));
          const allowed =
            (nonce !== undefined && sources.has(`'nonce-${nonce}'`)) || (hash !== undefined && sources.has(hash));
          return { allowed, text } satisfies InlineScriptVerdict;
        }),
      { concurrency: 1 },
    );
  }).pipe(Effect.scoped);
