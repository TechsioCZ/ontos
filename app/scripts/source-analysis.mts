/** Source text one memoized analysis retains, in characters; the oldest texts leave first. */
const RETAINED_SOURCE_CHARACTERS = 32_000_000;

/**
 * A pure analysis of source text that runs once per distinct text. The boundary checks ask the same questions of the
 * same sources for every contribution of every module, and a source string never changes, so its text is its identity.
 */
export const analyzedOncePerSource = <Value,>(
  analyze: (source: string) => Value,
  retainedCharacters = RETAINED_SOURCE_CHARACTERS,
): ((source: string) => Value) => {
  const analyses = new Map<string, { readonly value: Value }>();
  let characters = 0;
  return (source) => {
    const known = analyses.get(source);
    if (known !== undefined) {
      return known.value;
    }
    const value = analyze(source);
    analyses.set(source, { value });
    characters += source.length;
    for (const oldest of analyses.keys()) {
      if (characters <= retainedCharacters) {
        break;
      }
      analyses.delete(oldest);
      characters -= oldest.length;
    }
    return value;
  };
};
