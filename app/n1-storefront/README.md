# N1 storefront

> Rozpracovaný integrační stav. Katalog, varianty, návrh košíku a backendové
> ověření cen byly ověřené se skutečným lokálním N1 kontextem. Nejde o hotový
> převod všech obrazovek Figmy. Detail nyní rozlišuje desktopový NumericInput
> a mobilní QuantityField; karty používají contain a vypnutý stín přes knihovní API.
> Guest i přihlášený checkout, profil, vlastní objednávky a čtení uložených adres
> mají nativní integraci. Výslovné použití uložené poštovní adresy je implementované;
> šířka jejího rozbalovacího seznamu čeká na opravu UI kitu. Úpravy adres zatím chybí.
> Portal registrace/přihlášení mají implementaci a testy; celý pozitivní živý
> průchod ještě není doložený. Lokální data ani přístupové údaje nejsou součástí aplikace.

Obnova hesla používá veřejné Portal Recovery API. Přihlašovací odkaz vede na
`/{locale}/zapomenute-heslo`; formulář nového hesla je na `/{locale}/obnova-hesla`.
Token zůstává pouze v krátké HttpOnly cookie a při nejasném výsledku se zápis
automaticky neopakuje. Skutečné mail→N1 směrování ještě vyžaduje deployment ověření;
samotná existence formulářů není důkaz doručeného e-mailu nebo změněného hesla.

Samostatná Next.js aplikace v demo workspace. Vychází z Figma souboru
[N1 Storefront](https://www.figma.com/design/gIHtMwCCl2OXhMAW9s9LIn/N1-Storefront)
a z [AKROS handoffu](../akros-storefront/FOR-KAI-UWE.md).

## Aktuální rozsah

Aktuální přírůstek obsahuje vlastní workspace, responzivní hlavičku a patičku, originální
N1 logo, knihovní Carousel s jediným doloženým bannerem, statické promo dlaždice,
češtinu a angličtinu, domovskou stránku a čtení katalogu, kategorií,
vyhledávání a plných detailových dat přes veřejnou OntOS Shell gateway. Používá publikovaný
`@techsio/ui-kit` z workspace katalogu se sdíleným pnpm patchem popsaným níže.
Neimportuje privátní zdroje jiné aplikace.

Je to rozpracovaný storefront, nikoliv hotový převod všech obrazovek Figmy. Login,
registrace a ověření e-mailu mají existující Portal integraci; košík a owner dry-run
ověření jsou popsané níže. Guest checkout čte skutečné dopravy, ověřuje celkovou
cenu a vytváří objednávku s dohledáním výsledku podle stabilního požadavku.
Profil, seznam/detail vlastních objednávek a čtení uložených adres mají implementaci
a testy; pozitivní živý Portal průchod ještě není doložený. Přihlášený checkout
určuje zákazníka z čerstvé serverové Portal admission; nepoužitelnou přítomnou
session nezmění na guest nákup. Doprava a platby čtou skutečné market checkout možnosti.
Právní stránky zobrazují dodanou českou statickou kopii z Figmy a historického N1;
nejde o CMS odpověď ani nativní verzovaný policy záznam. Novinky a CMS šablony
čekají na skutečný redakční zdroj.

Úplný seznam všech aktuálních rámců a stavů je v `FIGMA-INVENTORY.md`. Kategorie nyní
obsahuje skutečný strom, breadcrumb, podkategorie, počet a serverové stránkování;
mobilní karty mají vlastní návrhovou skladbu místo přestylování homepage karet.
Detail zachovává galerie, parametry a aktivní varianty ownera. Výběr varianty v URL
mění skutečnou cenu, dostupnost, jednotku a minimum; resetuje galerii. Ovládání množství
a přidání do košíku vyžadují skutečný N1 kontext, konkrétní naceněnou dostupnou
položku a platné množství. Galerie a tabulky velikostí nemají náhradní data.
Naplněné stavy byly prohlédnuté se skutečným lokálním N1 kontextem;
kvůli zaznamenaným rozdílům stále nemají úplný vizuální PASS.

Bez nakonfigurované N1 identity se ukáže nedostupný katalog. Neexistuje přepnutí na
AKROS, statický produktový feed ani mock backend. Testovací data jsou jen v testech.

## Košík a ověření zboží

`/{locale}/kosik` ukládá pouze zákazníkův návrh výběru, odděleně pro tenant,
prodávající Legal Entity, market a měnu. Návrh není rezervace ani objednávka.
Poškozená nebo cizí uložená data se netváří jako prázdný košík. Chyba zápisu
do browser storage nepotvrdí přidání; vymazání se týká pouze aktuálního trhu.

`POST /api/cart-quote` znovu ověří vlastní N1 konfiguraci, aktivní asociaci trhu,
skutečnou měnu/nabídku a revision ownera. Existující generovaný merchandise klient
volá `PlaceStorefrontOrder` s `dryRun:true`, čerstvým assertion a idempotency key.
Není to nový backendový Action ani raw owner POST. Browser neposílá autoritativní
scope a server nikdy nepoužije Akros identitu nebo market fallback.

Souhrn zobrazuje jen skutečné owner částky za zboží; doprava/platba nejsou vybrané
ani doplněné nulou. Změna položek nebo neplatný quantity draft zneplatní quote.
Vrácení se ke stejnému návrhu neobnoví staré ověření. Změněná cena vyžaduje
výslovné přijetí a nové ověření. Ovládání checkoutu je dostupné až po platném ověření zboží. Samotný cart-quote
endpoint žádnou objednávku nevytváří; navazující guest checkout používá vlastní nativní tok.

Čerstvé Figma podklady: empty desktop `56:636`, mobile `56:800` a guest summary
`319:1778`. Fixture produktu/cen z Figmy ani veřejného referenčního N1 webu se do
runtime nepřebírá. Lokální přidání varianty a VALID owner quote byly ověřené;
vytvoření i obnova guest objednávky byly ověřené na skutečném izolovaném lokálním BE.
Hlavička nyní otevírá mini košík podle rámců `59:1042`/`59:1074` a mini login
podle `59:1709`. Otevřený zůstává jen jeden header panel. Mini košík sdílí
skutečný návrh/quote se stránkou košíku; chybějící scope neprezentuje jako empty.
Stránka a hlavička sdílejí jednu paměťovou Portal session v aktuálním scoped
storefrontu, obnovovanou owner GET při mountu. Credentials se nepersistují.
Mobilní menu skládá Dialog a návrhové kořenové Accordiony (`59:1595`); hlubší
owner větve používají VerticalNavigation. Názvy ani cíle se nekopírují z fixture.
Guest nákup má skutečné lokální ověření. Přihlášený zákaznický checkout zatím není implementovaný.

## Figma → code

Před převodem každé části znovu načíst její aktuální Figma frame a varianty instancí;
návrh se průběžně mění. Screenshot samotný neurčuje API komponenty. Použít Code Connect
a porovnat `variant`, `theme`, `size`, stav a compound anatomy s instalovaným UI kitem.
Při ověření znovu načíst referenční frame, neporovnávat jen s historickým screenshotem.

`src/tokens/figma/n1.json` je úplný čtený export knihovního
[New Design System / Theme / N1](https://www.figma.com/design/gi5GUSWwAeXknaKEeLqK5w/New-Design-System?node-id=2667-2)
(`4082:0`), aktuálně 447 proměnných. Nemíchá komponentové snapshoty ani lokální
App overrides ze storefrontové Figmy. `src/tokens/figma/n1.css` generuje `pnpm theme:generate`;
`pnpm theme:check` kontroluje shodu se snapshotem. Nová data se musí nejdřív znovu načíst
z Figmy — samotné spuštění rendereru Figma soubor nekontaktuje. CSS nepatří ručně měnit.

Theme je aktivní na `html[data-theme="n1"]`. Kit již registruje všech 447 názvů;
generovaný unlayered brand selector pouze aktivuje kanonické hodnoty a aliasy po kitu.
`globals.css` obsahuje importy a app layout/typography metadata. `tokens/storefront.css`
obsahuje společnou mapu Header/Footer slotů na kanonické tmavé role a doložené
komponentové role ProductCard a header popupů. Tyto organismy nemají tone prop.
Žádné kontextové `n1-*-tokens` třídy nezůstávají.
App CSS neobsahuje
vlastní masky ikon, body font override ani vzhledové CSS komponent. Zdrojové props
a rozměry jsou zachycené v `src/tokens/figma/components.json` jako historický snapshot;
aktuální rozhodnutí a mezery popisuje `COMPONENT-MAPPING.md`.

| Figma instance                     | Ověřený kit kontrakt                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `440:1961`, `440:2153`             | `SearchSuggestions size="sm"`, vlastní knihovní input/trigger, reálné groups/resultSlot a allResultsLink     |
| `170:2045`, `170:2057`, `170:2067` | Runtime Button tertiary/unstyled/current s originálním assetem přes children; geometrie bez CSS přestylování |
| `39:2500`, `39:2527`               | Mobil: QuantityField md a plný primary/solid/md Button (44 px), owner minimum/unit                           |
| `219:2820`, `39:2074`              | Desktop: NumericInput compact 104 × 36 px a secondary/solid/md Button s density compact (36 px)              |

Tabulka je záznam načtené verze, ne náhrada dalšího čtení Figmy. Footer, katalog,
produkt a zbývající obrazovky potřebují další kontrolu; zapojení theme samo o sobě
nedokazuje shodu celého storefrontu. Runtime zachovává knihovní `system-ui`; samotné
Inter ve Figmě podle handoffu neopravňuje přepis tohoto kontraktu.

Vizuální API rozšiřuje existující `app/patches/@techsio__ui-kit@0.57.0.patch`:
Button/LinkButton a NumericInput mají opt-in `density="compact"`, ProductCard
`shadow={false}`, `presentation="featured"` a ProductCard.Image `objectFit="contain"`. Výchozí varianty
zachovávají původní výšku, padding, stín a ořez. Rozměry compact jsou tokeny kitu;
app nepřepisuje appearance třídami na knihovních komponentách. Instalace vyžaduje
odpovídající workspace lockfile. Patch není publikovaná nová verze knihovny.

Homepage a desktopový výpis používají featured tokenové role. Mobilní výpis
zachovává původní ProductCard role (padding10, medium16 název, border1); nesdílí
homepage appearance. Obrázek skládá podporovaný NextImage fill v layoutu4:3,
takže na šířce390 má336×252. Radius a barvy přebírá z kanonického N1 theme.
Strom kategorie ukazuje skutečnou aktuální kořenovou větev. Desktop má accent
nadpisu a warning panel počtu; mobil má samostatné rozložení podkategorií.

Desktopové hledání má responzivní kontejner 40vw (576/768 px při 1440/1920).
Na mobilu je podle návrhu skryté; utility bar a ovladatelné menu jsou součástí shellu.
Našeptávání používá existující `SearchSuggestions` s jediným inputem, externím
přístupným Label, groups/resultSlot a allResultsLink. Přebírá běžnou interakci kitu:
první Enter bez zvýrazněné položky zavře popup, další Enter odešle form; výběr výsledku
naviguje přes `navigate`, footer odkazuje na celý dotaz. Neobsahuje wrapper key handlery.

Skutečná data čte přes lokální readonly `GET /api/search-suggestions?locale=cs&q=…`
se `Cache-Control: no-store`, nad stejnou validovanou veřejnou OntOS gateway jako
výsledková stránka. Browser používá Effect HTTP klienta, runtime dekódování DTO,
debounce250ms a přerušení nepotřebného fetch. Next Server Actions se pro typeahead
nepoužívají, aby nové čtení nečekalo v jejich klientské frontě. Serverový owner read
zůstává omezený vlastními timeouty; samotný browser abort nedokládá jeho přerušení.

Nejvýše osm produktových návrhů pochází ze skutečného owner výsledku. Značky nebo
historické Fox produkty se nevymýšlejí. Loading, skutečně prázdný výsledek a nedostupnost
jsou odlišné stavy; nedostupnost používá návrhovou kompozici empty s pravdivým textem.
Naplněné našeptávání bylo ověřené také proti sdílenému Stage katalogu.

Statické promo obrázky a popisky odpovídají návrhu včetně mobilní skladby 3+1.
Jejich odkazy nemají v předaných podkladech potvrzený cílový owner záznam; proto jsou
neaktivní, bez vymyšleného href. Carousel má jeden skutečný indikátor a obě šipky
disabled, dokud nejsou dostupné další kampaně. Banner se neduplikuje do falešných slidů.

Šířka desktopového návrhového frame 1440 px není maximální šířka aplikace.
Hlavička, banner a patička mají ve Figmě `FILL`; jejich vnější obal vyplňuje viewport.
Limit 1200 px se týká vnitřních obsahových sekcí domovské stránky.

## Serverová konfigurace

Nastavit prostřednictvím prostředí procesu nebo deploymentu; žádnou hodnotu nevkládat
do `NEXT_PUBLIC_*`, zdrojového kódu ani prohlížeče:

| Proměnná                           | Účel                                                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `ONTOS_STOREFRONT_CLIENT_ID`       | Client ID registrovaného N1 Storefront Clientu (client_credentials u Shellu)                            |
| `ONTOS_STOREFRONT_CLIENT_SECRET`   | Jeho secret; přístupový token zůstává na serveru a s ním jdou požadavky přes Storefront API edge        |
| `ONTOS_STOREFRONT_TENANT_ID`       | Tenant přiřazeného N1 storefrontu                                                                       |
| `ONTOS_STOREFRONT_LEGAL_ENTITY_ID` | Prodávající N1 Legal Entity                                                                             |
| `ONTOS_SHELL_URL`                  | Shell origin; lokálně výchozí `http://localhost:3020`, na Zerops interní `http://app:3000`, jinak HTTPS |
| `STOREFRONT_IMAGE_HOSTS`           | Povolené veřejné HTTPS hosty produktových obrázků, oddělené čárkou                                      |

Storefront Application ID je `n1-storefront`. Vlastník `commerce.market-catalog` musí
vrátit právě jeden účinný ACTIVE B2C trh pro danou identitu a locale (`cs` / `en`).
Merchandise odpověď musí potvrdit stejné `marketId`. Chybějící, zakázaný, neaktivní či
nejednoznačný kontext zablokuje čtení; aplikace nikdy neotevře nefiltrovaný katalog.

Pořadí provisioningu, samostatné Action oprávnění, ověření asociací a bezpečný
import historického skladu popisuje [Napojení N1 storefrontu](INTEGRATION.md).

Použitý veřejný kontrakt: serverové `POST /shell-super-app-api/auth/api-key/gateway-read`
s `audience`, `legalEntityId`, `readName` a `query`. Trhy používají
`commerce-market-catalog/current-market-catalog`; produkty `merchandise/records`
s `view.storefront: true` a `view.storefrontCatalog.marketId`.

Server drží jeden Effect ManagedRuntime. Odpovědi dekóduje Effect Schema a očekávané
chyby mapuje na nedostupný stav. Karty a detail neukazují neplatnou nebo cizoměnovou
cenu jako platnou. Samotný počet na skladě neurčuje dostupnost.

Produktová média podporují povolené veřejné HTTPS URL i nativní media reference
obsluhované vlastní routou `/obrazky/[product]/[asset]`. Nedostupná média
se nenahrazují cizími obrázky. Aplikace nepřebírá AKROS váhový index, Smart Address
ani lokální oblíbené. Benefit pás přebírá statický marketingový obsah návrhu;
nedokládá skutečnou dostupnost online platby ani výpočet dopravy v checkoutu.
Cookie settings zůstávají neaktivní do zapojení skutečné správy souhlasu.

## Portal účet

`/{locale}/prihlaseni` a `/{locale}/registrace` používají veřejné session,
enrollment a recovery skupiny vlastníka commerce-customer-context přes čerstvý
gateway assertion. N1 nemá vlastní auth databázi ani fallback na AKROS identitu.
Provider session a dokončený enrollment nejsou samy o sobě customer admission.
Cookies jsou omezené na commerce realm a zůstávají host-only. Nejasný výsledek
zápisu se neopakuje automaticky; UI nabídne bezpečné čtení stavu.

Mailový callback je přesně
`/commerce-customer-context-api/api/portal-auth/verify-email`. Přijímá jediný token
a nejvýše jeden provider callbackURL, který vždy zahodí. Token ověří jednou přes
veřejný owner klient bez browser cookies/Origin a přesměruje na pevnou CS login
stránku s notice, bez tokenu. Notice nepřiznává session. Cílový origin mailu určuje
BE konfigurace `COMMERCE_PORTAL_AUTH_URL`; FE ji nemění ani nenahrazuje.
Úspěšné ověření e-mailu nezaručuje dokončený enrollment: čekající stav má explicitní
pokračování, po dokončení se znovu ověřuje customer admission.

Obnova hesla, profil a seznam/detail vlastních objednávek jsou implementované.
Probíhající MFA přihlášení lze dokončit nabízenou metodou TOTP nebo OTP;
odeslání OTP vyžaduje výslovnou akci. Kód zůstává jen v dočasném vstupu.
Úspěšné ověření pokračuje čerstvou zákaznickou admission; samotné potvrzení
kódu přihlášení nepředstírá. Po nejasném výsledku je dostupné bezpečné
ověření session, zápis se automaticky neopakuje. Vypršelá challenge vrátí
prázdné přihlášení. Nastavení/vypnutí MFA, záložní kódy, zapamatování zařízení
a obnovení rozpracované challenge po reloadu nejsou tímto celkem implementované.
Pozitivní živé ověření registrace, doručení e-mailu, přihlášení, MFA a účtu
zůstává otevřené.
Vývojový frontend může používat sdílený Stage backend; při tomto zapojení
lokální Shell ani owners nejsou nutní. N1 má vlastní tenant/seller a katalog;
serverová konfigurace a přístupové údaje zůstávají mimo Git.

## Lokální spuštění a kontroly

Z `app/`:

```sh
mise run deps
mise exec -- pnpm --filter n1-storefront dev
mise exec -- pnpm --filter n1-storefront test
mise exec -- pnpm --filter n1-storefront typecheck
mise exec -- pnpm --filter n1-storefront lint
mise exec -- pnpm --filter n1-storefront build
```

Vývojový server běží na `http://127.0.0.1:3071/cs`. Prohlížení vyžaduje skutečnou N1
konfiguraci pouze pro datové části. Bez ní lze ověřit rozložení a nedostupné stavy.
Produkční build je standalone. Nasazený frontend je na
`https://ontos-stage-n1.web-revolution.cz/cs`. Automatické Stage nasazení je zapojené;
push není důkaz úspěšného deploye. Konkrétní release a živé kontrakty je nutné
ověřit ve workflow a release receipt odděleně od lokální aplikace.

## Pokračování

1. Ověřit aktuální úspěšné Stage nasazení a nové živé cart quote/checkout kontrakty.
   Selhání sdíleného buildu ani owner operace se neobchází ve storefrontu.
2. Dokončit kategoriální přiřazení importovaných produktů a skutečnou kuraci.
   Filtry používat podle návrhu a podporovaného owner kontraktu; nefiltrovat
   náhradně jednu stránku ve FE ani nevymýšlet produktové vztahy.
3. Doložit pozitivní Portal průchod od registrace přes e-mail po vlastní objednávky;
   živě ověřit dokončení MFA a doplnit úpravy adres. U výběru uložené adresy dořešit knihovní
   šířku seznamu a doložit použití se skutečnou Portal session.
4. Doplnit skutečné novinky/CMS a chybějící owner schopnosti pro produktové
   ETA, tabulky velikostí, související zboží, oblíbené, hlídání a online platby.
5. Pokračovat v porovnávání všech obrazovek a stavů Figmy na desktopu i mobilu.
   Průchod jednoho bloku ani automatické testy nejsou vizuální schválení celého webu.

## Zákaznický účet — C8

`/{locale}/ucet` používá vlastní profil přes veřejné native own-profile GET/POST,
CAS verzi a čerstvou Portal admission. Kontaktní email není login identita.
Profil zachovává celé `displayName`; neodhaduje rozdělení na jméno/příjmení.
`/{locale}/ucet?tab=orders` čte stránkovanou historii přihlášeného zákazníka;
`/{locale}/ucet/objednavky/{id}` pouze jeho konkrétní detail. Cizí identity
z browseru se nepřijímají, ceny používají uloženou měnu objednávky. Guest
objednávky se automaticky nepřiřazují podle emailu.

Záložka účtu čte skutečné uložené adresy přes `/api/customer-addresses`.
Checkout dovoluje výslovně zkopírovat reprezentovatelnou uloženou poštovní adresu
do společných fakturačních a doručovacích polí. Jméno, telefon a e-mail zachová;
příchod dat nic automaticky nevybere. Adresy s dalším neprázdným řádkem, krajem,
nepodporovanou zemí, neplatnými hodnotami nebo nerozřešenou Party lokací nelze
vybrat, protože současná objednávka jejich údaje neumí beze ztráty přijmout.
Změna přihlášení zneplatní zkopírované údaje i původní přepočet; výběr neposílá
do backendu zákaznické ID ani neukládá osobní údaje do browserového úložiště.
Rozbalený seznam dlouhých adres má známý problém šířky instalovaného Selectu;
potřebné předání jeho veřejného `positioning` API zatím není součástí knihovny.
Tento stav není vizuálním ani živým E2E schválením přihlášeného checkoutu.
Úpravy adres nejsou implementované. Agregovaná útrata/statistiky nejsou
doplněné odvozenými součty jedné stránky historie.

Výsledky kontrol a jejich konkrétní datum/rozsah zaznamenává `VALIDATION.md`;
starší záznamy nejsou aktuálním inventářem schopností. Testy a lokální kontrola
vybraných obrazovek nedokládají pozitivní živý Portal průchod ani vizuální shodu
celého storefrontu.
