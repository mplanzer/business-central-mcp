// Targeted read checks: paging, filters, sort, tabs, search, role centers, edge inputs. Read only. Demo data only.
import { start, head, errOf, type Json } from './lib.js';
const { client, call, trace } = await start(); console.log('trace', trace);
const only = process.env.ONLY?.split(',');
const open = (pageId: string, more: Json = {}) => call('bc_open_page', { pageId, ...more });
const read = (id: string, more: Json = {}) => call('bc_read_data', { pageContextId: id, ...more });
const rows = (r: Json): Json[] => head(r).rows ?? [];
const J = (x: unknown, n = 300) => (JSON.stringify(x) ?? 'undefined').slice(0, n);
async function all(id: string, more: Json = {}, size = 200): Promise<Json[]> {
  const out: Json[] = []; const { first, ...rest } = more; let offset = 0;
  for (;;) { const r = await read(id, { ...(offset === 0 ? first ?? {} : {}), ...rest, range: { offset, limit: size } }); if (r.error) { console.log('   page error', errOf(r)); break; } out.push(...rows(r)); if (!head(r).hasMore) break; offset += size; if (offset > 8000) { console.log('   stopped at 8000'); break; } }
  return out;
}
const section = async (name: string, fn: () => Promise<void>) => { if (only && !only.includes(name)) return; console.log(`\n=== ${name}`); const t = Date.now(); try { await fn(); } catch (e) { console.log('  CRASH', String(e).slice(0, 300)); } console.log(`  (${Date.now() - t} ms)`); };

await section('paging', async () => {
  for (const [pageId, entity] of [['20', 'generalLedgerEntries'], ['22', 'customers'], ['31', 'items'], ['38', 'itemLedgerEntries'], ['16', 'accounts'], ['25', 'customerLedgerEntries']] as const) {
    const o = await open(pageId); if (o.error) { console.log(pageId, errOf(o)); continue; }
    const plain = await read(o.pageContextId); const t = Date.now(); const every = await all(o.pageContextId); const ms = Date.now() - t;
    const q = await call('bc_query', { entity, top: 1, select: 'id' });
    let n = 0; if (!q.error) for (let skip = 0; ; skip += 1000) { const p = await call('bc_query', { entity, top: 1000, skip, select: 'id' }); n += p.rowCount ?? 0; if (!p.hasMore) break; }
    console.log(`  page ${pageId}: open ${rows(o).length} rows, read without range ${rows(plain).length} (hasMore ${head(plain).hasMore}), paged ${every.length} in ${ms} ms, unique ${new Set(every.map(r => r.bookmark)).size}, API ${q.error ? errOf(q) : n}`);
    await call('bc_close_page', { pageContextId: o.pageContextId });
  }
});
await section('bookmark', async () => {
  for (const pageId of ['20', '31', '38']) {
    const o = await open(pageId); const every = await all(o.pageContextId); const at = Math.min(every.length - 3, 120); const target = every[at]!;
    await call('bc_close_page', { pageContextId: o.pageContextId });
    const b = await open(pageId, { bookmark: target.bookmark }); if (b.error) { console.log(pageId, errOf(b)); continue; }
    const again = await all(b.pageContextId);
    console.log(`  page ${pageId}: ${every.length} rows, opened on row ${at}: open shows ${rows(b).length} rows starting at row ${every.findIndex(x => x.bookmark === rows(b)[0]?.bookmark)}; paged ${again.length}; first rows missing: ${every.filter(x => !again.some(y => y.bookmark === x.bookmark)).length}`);
    await call('bc_close_page', { pageContextId: b.pageContextId });
  }
});
await section('filters', async () => {
  const test = async (pageId: string, column: string, value: string, ok?: (v: string | null) => boolean) => {
    const o = await open(pageId); const base = await all(o.pageContextId);
    const r = await read(o.pageContextId, { filters: [{ column, value }], range: { offset: 0, limit: 500 } });
    const want = ok ? base.filter(x => ok(x.cells[column])).length : undefined; const got = rows(r);
    const wrong = ok ? got.filter(x => !ok(x.cells[column])).length : 0;
    console.log(`  ${!r.error && want !== undefined && (want !== got.length || wrong) ? 'DIFF' : '    '} ${pageId} ${column}=${value} -> ${errOf(r) || got.length} rows${want !== undefined ? ` (expected ${want}, wrong ${wrong})` : ''} ${r.validationWarnings ? J(r.validationWarnings) : ''} ${got.length ? J(got.slice(0, 3).map(x => x.cells[column])) : ''}`);
    const c = await read(o.pageContextId, { clearFilters: true }); if (c.error) console.log('   clear', errOf(c));
    const back = await all(o.pageContextId); if (back.length !== base.length) console.log(`   DIFF after clearFilters ${back.length} of ${base.length}`);
    await call('bc_close_page', { pageContextId: o.pageContextId });
    const op = await open(pageId, { filters: [{ column, value }] });
    if (!!op.error !== !!r.error || (!op.error && rows(op).length !== Math.min(got.length, rows(op).length))) console.log('   bc_open_page differs:', errOf(op) || rows(op).length);
    if (op.pageContextId) await call('bc_close_page', { pageContextId: op.pageContextId });
  };
  const num = (v: string | null) => Number((v ?? '0').replace(/,/g, ''));
  await test('22', 'Name', '@*school*', v => /school/i.test(v ?? ''));
  await test('22', 'Name', '*SCHOOL*', v => /SCHOOL/.test(v ?? ''));
  await test('22', 'Contact', "''", v => v === null);
  await test('22', 'Contact', "<>''", v => v !== null);
  await test('22', 'Contact', '');
  await test('22', 'Location Code', "''", v => v === null);
  await test('22', 'Balance (LCY)', '>0', v => num(v) > 0);
  await test('22', 'Balance (LCY)', '0', v => num(v) === 0);
  await test('22', 'Name', "'Adatum Corporation'", v => v === 'Adatum Corporation');
  await test('22', 'Name', 'A*|S*', v => /^[AS]/.test(v ?? ''));
  await test('22', 'Name', 'adatum corporation');
  await test('22', 'Name', '(');
  await test('22', 'No.', '10000&20000', () => false);
  await test('31', 'Type', 'Service', v => v === 'Service');
  await test('31', 'Type', 'Inventory|Service', v => v === 'Inventory' || v === 'Service');
  await test('31', 'Type', '1', v => v === 'Service');
  await test('31', 'Unit Cost', '>1,000', v => num(v) > 1000);
  await test('31', 'Unit Cost', '1000.5..', v => num(v) >= 1000.5);
  await test('31', 'Assembly BOM', 'Yes', v => v === 'Yes');
  await test('31', 'Assembly BOM', 'true', v => v === 'Yes');
  await test('31', 'Inventory', '>100', v => num(v) > 100);
  await test('20', 'Posting Date', '01/01/26..06/30/26');
  await test('20', 'Posting Date', '2026-01-01..2026-06-30');
  await test('20', 'Posting Date', 'today');
  await test('20', 'Posting Date', 'P1');
  await test('20', 'Amount', '<0', v => num(v) < 0);
  await test('20', 'Nonexistent', 'x');
  await test('16', 'Name', '*Cash*', v => /Cash/.test(v ?? ''));
  await test('16', 'Account Type', 'Posting', v => v === 'Posting');
  await test('16', 'Income/Balance', 'Balance Sheet', v => v === 'Balance Sheet');
});
await section('filter-list-state', async () => {
  const o = await open('22'); const id = o.pageContextId; const fb = (o.sections as Json[]).filter(s => s.kind === 'factbox').map(s => s.sectionId as string);
  console.log('  factboxes', J(fb));
  const stat = fb.find(x => /Statistics/.test(x))!; const no = (r: Json) => (r.section?.fields ?? []).find((f: Json) => /No\.$/.test(f.name))?.value;
  console.log('  before', no(await read(id, { section: stat })));
  const z = await read(id, { filters: [{ column: 'Name', value: 'ZZZ-none' }] }); console.log('  rows with no match', rows(z).length);
  const f0 = await read(id, { section: stat }); console.log('  FactBox with an empty list: No. =', no(f0), errOf(f0));
  const f1 = await read(id, { filters: [{ column: 'Name', value: 'Trey*' }] }); console.log('  one match', J(rows(f1).map(x => x.cells['No.'])), 'FactBox', no(await read(id, { section: stat })));
  const two = await Promise.all([read(id, { clearFilters: true, filters: [{ column: 'No.', value: '10000' }] }), read(id, { clearFilters: true, filters: [{ column: 'No.', value: '20000' }] })]);
  console.log('  two reads at once (10000 / 20000):', two.map(r => errOf(r) || J(rows(r).map(x => x.cells['No.'])) + J(head(r).filters)));
  // A related list: is the filter it opened with visible to the caller?
  const e = await call('bc_execute_action', { pageContextId: id, action: 'Ledger Entries', bookmark: rows(await read(id, { clearFilters: true }))[0]?.bookmark });
  const p = e.openedPages?.[0]; console.log('  Ledger Entries opened', J(p), errOf(e));
  if (p) { const r = await read(p.pageContextId); console.log('   rows', rows(r).length, 'filters echoed', J(head(r).filters)); const c = await read(p.pageContextId, { clearFilters: true }); console.log('   after clearFilters rows', rows(c).length, 'customers', J([...new Set(rows(c).map(x => x.cells['Customer No.']))])); }
});
await section('sort', async () => {
  const num = (v: string | null) => Number((v ?? '0').replace(/,/g, '')); const date = (v: string | null) => v ? Date.parse(v) : 0;
  for (const [pageId, column, key] of [['22', 'Name', null], ['22', 'Balance (LCY)', num], ['31', 'Unit Cost', num], ['31', 'Inventory', num], ['20', 'Posting Date', date], ['20', 'Amount', num], ['20', 'Description', null], ['16', 'Name', null], ['38', 'Quantity', num]] as Array<[string, string, null | ((v: string | null) => number)]>) for (const direction of ['asc', 'desc']) {
    const o = await open(pageId); const base = (await all(o.pageContextId)).length; const r = await all(o.pageContextId, { first: { sort: { column, direction } } });
    const v = r.map(x => x.cells[column] as string | null); let bad = 0; const cmp = new Intl.Collator('en').compare;
    for (let i = 1; i < v.length; i++) { const d = key ? key(v[i - 1]!) - key(v[i]!) : cmp(v[i - 1] ?? '', v[i] ?? ''); if (direction === 'asc' ? d > 0 : d < 0) bad++; }
    console.log(`  ${bad || base !== r.length || new Set(r.map(x => x.bookmark)).size !== r.length ? 'DIFF' : '    '} ${pageId} ${column} ${direction}: ${r.length} of ${base} rows, unique ${new Set(r.map(x => x.bookmark)).size}, out of order ${bad} ${J(v.slice(0, 4))}`);
    const echoed = head(await read(o.pageContextId)).sort; if (echoed?.column !== column) console.log('   sort echo', J(echoed));
    await call('bc_close_page', { pageContextId: o.pageContextId });
  }
});
await section('cards', async () => {
  const l = await open('9305'); const so = rows(l)[0]!; const o = await open('42', { bookmark: so.bookmark });
  console.log('  sections', J((o.sections as Json[]).map(s => s.sectionId), 600)); console.log('  tabs', J(head(o).tabs));
  for (const tab of head(o).tabs ?? []) { const r = await read(o.pageContextId, { tab }); const f = head(r).fields as Json[] ?? []; const other = f.filter(x => x.tab !== tab); console.log(`  tab ${tab}: ${f.length} fields ${other.length ? `DIFF, ${other.length} from other tabs: ${J(other.map(x => `${x.tab}/${x.name}`))}` : ''} ${errOf(r)}`); }
  const ln = await read(o.pageContextId, { section: 'lines', range: { offset: 0, limit: 50 } }); console.log('  lines', rows(ln).length, J(rows(ln)[0]?.cells, 500));
  const lf = await read(o.pageContextId, { section: 'lines', filters: [{ column: 'Quantity', value: '>1' }] }); console.log('  lines filtered', errOf(lf) || J(rows(lf).map(x => x.cells['Quantity'])));
  const c = await read(o.pageContextId, { columns: ['no.', 'NO.', 'Status', 'Nope'] }); console.log('  columns any case', J(head(c).fields?.map((f: Json) => f.name)), J(c.columnsNotFound));
  const e = await read(o.pageContextId, { columns: [] }); console.log('  columns [] ->', errOf(e) || `${head(e).fields?.length} fields`);
  for (const id of ['1', '21', '30', '5050', '673', '9807']) { const p = await open(id); if (p.error) { console.log(id, errOf(p)); continue; } const f = head(p).fields as Json[] ?? []; console.log(`  card ${id} ${p.caption}: ${f.length} fields; date/time/duration/guid: ${J(f.filter(x => /datetime|duration|guid|integer|progress/.test(x.type) && x.value).slice(0, 10).map(x => `${x.name}[${x.type}]=${x.value}`), 700)}; no value key: ${f.filter(x => x.value === undefined).length}`); await call('bc_close_page', { pageContextId: p.pageContextId }); }
});
await section('journals', async () => {
  for (const id of ['39', '40', '253', '256', '9245', '113', '5510', '9305']) { const o = await open(id); console.log(`  ${id} ${o.caption ?? ''}: ${errOf(o) || (o.sections as Json[]).map(s => `${s.sectionId}[${s.fields ? `${s.fields.length} fields` : `${s.rows?.length} rows`}]`).join(', ').slice(0, 300)} dialogs ${o.dialogsOpened?.length}`);
    if (!o.error) { const r = await read(o.pageContextId, { columns: ['Batch Name', 'Total Balance', 'View by', 'Show as Lines', 'Balance'] }); console.log('    columnsNotFound', J(r.columnsNotFound)); await call('bc_close_page', { pageContextId: o.pageContextId, discardChanges: true }); } }
});
await section('rolecenters', async () => {
  for (const id of ['9022', '9026', '9027', '9006', '9004']) {
    const o = await open(id); if (o.error) { console.log(id, errOf(o)); continue; }
    const cues = (o.sections as Json[]).flatMap(s => (s.cues ?? []).map((c: Json) => ({ ...c, section: s.sectionId })));
    console.log(`  ${id} ${o.caption}: ${o._ms} ms, ${o._bytes} bytes, ${o.sections.length} sections, ${cues.length} cues, blank ${cues.filter(c => !c.value).length}, without name ${cues.filter(c => !c.name).length}`);
    console.log('   ', J((o.sections as Json[]).filter(s => !s.cues?.length).map(s => `${s.sectionId}:${s.fields?.length ?? '-'}f/${s.rows?.length ?? '-'}r${s.addIns ? '/addin' : ''}`), 900));
    for (const c of cues.filter(c => c.hasAction && /^\d+$/.test(c.value) && Number(c.value) > 0 && Number(c.value) < 400).slice(0, 8)) {
      const d = await call('bc_execute_action', { pageContextId: o.pageContextId, section: c.section, cue: c.name }); const p = d.openedPages?.[0];
      if (!p) { console.log(`    ${c.name}=${c.value}: no page ${errOf(d)}`); continue; }
      const n = (await all(p.pageContextId)).length; console.log(`    ${n === Number(c.value) ? '    ' : 'DIFF'} ${c.name}=${c.value}: ${p.caption} ${n} rows`); await call('bc_close_page', { pageContextId: p.pageContextId });
    }
    await call('bc_close_page', { pageContextId: o.pageContextId });
  }
});
await section('search', async () => {
  for (const query of ['customers', 'customer', 'Customer List', 'sales orders', 'trial balance', 'aged accounts', 'G/L', 'chart', 'users', 'payment', '22', 'zzqqxx', ' ', 'Debitoren', 'a', "o'neil & sons", '*', 'page 22', 'inventory setup', 'vat']) {
    const r = await call('bc_search_pages', { query, limit: 50 }); const x = (r.results ?? []) as Json[]; const ids = x.map(y => `${y.objectType}:${y.runTarget}:${y.category ?? ''}`);
    console.log(`  "${query}" ${errOf(r) || `${x.length}${r.truncated ? '+' : ''}`} ${r._ms} ms, repeated ${ids.length - new Set(ids).size}, pages without id ${x.filter(y => y.objectType === 'page' && !y.pageId).length}, scores sorted ${x.every((y, i) => !i || (x[i - 1]!.score ?? 0) >= (y.score ?? 0))}: ${J(x.slice(0, 4).map(y => `${y.name}(${y.objectType} ${y.pageId ?? ''} ${y.score})`), 260)}`);
  }
  const e = await call('bc_search_pages', { query: '' }); console.log('  empty query', errOf(e) || J(e));
});
await section('edges', async () => {
  const o = await open('22'); const id = o.pageContextId;
  for (const range of [{ offset: 0, limit: 0 }, { offset: -1, limit: 5 }, { offset: 9999, limit: 5 }, { offset: 0, limit: 100000 }, { offset: 1.5, limit: 2 }]) { const r = await read(id, { range }); console.log('  range', J(range), errOf(r) || `${rows(r).length} rows hasMore ${head(r).hasMore}`); }
  for (const pageId of ['0', '-5', '99999999', 'abc', '2147483648', '132', '6']) { const r = await open(pageId); console.log('  open', pageId, errOf(r) || `${r.pageType} ${r.caption} rows ${rows(r).length} fields ${head(r).fields?.length}`); }
  for (const s of ['lines', 'Lines', 'factbox', '']) { const r = await read(id, { section: s }); console.log(`  section "${s}"`, errOf(r) || `got ${r.section.sectionId}`); }
  const d = await read(id, { keyBy: 'designName', columns: ['Name'], sort: { column: 'Name', direction: 'asc' } }); console.log('  designName', errOf(d) || J(rows(d)[0]));
  const bm = rows(o).map(r => r.bookmark);
  for (const p of ['20', '16', '38', '4', '9305', '672']) { const l = await open(p); const r0 = rows(l)[0]; if (!r0) { console.log('  drill', p, 'no rows', errOf(l)); continue; } const r = await call('bc_navigate', { pageContextId: l.pageContextId, bookmark: r0.bookmark, action: 'drill_down' }); console.log('  drill', p, l.caption, '->', errOf(r) || J(r.openedPages)); }
  const other = await open('27'); const w = await call('bc_navigate', { pageContextId: other.pageContextId, bookmark: bm[0], action: 'select' }); console.log('  foreign bookmark', errOf(w) || 'accepted');
});
await section('query', async () => {
  for (const q of [{ entity: 'customers', top: 3 }, { entity: 'Customers', top: 1 }, { entity: 'customer' }, { entity: 'customers', filter: "displayName eq 'O''Neil'" }, { entity: 'customers', filter: "contains(displayName,'School') and balanceDue ge 0" }, { entity: 'customers', top: 0 }, { entity: 'customers', orderby: 'displayName desc', top: 2, select: 'displayName' }, { entity: 'salesOrders', expand: 'salesOrderLines', top: 1 }, { entity: 'customers', filter: 'nonsense' }, { entity: 'customers', company: 'My Company' }, { entity: 'customers', company: 'nope' }, { entity: 'customers', filter: "displayName eq 'a&b#c+d%'" }]) { const r = await call('bc_query', q); console.log('  ', J(q, 140), '->', errOf(r) || `${r.rowCount} rows more ${r.hasMore} ${J(r.rows?.[0], 160)}`); }
});
await client.close();
