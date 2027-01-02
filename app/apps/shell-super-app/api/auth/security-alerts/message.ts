import { Array as Arr, Predicate } from 'effect';

import type { SecurityAlertDetails, SecurityAlertRule } from './finding.ts';
import { SEVERITY_RANK } from './finding.ts';
import type { SecurityAlertMessage } from './mailer.ts';
import { browserFamily } from './rules.ts';
import type { ClaimedEmail, SecurityAlert } from './db/store.ts';

/** Names the accounts an e-mail mentions; a deleted account is not among them. */
type AccountNames = ReadonlyMap<string, string>;

interface RuleText {
  /** One plain sentence: what happened. */
  readonly happened: (alert: SecurityAlert) => string;
  /** Short enough for the subject on a phone and for a list. */
  readonly short: string;
  readonly todo: string;
}

const signOutAndChange = 'změňte heslo a ukončete všechna přihlášení účtu';
const CHANGES = new Map([
  ['credential_changed', 'Heslo účtu bylo změněno.'],
  ['credential_created', 'Účtu bylo nastaveno nové heslo.'],
  ['credential_removed', 'Heslo účtu bylo odstraněno.'],
]);

const RULE_TEXTS = {
  'audit-evidence-lost': {
    happened: () => 'Část záznamů o přihlášení se neuložila. Případné zneužití by v té době nebylo vidět.',
    short: 'Chybí záznamy o přihlášení',
    todo: 'Řekněte správci, ať ověří databázi v době před uvedeným časem.',
  },
  'auth-table-truncated': {
    happened: () => 'Někdo přímo v databázi najednou smazal všechna přihlášení nebo hesla.',
    short: 'Smazána všechna přihlášení nebo hesla',
    todo: 'Zeptejte se správce, zda to byla plánovaná údržba. Pokud ne, ihned změňte hesla k databázi.',
  },
  'credential-change': {
    happened: ({ details }) => CHANGES.get(details.changes?.[0] ?? '') ?? 'Heslo účtu bylo změněno.',
    short: 'Změna hesla',
    todo: `Zeptejte se držitele účtu, zda o tom ví. Pokud ne, ${signOutAndChange}.`,
  },
  'credential-change-outside-app': {
    happened: ({ details }) =>
      (details.accounts ?? 0) > 1
        ? 'Někdo změnil hesla více účtů přímo v databázi, mimo OntOS.'
        : 'Někdo změnil heslo účtu přímo v databázi, mimo OntOS.',
    short: 'Heslo změněno mimo OntOS',
    todo: 'Zeptejte se správce, zda to udělal. Pokud ne, ihned změňte hesla k databázi i k dotčeným účtům.',
  },
  'failed-sign-ins-account': {
    happened: ({ details, eventCount }) =>
      details.signedInAfter === true
        ? `Po mnoha špatných heslech (${String(eventCount)}) se přihlášení podařilo.`
        : `Někdo mnohokrát zadal špatné heslo (${String(eventCount)}).`,
    short: 'Mnoho neúspěšných přihlášení',
    todo: 'Zeptejte se držitele účtu, zda to byl on. Pokud ne, nastavte účtu silnější heslo.',
  },
  'failed-sign-ins-source': {
    happened: () => 'Někdo z jednoho místa zkoušel hesla k více účtům.',
    short: 'Zkoušení hesel k více účtům',
    todo: 'Pokud to nebyl váš test, zkontrolujte, zda se některý účet nepřihlásil z nového zařízení.',
  },
  'new-device': {
    happened: () => 'Někdo se přihlásil ze zařízení, které tento účet ještě nepoužil.',
    short: 'Přihlášení z nového zařízení',
    todo: `Zeptejte se držitele účtu, zda to byl on. Pokud ne, ${signOutAndChange}.`,
  },
  'personal-data-export': {
    happened: ({ details }) =>
      details.machine === true
        ? 'Napojený systém poprvé stáhl osobní údaje.'
        : 'Někdo z OntOS stáhl osobní údaje nebo více dokumentů.',
    short: 'Stažení osobních údajů',
    todo: 'Ověřte, že to patřilo k práci.',
  },
  'refused-access-burst': {
    happened: ({ details }) =>
      details.refusals?.includes('session_refused') === true
        ? 'Někdo mnohokrát zkoušel neplatné přihlášení. OntOS ho nepustil.'
        : 'Někdo mnohokrát zkoušel neplatný přístupový klíč. OntOS ho nepustil.',
    short: 'Mnoho odmítnutých pokusů o přístup',
    todo: 'Pokud jste nedávno měnili klíč, najděte napojení, které používá starý. Jinak stačí sledovat, zda se to opakuje.',
  },
  'session-moved': {
    happened: () => 'Jedno přihlášení bylo použito na dvou různých zařízeních. Mohlo být odcizeno.',
    short: 'Přihlášení použito na dvou zařízeních',
    todo: 'Ukončete všechna přihlášení účtu a změňte heslo.',
  },
  'sessions-ended-in-bulk': {
    happened: ({ eventCount }) => `Někdo najednou odhlásil mnoho lidí (ukončená přihlášení: ${String(eventCount)}).`,
    short: 'Hromadné odhlášení',
    todo: 'Ověřte, zda to byl záměr. Pokud ne, zkontrolujte také změny hesel.',
  },
  'unusual-customer-reads': {
    happened: ({ details }) =>
      `Účet si zobrazil neobvykle mnoho údajů o zákaznících (záznamy: ${String(details.customerRecords ?? 0)}, detaily: ${String(details.customerDetails ?? 0)}).`,
    short: 'Neobvykle mnoho údajů o zákaznících',
    todo: `Zeptejte se držitele účtu, co dělal. Pokud o tom neví, ${signOutAndChange}.`,
  },
} satisfies Record<SecurityAlertRule, RuleText>;
const textOf = (rule: SecurityAlertRule): RuleText => RULE_TEXTS[rule];

const BROWSERS = new Map([
  ['Edg', 'Edge'],
  ['HeadlessChrome', 'Chrome řízený programem'],
  ['OPR', 'Opera'],
  ['SamsungBrowser', 'Samsung Internet'],
]);
const PLATFORMS = new Map([
  ['CrOS', 'ChromeOS'],
  ['Macintosh', 'macOS'],
]);

const TIME = new Intl.DateTimeFormat('cs-CZ', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Prague' });
const SHORT_TIME = new Intl.DateTimeFormat('cs-CZ', {
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  month: 'numeric',
  timeZone: 'Europe/Prague',
});

const accountText = ({ accountId, details }: SecurityAlert, names: AccountNames) => {
  if ((details.accounts ?? 0) > 1) {
    return `více účtů (${String(details.accounts)})`;
  }
  return accountId === null ? null : (names.get(accountId) ?? 'smazaný účet');
};

const originText = ({ address, browser, platform }: SecurityAlertDetails) => {
  const family = browserFamily(browser ?? null);
  return [
    family === null ? null : (BROWSERS.get(family) ?? family),
    platform === undefined ? null : (PLATFORMS.get(platform) ?? platform),
    address === undefined ? null : `adresa ${address}`,
  ]
    .filter(Predicate.isNotNull)
    .join(', ');
};

const mostSevere = (alerts: readonly SecurityAlert[]) =>
  alerts.toSorted((left, right) => SEVERITY_RANK[right.severity] - SEVERITY_RANK[left.severity]);

const LISTED = 5;
const listLines = (alerts: readonly SecurityAlert[], names: AccountNames) => {
  const rest = alerts.length - LISTED;
  return [
    ...alerts
      .slice(0, LISTED)
      .map((alert) =>
        [`- ${SHORT_TIME.format(alert.firstEventAt)}`, textOf(alert.rule).short, accountText(alert, names)]
          .filter(Predicate.isNotNull)
          .join(', '),
      ),
    ...(rest > 0 ? [`- a další: ${String(rest)}`] : []),
  ];
};

const alertLines = (alert: SecurityAlert, others: readonly SecurityAlert[], names: AccountNames) => {
  const { happened, todo } = textOf(alert.rule);
  const account = accountText(alert, names);
  const origin = originText(alert.details);
  return [
    happened(alert),
    '',
    account === null ? null : `Účet: ${account}`,
    `Kdy: ${TIME.format(alert.firstEventAt)}`,
    origin === '' ? null : `Odkud: ${origin}`,
    alert.details.addressShared === true && origin !== '' ? 'Tuto adresu nejspíš používá více lidí.' : null,
    ...(others.length === 0 ? [] : ['Stalo se také:', ...listLines(others, names)]),
    '',
    `Co udělat: ${todo}`,
  ].filter(Predicate.isNotNull);
};

/** The accounts `securityAlertMessage` will name. */
export const accountsIn = (alerts: readonly SecurityAlert[]) =>
  Arr.dedupe(alerts.flatMap(({ accountId }) => (accountId === null ? [] : [accountId])));

/**
 * Plain Czech for one reader who is no technician, short enough for a phone. The subject alone says what happened and to
 * whom. Plain text, so nothing in it can be clicked or hidden.
 */
export const securityAlertMessage = (
  { alerts, kind }: Pick<ClaimedEmail, 'alerts' | 'kind'>,
  names: AccountNames,
): SecurityAlertMessage => {
  const sorted = mostSevere(alerts);
  const [worst, ...others] = sorted;
  if (worst !== undefined && kind === 'incident' && new Set(alerts.map(({ incident }) => incident)).size === 1) {
    return {
      subject: [textOf(worst.rule).short, accountText(worst, names)].filter(Predicate.isNotNull).join(': '),
      text: alertLines(worst, others, names).join('\n'),
    };
  }
  const count = String(alerts.length);
  return {
    subject:
      kind === 'summary' ? `Další bezpečnostní upozornění: ${count}` : `Ke kontrole v OntOS, počet událostí: ${count}`,
    text: [
      kind === 'summary'
        ? 'Upozornění je teď hodně, proto je posíláme najednou.'
        : 'Tyto události si prosím ověřte u držitelů účtů.',
      '',
      ...listLines(sorted, names),
      '',
      `Co udělat: Pokud držitel účtu o události neví, ${signOutAndChange}.`,
    ].join('\n'),
  };
};
