/**
 * The primary language subtags of ISO 639-1, which is the whole of what the router calls a known language. The list is
 * closed on purpose: a path word is a language request only when its subtag is here, or is a language the application
 * configures, so a content word of a shop (`tv`, `pc-hry`, `faq`, `new`) is never read as a language. A first path
 * segment that is one of these codes and is meant as a content path is claimed by a path namespace or a reserved path.
 */
const ISO_639_1 = new Set(
  (
    'aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en ' +
    'eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ' +
    'ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ' +
    'ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st ' +
    'su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu'
  ).split(' '),
);

/** `language[-script][-region]`: two or three letters, an optional four-letter script, an optional region of two letters or three digits. */
const languageTagPattern = /^(?<language>[A-Za-z]{2,3})(?:-[A-Za-z]{4})?(?:-(?:[A-Za-z]{2}|\d{3}))?$/u;

/**
 * Whether a path segment is a language tag in the shape of BCP 47 `language[-script][-region]`, in any case, whose
 * language subtag is known: an ISO 639-1 code, or the language subtag of a language the application configures.
 * Nothing else is a tag, whatever it looks like: `tv`, `pc-hry`, `led-zarovky`, `faq`, `new`, `de-CH-1996`.
 */
export const isLanguageTag = (segment: string, configuredSubtags: ReadonlySet<string>): boolean => {
  const language = languageTagPattern.exec(segment)?.groups?.['language']?.toLowerCase();
  return language !== undefined && (ISO_639_1.has(language) || configuredSubtags.has(language));
};
