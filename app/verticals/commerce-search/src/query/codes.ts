/** Exact candidate strings only. Core confirms owner-attributed codes in the admitted slice. */
export const detectCodes = (text: string): readonly string[] => {
  const probe = text.trim().toUpperCase();
  return probe.length > 0 && probe.length <= 200 && probe.isWellFormed() && !/\p{Cc}/u.test(probe) ? [probe] : [];
};
