import { DateTime, Duration, Option, Redacted, Schema } from 'effect';
import { escapeHtml } from './dispatcher/templates.ts';

export const AkrosStorefrontOriginSchema = Schema.String.check(
  Schema.isPattern(/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/u),
  Schema.makeFilter((value) => URL.canParse(value) && new URL(value).origin === value),
);
const subject = 'AKROS: Nastavte si heslo pro nový e-shop';
const lifetimeMs = Duration.toMillis(Duration.days(7));

const renderActivation = (origin: string, sentAt: number, link?: string) => {
  const expiresAt = sentAt + lifetimeMs;
  const until = DateTime.format(DateTime.makeUnsafe(expiresAt), {
    dateStyle: 'medium',
    locale: 'cs-CZ',
    timeStyle: 'short',
    timeZone: 'Europe/Prague',
  });
  const banner = escapeHtml(`${origin}/akros/aktivace-uctu.jpg`);
  const action = link === undefined ? '' : `href="${escapeHtml(link)}"`;
  const phone = link === undefined ? '' : 'href="tel:+420737591849"';
  const mail = link === undefined ? '' : 'href="mailto:akros@akros.cz"';
  const html = `<!doctype html>
<html lang="cs">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="format-detection" content="telephone=no,date=no,address=no,email=no">
  <meta name="color-scheme" content="light">
  <title>${subject}</title>
  <style>
    @media only screen and (max-width:480px) {
      .okraj { padding:12px 6px !important; }
      .obsah { padding:24px 20px 22px !important; }
      .nadpis { font-size:23px !important; line-height:29px !important; }
      .zapati { padding:18px 20px !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background:#f2f3f4;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">Přihlašovací e-mail zůstává stejný. Původní heslo nepotřebujete.</div>
  <table lang="cs" role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#f2f3f4" style="background:#f2f3f4;">
    <tr><td class="okraj" align="center" style="padding:24px 12px;">
      <!--[if mso]><table role="presentation" width="600" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#ffffff" style="max-width:600px;background:#ffffff;border-radius:12px;box-shadow:0 3px 14px rgba(0,0,0,.08);">
        <tr><td style="padding:0;border-bottom:1px solid #e1e2e3;">
          <img alt="AKROS – nerezový a spojovací materiál" src="${banner}" width="600" style="display:block;border:0;width:100%;max-width:600px;height:auto;border-radius:12px 12px 0 0;font:700 18px/36px Arial,sans-serif;color:#1d1d1b;">
        </td></tr>
        <tr><td class="obsah" align="left" style="padding:32px 7% 26px;color:#1d1d1b;font-family:Inter,Arial,Helvetica,sans-serif;font-size:16px;line-height:24px;">
          <h1 class="nadpis" style="margin:0 0 22px;color:#000;font-family:Inter,Arial,Helvetica,sans-serif;text-align:center;letter-spacing:-.7px;font-size:28px;line-height:34px;font-weight:800;">Nastavte si nové heslo</h1>
          <p style="margin:0 0 10px;">Dobrý den,</p>
          <p style="margin:0 0 12px;">spustili jsme nový e-shop AKROS. K&nbsp;přihlášení budete dál používat tuto e-mailovou adresu.</p>
          <p style="margin:0 0 22px;">Stačí si nastavit nové heslo. Původní heslo nepotřebujete a&nbsp;nemusíte se znovu registrovat.</p>
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td align="center" bgcolor="#fdc52f" style="background:#fdc52f;border-radius:10px;mso-padding-alt:15px 20px;">
            <a ${action} style="display:block;padding:15px 20px;font-family:Inter,Arial,Helvetica,sans-serif;font-size:18px;line-height:24px;font-weight:700;color:#000;text-decoration:none;border-radius:10px;">Nastavit nové heslo</a>
          </td></tr></table>
          <p style="margin:19px 0 0;font-size:14px;line-height:21px;color:#464646;">Odkaz platí 7 dní od odeslání e-mailu, tedy do <strong style="color:#1d1d1b;">${until}</strong>. Pokud už vypršel, stejným tlačítkem si můžete vyžádat nový.</p>
          <p style="margin:10px 0 0;font-size:14px;line-height:21px;color:#464646;">Odkaz je jednorázový. Nikomu ho nepřeposílejte.</p>
        </td></tr>
        <tr><td class="zapati" align="center" style="padding:18px 7% 21px;border-top:1px solid #e1e2e3;font-family:Inter,Arial,Helvetica,sans-serif;color:#1d1d1b;font-size:14px;line-height:22px;">
          <strong>Potřebujete poradit?</strong>&nbsp; <a ${phone} style="color:#1d1d1b;text-decoration:underline;white-space:nowrap;">737&nbsp;591&nbsp;849</a>&nbsp; · &nbsp;<a ${mail} style="color:#1d1d1b;text-decoration:underline;">akros@akros.cz</a>
        </td></tr>
      </table>
      <!--[if mso]></td></tr></table><![endif]-->
    </td></tr>
  </table>
</body>
</html>`;
  const text = `Dobrý den,

spustili jsme nový e-shop AKROS. K přihlášení budete dál používat tuto e-mailovou adresu.

Stačí si nastavit nové heslo. Původní heslo nepotřebujete a nemusíte se znovu registrovat.

Nastavit nové heslo:
${link ?? 'Pouze náhled – bez odkazu'}

Odkaz platí 7 dní od odeslání e-mailu, tedy do ${until}. Pokud už vypršel, na stejné stránce si můžete vyžádat nový.

Odkaz je jednorázový. Nikomu ho nepřeposílejte.

Potřebujete poradit?
737 591 849 · akros@akros.cz
`;
  return { expiresAt, html, text };
};

/** Náhled nikdy nepřijímá skutečný odkaz ani údaje o zákazníkovi. */
export const akrosActivationPreview = (origin: string, sentAt: number) => {
  const { html } = renderActivation(origin, sentAt);
  return { html, subject };
};

/** Odkaz vystavuje vlastník přihlášení. Do adresy obrázku ani předmětu se nikdy nepromítá. */
export const akrosActivationEmail = (
  origin: typeof AkrosStorefrontOriginSchema.Type,
  sentAt: number,
  activation: Redacted.Redacted,
) => {
  const link = Redacted.value(activation);
  if (
    !Schema.is(AkrosStorefrontOriginSchema)(origin) ||
    !URL.canParse(link) ||
    new URL(link).origin !== origin ||
    !link.startsWith(`${origin}/`)
  ) {
    return Option.none();
  }
  const { expiresAt, html, text } = renderActivation(origin, sentAt, link);
  return Option.some({ expiresAt, html: Redacted.make(html), subject, text: Redacted.make(text) });
};
