import { DateTime, Duration, Option, Redacted, Schema } from 'effect';
import { emailButton, emailLayout } from './email-layout.ts';

export const AkrosStorefrontOriginSchema = Schema.String.check(
  Schema.isPattern(/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/u),
  Schema.makeFilter((value) => URL.canParse(value) && new URL(value).origin === value),
);
const subject = 'AKROS: Nastavte si heslo pro nový e-shop';
const lifetimeMs = Duration.toMillis(Duration.days(7));

const renderActivation = (sentAt: number, link?: string) => {
  const expiresAt = sentAt + lifetimeMs;
  const until = DateTime.format(DateTime.makeUnsafe(expiresAt), {
    dateStyle: 'medium',
    locale: 'cs-CZ',
    timeStyle: 'short',
    timeZone: 'Europe/Prague',
  });
  const html = emailLayout({
    bodyHtml: `<p style="margin:0 0 10px;">Dobrý den,</p>
          <p style="margin:0 0 12px;">spustili jsme nový e-shop AKROS. K&nbsp;přihlášení budete dál používat tuto e-mailovou adresu.</p>
          <p style="margin:0 0 22px;">Stačí si nastavit nové heslo. Původní heslo nepotřebujete a&nbsp;nemusíte se znovu registrovat.</p>
          ${emailButton('AKROS', 'Nastavit nové heslo', link)}
          <p style="margin:19px 0 0;font-size:14px;line-height:21px;color:#464646;">Odkaz platí 7 dní od odeslání e-mailu, tedy do <strong style="color:#1d1d1b;">${until}</strong>. Pokud už vypršel, stejným tlačítkem si můžete vyžádat nový.</p>
          <p style="margin:10px 0 0;font-size:14px;line-height:21px;color:#464646;">Odkaz je jednorázový. Nikomu ho nepřeposílejte.</p>`,
    heading: 'Nastavte si nové heslo',
    preheader: 'Přihlašovací e-mail zůstává stejný. Původní heslo nepotřebujete.',
    preview: link === undefined,
    theme: 'AKROS',
  });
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
export const akrosActivationPreview = (sentAt: number) => {
  const { html, text } = renderActivation(sentAt);
  return { html, subject, text };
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
  const { expiresAt, html, text } = renderActivation(sentAt, link);
  return Option.some({ expiresAt, html: Redacted.make(html), subject, text: Redacted.make(text) });
};
