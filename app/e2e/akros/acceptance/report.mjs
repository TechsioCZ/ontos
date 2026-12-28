import { signoff } from './ledger.mjs';

const esc = (value) =>
  String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const names = {
  required: 'Nutné',
  later: 'Počká',
  proposal: 'Návrh',
  postponed: 'Odloženo',
  reference: 'Srovnání',
  pass: 'Splněno',
  fail: 'Nesplněno',
  blocked: 'Blokováno',
  unrun: 'Neprovedeno',
  partial: 'Dílčí opora',
  mismatch: 'Rozpor',
  decision: 'Rozhodnutí',
  unknown: 'Nedoloženo',
  both: 'Obě implementace',
  'current-only': 'Jen současná',
  'blood-only': 'Jen Blood',
  neither: 'Bez odkazu',
};
const label = (key) => names[key] ?? key;
const count = (rows, key, value) => rows.filter((r) => r[key] === value).length;
const pill = (key) => `<span class="tag ${esc(key)}">${esc(label(key))}</span>`;
const link = (id) => `<a href="#${esc(id)}">${esc(id)}</a>`;
const detail = (title, text) => (text ? `<p><b>${esc(title)}</b> ${esc(text)}</p>` : '');
const action = (row) => row.action ?? row.text;
const evidenceGroups = ['both', 'current-only', 'blood-only', 'neither'];
function evidenceGroup(row, blood) {
  if (!row.mode || !blood) return '';
  const other = blood.items[row.id].tests.length;
  return row.tests.length ? (other ? 'both' : 'current-only') : other ? 'blood-only' : 'neither';
}

function referencePanel(cases, blood) {
  const values = cases.map((row) => evidenceGroup(row, blood));
  return `<section class="panel"><h2>Odkud lze převzít kontrolu</h2>
    <p>Odkazy na aserce u ${cases.length} scénářů. Podklady z Blood <code>${blood.sha}</code> zahrnují i serverové testy s modelovými daty. Nejsou výsledkem běhu ani změnou zadání.</p>
    <div class="stats">${evidenceGroups.map((group) => `<button data-evidence="${group}">${label(group)}<strong>${values.filter((value) => value === group).length}</strong></button>`).join('')}</div>
    <p class="muted">Vyberte skupinu. Karta uvádí přenositelné očekávání i omezení. Bez odkazu = v kontrolovaných revizích nebyla přiřazena konkrétní aserce.</p></section>`;
}
export function priority(row) {
  if (!row.required) return 7;
  if (row.id === 'UAT-05' && row.status !== 'pass') return 0;
  if (row.status === 'fail') return 1;
  if (row.status === 'blocked') return 2;
  if (row.status === 'pass') return 6;
  if (row.state === 'mismatch') return 3;
  return row.id.startsWith('AC-26-') ? 4 : 5;
}
export function summary(ctx, { rows, go }) {
  const checks = rows.filter((r) => !r.mode && r.required);
  const cases = rows.filter((r) => r.mode && r.required);
  const all = rows.filter((r) => r.mode);
  const progress = (group) => {
    const statuses = group.flatMap((r) => r.statuses);
    return `${count(group, 'status', 'pass')}/${group.length} · ${statuses.filter((s) => s === 'pass').length}/${statuses.length} kombinací`;
  };
  return [
    `AKROS ${ctx.catalog.revision} · ${go ? 'GO' : 'NO-GO'} · ${ctx.catalog.branch} · ${ctx.catalog.sha.slice(0, 12)} (revize kódu, ne nasazení)`,
    `Závazná kritéria: ${progress(checks)}. Samostatné scénáře: ${progress(cases)}.`,
    `Zdrojová kontrola ${all.length} scénářů: ${count(all, 'state', 'mismatch')} rozporů, ${count(all, 'state', 'partial')} dílčích, ${count(all, 'state', 'decision')} k rozhodnutí, ${count(all, 'state', 'unknown')} nedoloženo.`,
    `Chybějící údaje prostředí/rozsahu: ${ctx.missing.length}. Neuzavřené položky rozsahu: ${ctx.unresolved.length}.`,
  ].join('\n');
}

// Never combine different runs or count an absent target as a success.
function comparison(results) {
  const targets = ['current-desktop', 'current-mobile', 'blood-desktop', 'blood-mobile'];
  const tests = new Map();
  for (const test of results) {
    if (!targets.includes(test.target)) return '';
    const key = JSON.stringify([test.file, test.title]);
    if (!tests.has(key)) tests.set(key, { title: test.title, byTarget: new Map() });
    const { byTarget } = tests.get(key);
    if (byTarget.has(test.target)) return '';
    byTarget.set(test.target, test.status);
  }
  const cell = (status) =>
    status === 'passed' ? pill('pass') : status === 'failed' ? pill('fail') : esc(status ?? '—');
  return `<div style="overflow-x:auto"><table class="comparison"><thead><tr><th>Kontrola</th>${targets.map((target) => `<th>${target}</th>`).join('')}</tr></thead>
    <tbody>${[...tests.values()].map(({ title, byTarget }) => `<tr><td>${esc(title)}</td>${targets.map((target) => `<td>${cell(byTarget.get(target))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

function signalBlock(signal, latest) {
  const pass = count(signal.results, 'status', 'passed');
  const matrix = comparison(signal.results);
  return `<details class="signal"${latest && matrix ? ' open' : ''}><summary><strong>${esc(signal.label)}</strong> · ${pass}/${signal.results.length} prošlo · ${esc(signal.started.slice(0, 16))} UTC</summary>
    <p>${esc(signal.note)}</p><p class="muted">e2e ${esc(signal.runner)} · ${esc(signal.id)} · zdroj testů: ${esc(signal.source ?? '—')}${signal.dirty ? ' + pracovní změny' : ''}. Nasazená verze se z tohoto údaje neurčuje.</p>
    ${matrix}<details><summary>Jednotlivé kontroly a místa v testech</summary>${signal.results.map((t) => `<div class="result"><code>${esc(t.target)}</code> <strong>${esc(t.status)}</strong> ${esc(t.title)} <small>${esc(t.file)}:${esc(t.line)} ${esc(t.error)}</small></div>`).join('')}</details></details>`;
}

function observation(note) {
  const proof = note.proof ? ` · <a href="${esc(note.proof)}">Doklad</a>` : '';
  return `<b>${esc(note.title)}</b> ${esc(note.text)} ${note.ids.map(link).join(' · ')}${proof}`;
}

function card(ctx, row, related, history, notes) {
  const refs = (strings) =>
    strings
      .map((ref) => {
        const [file, line] = ref.split(':');
        return `<a href="https://github.com/TechsioCZ/ontos/blob/${ctx.catalog.sha}/${encodeURI(file)}#L${line}" rel="noreferrer" target="_blank">${esc(ref)}</a>`;
      })
      .join(' · ');
  const title = action(row);
  const list = row.cases ?? related;
  const tags = `${pill(row.required ? 'required' : row.scope)} <span class="uat">${pill(row.status)}</span> ${row.state ? pill(row.state) : ''}`;
  const kind = row.mode ? 'case' : 'check';
  const decision = ctx.unresolved.includes(row.id);
  const proof =
    row.proof ?? 'Záznam kroků, vstupů a všech částí kritéria pro tuto doménu. Odkaz na důkaz, nikoli jen ID scénáře.';
  const tests = new Set(
    notes.flatMap((n) => [
      ...(n.probe ? [`npm run run:acceptance -- scenarios/${n.probe}.e2e.ts --target desktop,mobile`] : []),
      ...(n.journey ? [`npm run run:parity -- parity/${n.journey}.e2e.ts`] : []),
    ]),
  );
  const reference = ctx.blood?.items[row.id];
  return `<details id="${row.id}" class="card" data-kind="${kind}" data-evidence="${evidenceGroup(row, ctx.blood)}" data-scope="${row.required ? 'required' : 'other'}" data-status="${row.status}" data-b2c="${row.byDomain.B2C ?? ''}" data-b2b="${row.byDomain.B2B ?? ''}" data-state="${row.state ?? ''}" data-decision="${decision}">
  <summary><span class="identity"><b>${row.id}</b><small>${row.domains.join(' / ')}</small></span><span class="title">${esc(title)}</span><span>${tags}</span></summary>
  <div class="body"><p class="muted">Řádek ${row.line} · ${esc(row.section ?? row.method)} ${row.mode ? `· režim ${esc(row.mode)}` : ''} · <a href="#${row.id}">odkaz</a></p>
  ${decision ? '<p class="notice">Rozsah či očekávání nejsou uzavřené. Zapište rozhodnutí a důkaz do release.json.</p>' : ''}
  ${detail('Rozhodnutí:', row.decision?.reason)}${detail('Doklad:', row.decision?.proof)}
  ${detail('Příprava:', row.setup)}
  ${list.length ? `<p><b>${row.cases ? 'Projít relevantní karty:' : 'Vazby na kritéria:'}</b> ${list.map(link).join(' · ')}</p>` : ''}
  ${row.steps ? `<ol>${row.steps.map((step) => `<li>${esc(step)}</li>`).join('')}</ol>` : ''}
  ${detail('Doplnit:', row.extra)}${detail('Očekávání:', row.expected ?? row.text)}${detail('Uložit:', proof)}
  ${notes.map((note) => `<p>${observation(note)}</p>`).join('')}
  ${[...tests].map((cmd) => `<p><b>Dílčí automatická kontrola:</b> <code>${esc(cmd)}</code></p>`).join('')}
  ${row.state ? `<div class="inspection">${detail('Zjištění v kódu:', row.finding)}<small>${refs(row.refs)}</small>${detail('Co ověřují testy:', row.coverage)}<small>${refs(row.tests)}</small></div>` : ''}
  ${reference ? `<div class="inspection">${detail(`Blood · ${ctx.blood.sha.slice(0, 12)} · co převzít a co zbývá:`, reference.reuse)}<small>${reference.tests.map(esc).join(' · ') || 'Bez přímé aserce'}</small></div>` : ''}
  <p><b>Nový záznam</b> · stáhnout JSON, vyplnit a uložit přes <code>record</code>. Při opakování zůstane i starý výsledek.</p>
  ${row.keys.map((key, i) => `<button data-slot="${esc(key)}">${esc(key.split('@').slice(1).join(' · '))} ↓</button> ${pill(row.statuses[i])}`).join(' ')}
  ${history.map((r) => `<p class="result">${pill(r.status)} <b>${esc(r.at)} · ${esc(r.domain)} / ${esc(r.variant)}</b> ${esc(r.tester)} · ${esc(r.device)} · ${r.candidate === ctx.key ? 'tato sestava' : 'starší sestava'} <code>${esc(r.candidate.slice(0, 12))}</code><br>${esc(r.inputs)} → ${esc(r.actual)}<br>Důkaz: ${esc(r.proof)} ${esc(r.defect ?? '')} ${esc(r.fix ?? '')} ${esc(r.akrosApproval ?? '')} ${esc(r.teamApproval ?? '')}</p>`).join('')}
  </div></details>`;
}

export function render(ctx, result, notes = []) {
  const { rows, signals, history, go } = result;
  const checks = rows.filter((r) => !r.mode);
  const cases = rows.filter((r) => r.mode);
  const required = checks.filter((r) => r.required);
  const high = cases.filter((r) => r.required);
  const issues = high.filter((r) => r.state === 'mismatch');
  const stats = [
    ['Kritéria · nutné', required],
    ['Scénáře · nutné', high],
    ['Další kritéria', checks.filter((r) => !r.required)],
    ['Další scénáře', cases.filter((r) => !r.required)],
  ];
  const states = ['mismatch', 'partial', 'decision', 'unknown'];
  const groups = [...new Set(cases.map((row) => row.id.slice(0, 3)))]
    .map((prefix) => {
      const group = cases.filter((row) => row.id.startsWith(`${prefix}-`));
      return {
        prefix,
        group,
        issues: count(
          group.filter((r) => r.required),
          'state',
          'mismatch',
        ),
      };
    })
    .sort((a, b) => b.issues - a.issues);
  const options = (values) => values.map((v) => `<option value="${v}">${label(v)}</option>`).join('');
  return `<!doctype html><html lang="cs"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>AKROS · akceptace ${esc(ctx.catalog.revision)}</title>
  <style>
  *{box-sizing:border-box}body{margin:auto;padding:20px;max-width:1180px;background:#f4f6f7;color:#152935;font:15px/1.5 system-ui,sans-serif}h1{font-size:clamp(24px,4vw,36px);line-height:1.15;letter-spacing:-.04em;margin:10px 0}h2{font-size:20px;margin-top:24px}a{color:#115a8c}code,small,.muted{color:#536473;overflow-wrap:anywhere}code{font:13px ui-monospace,monospace}header,.panel,.card,.signal{background:white;border:1px solid #d6dfe4;border-radius:10px;padding:18px;margin:8px 0}header{border-top:5px solid ${go ? '#10795f' : '#bd3c28'}}.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px}.stats div{padding:10px 14px;background:#f4f6f7;border-radius:6px}.stats strong{font-size:25px;display:block}.tag{display:inline-block;font:600 12px/1.6 system-ui;border-radius:5px;padding:2px 6px;margin:2px;background:#e6edf2;color:#435768}.mismatch,.fail,.notice{color:#a1271c;background:#ffebe5}.decision,.blocked{color:#835404;background:#fff2cc}.partial{color:#165b94;background:#e2f0ff}.pass{background:#d7f6e8;color:#006341}.notice,.inspection,.result{border-radius:5px;padding:8px 12px}.inspection{background:#eff4f7}.result{border-top:1px solid #e7eaec;overflow-wrap:anywhere}details>summary,button,select{cursor:pointer}summary{font-weight:550}.card{padding:0;scroll-margin-top:125px}.card>summary{display:grid;align-items:center;gap:14px;grid-template-columns:105px 1fr minmax(170px,26%);padding:12px 16px}.card[open]{border-color:#1b638c}.card[open] .title{color:#145a82}.card .identity small{display:block;font-weight:400}.body{border-top:1px solid #e7eaec;padding:4px 18px 18px;overflow-wrap:anywhere}.body li{margin:6px 0}.toolbar{background:#f4f6f7;padding:8px 0;position:sticky;top:0;z-index:1;display:flex;flex-wrap:wrap;gap:6px;align-items:center}input,button,select{font:inherit;border:1px solid #b0bec7;color:#153a52;background:white;padding:7px 10px;border-radius:6px;max-width:100%}input{flex:1;min-width:145px}button:hover,summary:hover{background:#eef6fa}button:focus,a:focus,summary:focus{outline:2px solid #2874a1}.bars{display:grid;grid-template-columns:repeat(auto-fit,minmax(245px,1fr));gap:4px 16px}.bars button{border:none;text-align:left;display:grid;grid-template-columns:44px 1fr 54px;gap:8px;align-items:center}.bar{height:9px;display:flex;border-radius:3px;overflow:hidden}.bar i{display:block;height:100%}summary strong{font-weight:650}p{margin:10px 0}summary small{font-weight:400}li{margin:4px 0}.topline{font-size:12px;text-transform:uppercase;letter-spacing:.08em;font-weight:650}.note{font-size:14px} @media(max-width:720px){body{padding:10px}.toolbar{position:static}.card>summary{grid-template-columns:1fr;gap:5px}.identity small{display:inline!important;margin-left:10px}.title{font-size:14px}} @media print{.toolbar,button{display:none}body{background:white}.card{break-inside:avoid}}
  .comparison{border-collapse:collapse;font-size:14px}.comparison td,.comparison th{padding:7px;border-top:1px solid #d6dfe4;text-align:left}.comparison td:not(:first-child){white-space:nowrap}.inspection+.inspection{margin-top:8px}.panel h2{margin-top:0}
  </style><header><div class="topline">AKROS · soukromý protokol ${esc(ctx.catalog.revision)} · ${esc(ctx.catalog.branch)} · ${esc(ctx.catalog.sha.slice(0, 12))}</div>
  <h1>${go ? 'GO · doloženo pro obě domény' : 'NO-GO · společné spuštění nedoloženo'}</h1>
  <p>Počítá se pouze poslední doložený výsledek každé kombinace. Kritéria a scénáře se překrývají, nesčítejte je. Jmenovatele jsou pracovní až do schválení rozsahu.</p>
  <div class="stats">${stats.map(([name, group]) => `<div>${name}<strong>${count(group, 'status', 'pass')} / ${group.length}</strong><small>${count(group, 'status', 'fail')} nesplněno · ${count(group, 'status', 'blocked')} blokováno · ${count(group, 'status', 'unrun')} neprovedeno</small></div>`).join('')}</div>
  <p>Sestava <code>${ctx.key.slice(0, 12)}</code> · web ${esc(ctx.release.web || 'nedoložen')} · CMS ${esc(ctx.release.cms || 'nedoložen')} · ${ctx.unresolved.length} neuzavřených položek rozsahu. <a href="source.md">Původní zadání</a> · <a href="release.json">Rozsah a prostředí</a> · <a href="#queue">Karty ↓</a></p>
  <p class="note">Povinné kombinace: ${[...required, ...high].flatMap((r) => r.statuses).filter((s) => s === 'pass').length} z ${[...required, ...high].flatMap((r) => r.keys).length}. ${ctx.slots.size} kombinací celkem včetně bodů mimo pracovní rozsah.</p>
  <details><summary>Podmínky spuštění a bezpečné práce</summary><p>Chybí: ${esc(ctx.missing.join(', ') || '—')}. Schvalte matici na obou doménách a uzavřete každý odklad, návrh a otevřené očekávání. Poté zopakujte dotčené kroky a získejte oba podpisy ${link(signoff)}. Po změně sestavy se stará měření nezapočítají.</p>
  <p>Jen oddělená aktuální anonymizovaná kopie AKROS_WMS_TEST, testovací Comgate, kontrolované schránky a vypnutá expedice. Ověřte propojení před zápisem, obnovte testovací data. Na STABLE nikdy neodesílejte objednávku. Karty A–D, vzorce a tarif jsou v původním zadání (§ 3 a příloha). Důkazy uchovávejte neveřejně.</p></details></header>
  ${
    notes.length
      ? `<h2>Zjištění a další kroky · mimo akceptaci</h2><section class="panel">
  <ol>${notes
    .filter((n) => n.priority)
    .map((n) => `<li>${observation(n)}</li>`)
    .join('')}</ol>
  <details><summary>Další pozorování a kontroly</summary><ul>${notes
    .filter((n) => !n.priority)
    .map((n) => `<li>${observation(n)}</li>`)
    .join('')}</ul></details>
  <p class="muted">Jde o výchozí stav. Pro novou sestavu se každý výsledek dokládá znovu. Kontroly spouštějte z app/e2e/akros s nastaveným AKROS_URL, pro registraci také AKROS_B2B_URL, pro srovnání AKROS_BLOOD_URL.</p></section>`
      : ''
  }
  <h2>Běhy prohlížeče · odděleně od akceptace</h2>${signals.length ? signalBlock(signals[0], true) : '<p>Žádné importované běhy.</p>'}
  ${
    signals.length > 1
      ? `<details><summary>Starší běhy (${signals.length - 1})</summary>${signals
          .slice(1)
          .map((signal) => signalBlock(signal, false))
          .join('')}</details>`
      : ''
  }
  ${ctx.blood ? referencePanel(cases, ctx.blood) : ''}
  <h2>Kontrola kódu · ${issues.length} rozporů v nutných scénářích</h2><section class="panel"><p>${states.map((s) => `${pill(s)} ${count(cases, 'state', s)}`).join(' · ')} · ${cases.filter((r) => r.tests.length).length} karet má odkaz na aserci. Odkaz ani zelený dílčí test nepotvrzuje celý scénář.</p>
  <p class="muted">Řádky ukazují složení všech scénářů ve skupině. Číslo vpravo = rozpory v nutných / počet nutných. Kliknutím filtrujete skupinu.</p>
  <div class="bars">${groups.map((g) => `<button data-group="${g.prefix}"><b>${g.prefix}</b><span class="bar">${states.map((s, i) => `<i title="${label(s)}: ${count(g.group, 'state', s)}" style="background:${['#cb5438', '#4783af', '#d8a02e', '#9baab3'][i]};width:${(100 * count(g.group, 'state', s)) / g.group.length}%"></i>`).join('')}</span>${g.issues}/${g.group.filter((r) => r.required).length}</button>`).join('')}</div></section>
  <h2 id="queue">Karty a doklady · <span id="total">${rows.length}</span></h2>
  <div class="toolbar"><input id="q" placeholder="ID, text, SKU…" aria-label="Hledat"><select id="kind" aria-label="Sada"><option value="">Obě sady</option><option value="check">Kritéria</option><option value="case">Scénáře</option></select><select id="scope" aria-label="Rozsah"><option value="">Celý rozsah</option><option value="required">Nutné</option><option value="other">Ostatní</option><option value="decision">K uzavření</option></select><select id="domain" aria-label="Doména"><option value="">Obě domény</option><option>B2C</option><option>B2B</option></select><select id="status" aria-label="UAT"><option value="">Všechny stavy</option>${options(['fail', 'blocked', 'unrun', 'pass'])}</select><select id="state" aria-label="Kód"><option value="">Kontrola kódu</option>${options(states)}</select><select id="evidence" aria-label="Odkazy na aserce"${ctx.blood ? '' : ' hidden'}><option value="">Všechny odkazy</option>${options(evidenceGroups)}</select><button id="clear">Zrušit filtr</button></div>
  <p class="note">P = potvrzené pravidlo, V = srovnání, O = otevřeno, R = odloženo, N = návrh. Filtr domény mění stav v záhlaví karty, ne celkové skóre. Uvnitř zůstávají všechny kombinace a historie. „all“ vyžaduje celý řádek, ne jeden vzorek. Na B2B používejte schválenou firmu, když scénář nevyžaduje jinou roli.</p>
  ${[...rows]
    .sort((a, b) => priority(a) - priority(b) || a.line - b.line)
    .map((row) =>
      card(
        ctx,
        row,
        checks.filter((c) => c.cases.includes(row.id)).map((c) => c.id),
        history.filter((r) => r.id === row.id).reverse(),
        notes.filter((n) => n.ids.includes(row.id)),
      ),
    )
    .join('')}
  <script>
  const cards=[...document.querySelectorAll('.card')], get=id=>document.getElementById(id);
  const filters=['q','kind','scope','domain','status','state','evidence'].map(get);
  const fold=s=>s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
  const index=cards.map(card=>fold(card.textContent));
  const labels=${JSON.stringify(names)}, badges=cards.map(card=>card.querySelector('.uat .tag'));
  function filter(){
    const [q,k,s,d,t,a,x]=filters.map(e=>e.value), term=fold(q.trim());
    const byId=/^(?:[a-z0-9]{3}|ac)-(?:[0-9]{0,2}-?)?[0-9]*$/.test(term);
    let n=0;
    cards.forEach((card,i)=>{
      const r=card.dataset, status=d?r[d.toLowerCase()]:r.status;
      card.hidden=!!(!status||(k&&r.kind!==k)||(s==='decision'?r.decision!=='true':s&&s!==r.scope)||
        (t&&status!==t)||(a&&r.state!==a)||(x&&r.evidence!==x)||
        (term&&!(byId?fold(card.id).startsWith(term):index[i].includes(term))));
      if(card.hidden)return;
      const badge=badges[i], text=(d?d+' · ':'')+labels[status];
      if(badge.textContent!==text){badge.className='tag '+status;badge.textContent=text}
      n++;
    });
    get('total').textContent=n;
  }
  filters.forEach(el=>el.addEventListener('input',filter));function clear(){filters.forEach(el=>el.value='');filter()} get('clear').onclick=clear;
  function reveal(){const target=get(location.hash.slice(1));if(!target?.classList.contains('card'))return;clear();target.open=true;target.scrollIntoView()}
  addEventListener('hashchange',reveal);reveal();
  document.addEventListener('click',e=>{if(e.target.closest('a')?.hash===location.hash && location.hash)reveal();const b=e.target.closest('button');if(!b)return;
    if(b.dataset.evidence){clear();get('evidence').value=b.dataset.evidence;filter();get('queue').scrollIntoView();return}
    if(b.dataset.group){clear();get('kind').value='case';get('q').value=b.dataset.group+'-';filter();get('queue').scrollIntoView();return}
    if(!b.dataset.slot)return;const [id,domain,variant]=b.dataset.slot.split('@');
    const entry={candidate:'${ctx.key}',id,domain,variant,at:'',tester:'',device:'',inputs:'',actual:'',status:'',proof:'',defect:'',fix:''};
    if(id==='${signoff}')Object.assign(entry,{akrosApproval:'',teamApproval:''});
    const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(entry,null,2)],{type:'application/json'}));a.download=b.dataset.slot+'.json';a.click();URL.revokeObjectURL(a.href);
  });</script></html>`;
}
