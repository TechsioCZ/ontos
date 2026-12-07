const credentialKey =
  /password|passwd|pwd|secret|credential|api[-_]?key|^(?:access_token|refresh_token|id_token|authorization|confirmation)$/u;

/** Do not pass accidental credential queries into Next's router, error pages or request diagnostics. */
export const hasCredentialQuery = (url: URL, depth = 0): boolean =>
  [...url.searchParams].some(([key, value]) => {
    // Fold ASCII only, as the original query-key match does.
    if (credentialKey.test(key.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase()))) {
      return true;
    }
    if (key.toLowerCase() !== "returnto") {
      return false;
    }
    if (depth >= 4) {
      return true;
    }
    try {
      return hasCredentialQuery(new URL(value, "https://return.invalid"), depth + 1);
    } catch {
      return true;
    }
  });
