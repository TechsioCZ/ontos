/** A served document cut at the end of its head: what a crawler that reads no script sees of each part. */
export interface DocumentParts {
  readonly body: string;
  readonly head: string;
}

/** The head of the document is everything before its first `</head>`, and the body everything after; no `</head>` is no head. */
export const documentParts = (html: string): DocumentParts => {
  const headEnd = html.indexOf('</head>');
  return headEnd === -1
    ? { body: html, head: '' }
    : { body: html.slice(headEnd + '</head>'.length), head: html.slice(0, headEnd) };
};

/** What a page's head must state, each as the text that has to be in the head and in no other part of the document. */
export interface HeadExpectation {
  readonly canonical: string;
  readonly hreflangs: readonly { readonly href: string; readonly hreflang: string }[];
  readonly robots: string;
  readonly title: string;
}

const countOf = (text: string, part: string): number => text.split(part).length - 1;

/**
 * Every way the head of a rendered document is not what the page states: a tag missing from the head, a tag in the body,
 * a second title, or structured data that is not valid JSON. An empty list is a head a crawler can read without running a script.
 */
/** The texts of the structured data (JSON-LD) a head carries, as written. */
export const structuredData = (head: string): readonly string[] =>
  [...head.matchAll(/<script data-rh="true" type="application\/ld\+json">(?<text>.*?)<\/script>/gu)].map(
    (found) => found.groups?.['text'] ?? '',
  );

export const headProblems = (html: string, expected: HeadExpectation): readonly string[] => {
  const { body, head } = documentParts(html);
  const wanted = [
    ['title', `<title data-rh="true">${expected.title}</title>`],
    ['canonical', `<link data-rh="true" href="${expected.canonical}" rel="canonical">`],
    ['robots', `<meta data-rh="true" content="${expected.robots}" name="robots">`],
    ...expected.hreflangs.map(({ href, hreflang }) => [
      `hreflang ${hreflang}`,
      `<link data-rh="true" href="${href}" hreflang="${hreflang}" rel="alternate">`,
    ]),
  ] as const;
  const problems: string[] = [];
  if (head === '') {
    problems.push('the document has no head');
  }
  for (const [name, tag] of wanted) {
    if (!head.includes(tag)) {
      problems.push(`${name} is not in the head`);
    }
    if (body.includes(tag)) {
      problems.push(`${name} is in the body`);
    }
  }
  if (countOf(html, '<title') !== 1) {
    problems.push(`the document has ${countOf(html, '<title')} titles`);
  }
  if (countOf(head, 'rel="canonical"') !== 1 || body.includes('rel="canonical"')) {
    problems.push('the canonical address is not stated exactly once, in the head');
  }
  if (structuredData(head).length === 0) {
    problems.push('no structured data is in the head');
  }
  if (body.includes('application/ld+json')) {
    problems.push('structured data is in the body');
  }
  for (const text of structuredData(head)) {
    try {
      JSON.parse(text);
    } catch {
      problems.push('a structured data script is not JSON');
    }
  }
  return problems;
};
