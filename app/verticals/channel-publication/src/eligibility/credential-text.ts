/*
 * Whether a text carries something that looks like a credential (#1725). The patterns are anchored on a credential-shaped token,
 * never on a word: a product that is called "standard bearer" or "Victoria's Secret: Bombshell" is not a leak. A pattern here
 * is a floor for what no public document or address may say, not a proof that a text is clean.
 */

/** Characters of a token: a base64url, hexadecimal or key-like value. */
const TOKEN = String.raw`[\w.~+/=-]`;

/** The names under which a secret is written. */
const SECRET_NAME = String.raw`(?:token|secret|passw(?:or)?d|signature|(?:api|access)[_-]?key|session[_-]?id)`;

/**
 * What a value has to look like to be a credential when only a colon or spaces separate it from its name, as prose does:
 * an unbroken run of at least six characters with both a letter and a digit, or a long run of token characters. A word
 * or a year after "Secret:" is neither.
 */
const CREDENTIAL_VALUE = String.raw`(?:(?=[a-z_]*\d)(?=\d*[a-z_])\w{6,}|${TOKEN}{24,})`;

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  // A JSON web token: three dot-separated base64url parts, the first of which starts with an encoded `{"`.
  /eyJ[\w-]+\.[\w-]+\.[\w-]+/u,
  // `Bearer` followed by blank space of any kind (a tab and a decoded non-breaking space included) and a token: at least
  // eight characters with a digit in them, or a long one. A word that follows a bearer in prose is neither.
  new RegExp(String.raw`\bbearer\s+(?:(?=${TOKEN}*\d)${TOKEN}{8,}|${TOKEN}{24,})`, 'iu'),
  // The key shapes of a payment provider and of a cloud provider.
  /\b(?:sk|pk|rk)_(?:live|test)_\w{8,}/iu,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u,
  /x-amz-signature/iu,
  // An assignment as a query, a cookie or a configuration writes it, with no space: `token=x`, `;jsessionid=x`.
  new RegExp(String.raw`${SECRET_NAME}=[^\s&;]{3,}`, 'iu'),
  // A named value in prose or a header (`password: x`, `"token": "x"`), only when the value is shaped like a secret.
  new RegExp(String.raw`${SECRET_NAME}["']?\s*[:=]\s*["']?${CREDENTIAL_VALUE}`, 'iu'),
];

export const carriesCredential = (text: string): boolean => CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text));
