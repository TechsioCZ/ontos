/** AKROS serves only the Czech market. Other storefronts keep their own file dialog text. */
export const akrosImport = {
  action: "Importovat soubor nebo vložit seznam",
  check: "Zkontrolovat seznam",
  confirm: (name: string) =>
    `Potvrzuji, že chci nahradit celý obsah košíku „${name}“ položkami z náhledu.`,
  hint: (rows: number) =>
    `Vyberte soubor CSV nebo XLSX se sloupci kód a počet, nebo vložte seznam. Nejvýše ${rows} řádků. Před importem zkontrolujte náhled.`,
  incomplete: "Košík lze nahradit jen úplným seznamem bez chybných nebo nedostupných položek.",
  merge: "Přidat k současným položkám",
  mode: (name: string) => `Import do košíku „${name}“`,
  paste: "Nebo vložte kód a počet na každý řádek, oddělené tabulátorem nebo středníkem.",
  replace: "Nahradit celý obsah košíku",
  replaced: (name: string) => `Obsah košíku „${name}“ byl nahrazen.`,
  tooLong: (rows: number) => `Seznam má více než ${rows} řádků. Rozdělte ho a zkuste to znovu.`,
  verifyFailed:
    "Seznam nelze v plném rozsahu přidat. Zkontrolujte položky a množství. Košík se nezměnil.",
};
