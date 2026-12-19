import { createHash, randomBytes } from 'node:crypto';

/**
 * One fictitious test customer per test. The token is random per call, so no two tests, targets or runs share an e-mail,
 * a company ID or an order. Everything the shop or the back office stores carries `AKROS-E2E-<token>`, which marks it as
 * test data (not to be fulfilled). E-mails are plus-aliases on example.com, a domain nobody can read.
 */
export interface Address {
  firstName: string;
  lastName: string;
  street: string;
  city: string;
  postalCode: string;
  /** Nine national digits, a Czech mobile number (the phone input keeps it as +420…). */
  phone: string;
}

export interface Identity {
  token: string;
  /** akros-e2e+<token>@example.com */
  email: string;
  /** A password that meets the 12-character minimum; random per identity, never reused, never logged. */
  password: string;
  /** "AKROS-E2E-<token> TEST - do not fulfil" in "Firma" and in the order note. */
  company: string;
  note: string;
  /** 8 digits, valid mod-11 check digit, derived from the token. */
  ico: string;
  dic: string;
  billing: Address;
  delivery: Address;
}

/** Czech IČO check digit for the first 7 digits (weights 8..2, mod 11). */
export function icoCheckDigit(first7: string): number {
  const sum = [...first7].reduce((total, digit, index) => total + Number(digit) * (8 - index), 0);
  const rest = sum % 11;
  return rest === 0 ? 1 : rest === 1 ? 0 : 11 - rest;
}

export const isValidIco = (ico: string): boolean =>
  /^\d{8}$/u.test(ico) && icoCheckDigit(ico.slice(0, 7)) === Number(ico[7]);

/** Digits taken from a hash of `seed`, `length` of them, the first never zero. */
function digitsOf(seed: string, length: number): string {
  const hash = createHash('sha256').update(seed).digest();
  let digits = '';
  for (const byte of hash) digits += String(byte % 10);
  const trimmed = digits.slice(0, length);
  return `${(Number(trimmed[0]) % 9) + 1}${trimmed.slice(1)}`;
}

export function newIdentity(): Identity {
  const token = randomBytes(5).toString('hex');
  const label = `AKROS-E2E-${token}`;
  const icoBody = digitsOf(`ico:${token}`, 7);
  const ico = `${icoBody}${icoCheckDigit(icoBody)}`;
  // 601 and 602 are in the Czech mobile range the phone input accepts (609, for one, is not).
  const phone = (prefix: string, kind: string) => `${prefix}${digitsOf(`phone:${kind}:${token}`, 6)}`;
  return {
    token,
    email: `akros-e2e+${token}@example.com`,
    password: `${randomBytes(12).toString('base64url')}-aA1`,
    company: `${label} TEST - do not fulfil`,
    note: `${label} TEST - do not fulfil`,
    ico,
    dic: `CZ${ico}`,
    billing: {
      firstName: label,
      lastName: 'Fakturace',
      street: 'Fakturační 1',
      city: 'Praha',
      postalCode: '110 00',
      phone: phone('601', 'billing'),
    },
    delivery: {
      firstName: label,
      lastName: 'Dodání',
      street: 'Dodací 2',
      city: 'Brno',
      postalCode: '602 00',
      phone: phone('602', 'delivery'),
    },
  };
}
