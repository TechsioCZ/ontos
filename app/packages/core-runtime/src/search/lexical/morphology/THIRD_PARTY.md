# Czech morphology lexicon: data provenance

## What is included

No third-party data is included.

`cs-data-v1.ts` is generated from the seed lexicon authored in this repository for TechsioCZ/ontos
#1599. The reviewed seed text is `CS_SEED_SOURCE` in `scripts/build-cs-morphology.mts`. It holds
nine lexemes with their full paradigms: `židle`, `stěna`, `stůl`, `polštář`, `držák`, `televizor`,
`dřevo` (nouns) and `dětský`, `dřevěný` (adjectives). The forms were written by hand from standard
Czech declension and were not copied from a dictionary, corpus, model or website.

The data reports coverage `seed`. It proves the mechanism and the mandatory fixtures of #1639 and
#1706. It is not Czech vocabulary coverage: any word outside these nine lexemes is an unknown form
and gets no morphology match. Acceptance rows that need vocabulary coverage are not PASS on this
data.

## What a lexeme is

One lemma, one part of speech, and the inflected forms listed for it. The lexicon contains no
suffix rules, no derivations (`dřevo` and `dřevěný` are separate lexemes) and no negated forms.

Negated forms never enter the lexicon. A source may list them in a separate fourth column; the
build checks them for conflicts and leaves them out. In the forms column, a lemma whose folded
spelling does not start with `ne` drops all folded forms that start with `ne` (for example `není`
under `být` or `nehnal` under `hnát`). For lemmas that start with `ne`, the build only drops a form
when removing `ne` gives another form listed in that row (`nenesl` next to `nesl` under `nést`).
The source conversion must put any remaining negated forms in the fourth column and the review
must confirm them.

The lemma is always a form of its lexeme, also when the forms column leaves the headword out.
Forms shorter than three code points are not stored; a lexeme left with no form is skipped.

Rows with the same lemma and part of speech within one source are homonyms and get their own
identity (`kolej:noun:1`, `kolej:noun:2`), also when their paradigms are identical.

## Adding a larger lexicon

A general lexicon needs a source and a licence decision by the product owner. Until then nothing
may be imported, downloaded or pasted from any external dictionary.

Sign-off needed before a source is used:

1. Product owner: names the source and its exact version or snapshot date, and accepts its licence
   for commercial use inside OntOS.
2. Legal: confirms the licence obligations for a derived data file shipped in this repository
   (attribution, share-alike, notice text).
3. The approving pull request records both decisions and adds to this file: source name, version,
   URL, licence, required attribution text, and how the source was converted to the input format,
   including how negated forms were told apart from positive forms.

Assessed in the engine design, not approved:

| Source                                       | Licence      | Position                                                               |
| -------------------------------------------- | ------------ | ---------------------------------------------------------------------- |
| Wiktionary inflection tables                 | CC BY-SA 4.0 | Candidate. Attribution and share-alike apply to the derived data file. |
| Hunspell `cs_CZ`                             | GPL-2.0      | Only after legal sign-off.                                             |
| MorfFlex CZ, MorphoDiTa, UDPipe Czech models | CC BY-NC-SA  | Rejected: non-commercial.                                              |

## How data is produced

`scripts/build-cs-morphology.mts` converts tab-separated text into a data module. It downloads
nothing. Input: one lexeme per line: lemma, part of speech (`adjective`, `noun`, `verb`), forms
separated by spaces or commas, and optionally a fourth column with the negated forms.

Regenerate the seed module:

```
node scripts/build-cs-morphology.mts --source-date 2026-12-04 --coverage seed \
  --out src/search/lexical/morphology/cs-data-v1.ts
```

Build a larger lexicon from a caller-supplied, signed-off source:

```
node scripts/build-cs-morphology.mts --source <lexicon.tsv> --source-date <YYYY-MM-DD> \
  --coverage full --out src/search/lexical/morphology/cs-data-v<slot>.ts --slot <slot> \
  [--supplement <supplement.tsv>] [--without-seed]
```

`--coverage full` is refused unless `--source` names a lexicon that contributes lexemes of its own:
the seed, alone or with a supplement, is always coverage `seed`. A defect in a row is reported with
its line and the source it belongs to (the built-in seed or the file path).

The seed rows are included by default. A lemma and part of speech pair repeated across the seed,
source, or supplement is rejected with the later row’s file and line. Remove the overlapping row
from the reviewed TSV, or merge the seed vocabulary into the reviewed source and use
`--without-seed`. The script
writes unformatted TypeScript; run the repository formatter on the output. A unit test checks that
`cs-data-v1.ts` is exactly what the script makes from the seed text.

The data module holds the lookup as it is served: the lexeme identities, the folded forms sorted
and front-coded, and the lexeme ids of each form. Nothing is folded, parsed or sorted at start.
The current version is read when the service starts; a superseded version is read only when a
profile with its identity is first resolved.

The conversion fails, and writes nothing, when the sources hold no lexeme, when more than 32
lexemes share one folded form, or when a lexeme identity is longer than 300 characters. The loader
applies the same checks, so data that the build accepts is data that loads.

## Size and memory limits

A data version must stay within `CS_LEXICON_LIMITS` in `cs-lexicon.ts`. The loader checks them
from the counts alone, before it hashes or decodes anything, and the build reads its result back
with the loader, so a source over a limit is refused with the limit it breaks and nothing is
written. A lexicon is never cut down to fit.

| Limit             | Value            | Refusal code       |
| ----------------- | ---------------- | ------------------ |
| Lexemes           | 1,000,000        | `lexeme-limit`     |
| Data module text  | 32 Mi code units | `data-size-limit`  |
| Folded forms      | 2,000,000        | `form-limit`       |
| Form-lexeme pairs | 4,000,000        | `lexeme-id-limit`  |
| Decoded lookup    | 64 MiB           | `index-size-limit` |
| Lexemes per form  | 32               | `homonym-limit`    |
| Lexeme identity   | 300 characters   | `lexeme-id`        |

Memory of one loaded data version is its module text plus the decoded lookup. The lookup is four
typed arrays and nothing per form: two bytes per code unit of the folded forms, eight bytes per
form and four bytes per form-lexeme pair. Its size is measured on those arrays and reported as
`coverage.indexBytes`; the seed takes 1,956 bytes. A process holds the current version and every
superseded version that an active generation still resolves. Data that breaks a limit loads as
unavailable with reason `cs-lexicon-<code>`, never as matching without morphology.

## Dropping in a licensed dictionary

Once the source is signed off (see above):

1. Convert the source to the input format, one lexeme per line, negated forms in the fourth column.
2. Build it into the next slot with `--coverage full`, normally with `--without-seed` after merging
   the seed rows into the reviewed source. Run the formatter on the output.
3. Import the new module in `live.ts` and append it to `CS_LEXICON_DATA_VERSIONS`.

The new data version changes the analyzer identity, so every Czech scope gets a new structured
profile fingerprint and its active generation is rebuilt, while the previous version keeps
serving the generation in service. Remove the previous module once no active generation uses it.
The unit tests run this path with a generated synthetic lexicon of more than 5,000 folded forms;
no real dictionary is shipped.

## Data version

The data version is `<source date>.<first 8 hex digits of the SHA-256 of the coverage, lexeme
identities, forms and postings>`. It is part of the analyzer identity and of the structured
profile fingerprint, so new data needs a new generation, and a module edited by hand (including
its coverage label) does not load. A new data version is added as a new module next to the
previous one and appended to `CS_LEXICON_DATA_VERSIONS` in `live.ts`; the previous version stays
loadable until no active generation uses it.
