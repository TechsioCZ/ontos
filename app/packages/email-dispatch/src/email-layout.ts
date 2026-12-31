import type { OrderEmailLanguage } from './dispatcher/order-email-copy.ts';

export const escapeHtml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

export const paragraphs = (text: string): string =>
  text
    .split(/\n{2,}/u)
    .map((part) => `<p style="margin:0 0 14px">${escapeHtml(part).replaceAll('\n', '<br>')}</p>`)
    .join('');

// Mail clients fetch images long after submission, independently of the storefront that issued a link.
const logo = 'https://www.akros.cz/data/upload/images/assets/logo-1.png';
const colors = { agenda: '#0f766e', AKROS: '#fdc52f', OntOS: '#204578', ŠroubShop: '#c8102e' } as const;
type Theme = keyof typeof colors;

export const emailButton = (theme: Theme, label: string, url?: string): string => {
  const href = url === undefined ? '' : ` href="${escapeHtml(url)}"`;
  const ink = theme === 'AKROS' ? '#161616' : '#ffffff';
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
    <td align="center" bgcolor="${colors[theme]}" style="background:${colors[theme]};border-radius:10px;mso-padding-alt:15px 20px;">
      <a${href} style="display:block;padding:15px 20px;font:700 17px/24px Inter,Arial,Helvetica,sans-serif;color:${ink};-webkit-text-fill-color:${ink};text-decoration:none;border-radius:10px;">${escapeHtml(label)}</a>
    </td></tr></table>`;
};

const help = { cs: 'Potřebujete poradit?', en: 'Need help?', sk: 'Potrebujete poradiť?' };
const contacts = (language: OrderEmailLanguage, preview: boolean) =>
  `<strong>${help[language]}</strong> <a${preview ? '' : ' href="tel:+420737591849"'} style="color:inherit;white-space:nowrap;">+420&nbsp;737&nbsp;591&nbsp;849</a> · <a${preview ? '' : ' href="mailto:akros@akros.cz"'} style="color:inherit;">akros@akros.cz</a>`;

interface EmailLayout {
  readonly bodyHtml: string;
  readonly company?: string;
  readonly footerHtml?: string;
  readonly heading: string;
  readonly language?: OrderEmailLanguage;
  readonly preheader?: string;
  readonly preview?: boolean;
  readonly theme: Theme;
}

/** Only an explicitly selected storefront theme can add its logo and contacts, never a company display name. */
export const emailLayout = ({
  bodyHtml,
  company,
  footerHtml = '',
  heading,
  language = 'cs',
  preheader,
  preview = false,
  theme,
}: EmailLayout): string => {
  const header =
    theme === 'AKROS'
      ? `<img alt="AKROS" src="${logo}" width="224" style="display:block;width:224px;max-width:90%;height:auto;border:0;font:800 28px/36px Arial,sans-serif;color:#1d1d1b;">`
      : escapeHtml(company ?? theme);
  const footer = [theme === 'AKROS' ? contacts(language, preview) : '', footerHtml].filter(Boolean).join('<br>');
  return `<!doctype html>
<html lang="${language}"><head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="format-detection" content="telephone=no,date=no,address=no,email=no"><meta name="color-scheme" content="light">
  <title>${escapeHtml(heading)}</title>
  <style>@media only screen and (max-width:480px){.okraj{padding:12px 6px!important}.obsah{padding:24px 20px 22px!important}.nadpis{font-size:23px!important;line-height:29px!important}.zapati{padding:18px 20px!important}}</style>
</head><body style="margin:0;padding:0;background:#f2f3f4;">
  ${preheader === undefined ? '' : `<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(preheader)}</div>`}
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#f2f3f4"><tr><td class="okraj" align="center" style="padding:24px 12px;">
    <!--[if mso]><table role="presentation" width="600" align="center"><tr><td><![endif]-->
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#ffffff" style="max-width:600px;background:#fff;border-radius:12px;box-shadow:0 3px 14px #00000014;">
      <tr><td align="center" bgcolor="#ffffff" style="padding:22px;background:#fff;background-image:linear-gradient(#fff,#fff);border-radius:12px 12px 0 0;border-bottom:4px solid ${colors[theme]};font:700 21px/28px Arial,sans-serif;color:${colors[theme]};">${header}</td></tr>
      <tr><td class="obsah" style="padding:32px 7% 26px;color:#1d1d1b;font:16px/24px Inter,Arial,Helvetica,sans-serif;overflow-wrap:anywhere;">
        <h1 class="nadpis" style="margin:0 0 22px;color:#000;text-align:center;letter-spacing:-.7px;font:800 28px/34px Inter,Arial,Helvetica,sans-serif;">${escapeHtml(heading)}</h1>
        ${bodyHtml}
      </td></tr>
      ${footer === '' ? '' : `<tr><td class="zapati" align="center" style="padding:18px 7% 21px;border-top:1px solid #e1e2e3;font:14px/22px Inter,Arial,Helvetica,sans-serif;color:#464646;overflow-wrap:anywhere;">${footer}</td></tr>`}
    </table>
    <!--[if mso]></td></tr></table><![endif]-->
  </td></tr></table>
</body></html>`;
};
