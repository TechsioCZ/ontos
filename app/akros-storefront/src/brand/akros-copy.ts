// AKROS chrome copy (moved verbatim from src/i18n/cs.ts).
import "server-only";
import type { BrandCopy } from "./types";

export const akrosRegistrationIntro =
  "K registraci potřebujete telefonní číslo. Pokud nakupujete na firmu, zaškrtněte B2B registraci a doplňte název firmy a IČO.";

export const akrosCopy: BrandCopy = {
  companyIntro: {
    label: "O společnosti AKROS",
    paragraphs: [
      {
        content: [
          "Vítejte v internetovém obchodě společnosti AKROS - specialistů v oblasti nerezového materiálu. Nabízíme nejširší sortiment kvalitních nerezových spojovacích a hutních materiálů, jaký můžete na našem trhu nalézt. V kategorii ",
          { strong: "nerezových spojovacích materiálů" },
          " najdete např. šrouby, matice, vruty, kolíky, nýty, řetězy, nářadí, maziva nebo příslušenství a doplňky pro jachty. V kategorii ",
          { strong: "nerezový hutní materiál" },
          " můžete nakoupit plechy, trubky, tyče, kolena, příruby, armatury a další příslušenství.",
        ],
        id: "welcome",
      },
      {
        content: [
          "Pravidelně pro Vás budeme ",
          { strong: "rozšiřovat sortiment o nové produkty" },
          ", které naleznete v sekci Nově nabízené zboží. Doporučujeme také sledovat Výprodej a Zboží v akci.",
        ],
        id: "assortment",
      },
      {
        content: [
          "Zabýváme se rovněž ",
          { strong: "seriovou zámečnickou výrobou i výrobou na zakázku" },
          ". Výroba na zakázku se specializuje také na ",
          { strong: "výrobky z nerezové oceli" },
          ", jako jsou zábradlí nebo ",
          { strong: "schodiště" },
          ".",
        ],
        id: "production",
      },
      {
        content: [
          "V případě dotazů nebo připomínek nás neváhejte kontaktovat. Věříme, že neustálé vylepšování poskytovaných služeb a rozšiřování sortimentu poskytne našim zákazníkům prostor k pohodlným nákupům.",
        ],
        id: "contact",
      },
    ],
  },
  companyTitle: "AKROS – partner pro hutní a spojovací materiál",
  copyright: "Copyright (c) 2014–2026 AKROS b2c",
  production: { headerLabel: "AKROS CZ výroba", sidebarLabel: "AKROSCZ Výroba" },
};
