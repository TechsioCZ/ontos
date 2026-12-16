import type { PageFacts } from './html.ts';
import type { Surface } from './recorder.ts';

/*
 * Two scanners the acceptance runs over what a visitor could see. The leak scanner looks for the secrets of the run
 * (client secret, bearer token, a hidden Product's canary) and for anything that looks like a token in every text a browser
 * or a log could show: HTML, bundles, hydration state, cookies, URLs, the network log and the logs and spans. The XSS
 * scanner looks at a rendered page for the signs of injected editorial text becoming code.
 */

export interface Canary {
  /** What the value is, for the report; the value itself is never reported. */
  readonly label: string;
  readonly value: string;
}

export interface LeakFinding {
  readonly label: string;
  readonly surface: string;
}

const TOKEN_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'a JWT-shaped token', pattern: /eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/u },
  { label: 'an Authorization credential', pattern: /\b(?:Bearer|Basic)\s+[\w.~+/=-]{12,}/u },
  { label: 'an OAuth client secret parameter', pattern: /\bclient_secret=/u },
];

export interface LeakScanOptions {
  /** Look for token patterns as well as the given canaries; off for a surface that legitimately names them. */
  readonly tokenPatterns?: boolean;
}

/** Every canary, and every token pattern, found in the given surfaces. Empty means nothing leaked. */
export const scanForLeaks = (
  surfaces: readonly Surface[],
  canaries: readonly Canary[],
  options: LeakScanOptions = {},
): readonly LeakFinding[] => {
  const findings: LeakFinding[] = [];
  for (const surface of surfaces) {
    for (const canary of canaries) {
      const stated = surface.statedToCaller?.includes(canary.value) === true;
      if (!stated && canary.value.length > 0 && surface.text.includes(canary.value)) {
        findings.push({ label: canary.label, surface: surface.name });
      }
    }
    if (options.tokenPatterns !== false) {
      for (const { label, pattern } of TOKEN_PATTERNS) {
        if (pattern.test(surface.text)) {
          findings.push({ label, surface: surface.name });
        }
      }
    }
  }
  return findings;
};

export interface CookieFinding {
  readonly cookie: string;
  readonly problem: string;
}

/** The flags a session cookie of a storefront must carry; `secure` is required only where the origin is https. */
export const scanCookies = (
  setCookies: readonly string[],
  options: { readonly https: boolean },
): readonly CookieFinding[] => {
  const findings: CookieFinding[] = [];
  for (const header of setCookies) {
    const name = header.split('=', 1)[0] ?? header;
    const flags = header.toLowerCase();
    if (!flags.includes('httponly')) {
      findings.push({ cookie: name, problem: 'is readable by script (no HttpOnly)' });
    }
    if (!/samesite=(?:lax|strict)/u.test(flags)) {
      findings.push({ cookie: name, problem: 'has no SameSite=Lax or Strict' });
    }
    if (options.https && !flags.includes('secure')) {
      findings.push({ cookie: name, problem: 'is not Secure on an https origin' });
    }
  }
  return findings;
};

/** A payload of untrusted editorial text, and the byte sequences that must never reach a page verbatim. */
export interface XssPayload {
  readonly id: string;
  /** The text as an editor would type it. */
  readonly text: string;
  /** Sequences that would make the payload live if they appeared unescaped in HTML or JSON-LD. */
  readonly unescaped: readonly string[];
}

export const XSS_FLAG = '__xss';
/** The scheme of a script URL, spelled in parts: it is test data for an editorial field, never a link of this code. */
const SCRIPT_SCHEME = ['java', 'script'].join('');
const LINE_SEPARATOR = String.fromCodePoint(0x20_28);
const PARAGRAPH_SEPARATOR = String.fromCodePoint(0x20_29);
const fire = `window.${XSS_FLAG}=(window.${XSS_FLAG}||0)+1`;

export const xssPayloads: readonly XssPayload[] = [
  { id: 'script-element', text: `<script>${fire}</script>`, unescaped: [`<script>${fire}`] },
  { id: 'img-onerror', text: `<img src=x onerror="${fire}">`, unescaped: ['<img src=x onerror'] },
  { id: 'svg-onload', text: `<svg onload="${fire}">`, unescaped: ['<svg onload'] },
  { id: 'attribute-breakout', text: `" onmouseover="${fire}" x="`, unescaped: ['" onmouseover="'] },
  { id: 'json-ld-breakout', text: `</script><script>${fire}</script>`, unescaped: [`</script><script>${fire}`] },
  { id: 'javascript-url', text: `${SCRIPT_SCHEME}:${fire}`, unescaped: [] },
  { id: 'line-separator', text: `a${LINE_SEPARATOR}b${PARAGRAPH_SEPARATOR}c`, unescaped: [] },
  { id: 'template-literal', text: `\${${fire}}`, unescaped: [] },
];

export interface InjectionBaseline {
  /** How many executable scripts the page has without the payload: the framework's own. */
  readonly executableScripts: number;
}

/**
 * What a rendered page shows of a payload: violations only. `html` is the first response, `facts` its parse. A page is
 * safe when the payload's tag-forming sequences are escaped, no event-handler attribute or `javascript:` link appeared,
 * no new executable script exists, and every JSON document in a non-executable script still parses.
 */
export const inspectInjection = (
  html: string,
  facts: PageFacts,
  payload: XssPayload,
  baseline: InjectionBaseline,
): readonly string[] => {
  const violations: string[] = [];
  for (const sequence of payload.unescaped) {
    if (html.includes(sequence)) {
      violations.push(`${payload.id}: ${JSON.stringify(sequence)} reached the page unescaped`);
    }
  }
  if (facts.eventHandlerAttributes.length > 0) {
    violations.push(`${payload.id}: event-handler attributes ${facts.eventHandlerAttributes.join(', ')}`);
  }
  for (const link of facts.links) {
    if (/^\s*(?:javascript|data|vbscript):/iu.test(link)) {
      violations.push(`${payload.id}: a link takes the scheme of ${link.slice(0, 24)}`);
    }
  }
  if (facts.executableScripts > baseline.executableScripts) {
    violations.push(
      `${payload.id}: ${facts.executableScripts - baseline.executableScripts} executable script(s) beyond the page's own`,
    );
  }
  for (const document of facts.embeddedJson) {
    if (!document.valid) {
      violations.push(`${payload.id}: a ${document.type || 'script'} JSON document no longer parses`);
    }
    if (/<\/script/iu.test(document.raw)) {
      violations.push(`${payload.id}: a JSON document holds a literal </script`);
    }
  }
  return violations;
};
