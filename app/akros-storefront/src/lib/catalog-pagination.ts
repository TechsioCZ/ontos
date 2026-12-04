/** Keep decimal prefix parsing for existing listing URLs, including "2.5" and "2x". */
export const catalogPageNumber = (value: string): number => {
  const [prefix] = /^\s*[+-]?\d+/u.exec(value) ?? [];
  const page = Number(prefix);
  return Math.max(Number.isFinite(page) ? page : 1, 1);
};
