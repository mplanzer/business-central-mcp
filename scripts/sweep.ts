// Opens many pages, re-reads and closes them, and lists everything odd. Changes no record on purpose
// (OnOpenPage of a setup page may insert its empty setup row). SWEEP=<n> pages, IDS=<csv> instead.
import { start, head, errOf, appendFileSync, readFileSync, join, type Json } from './lib.js';
const { client, call, trace, tmp } = await start();
const out = join(tmp, 'sweep.jsonl'); console.log('out', out, 'trace', trace);
let ids: Array<[string, string]> = [];
if (process.env.IDS) ids = process.env.IDS.split(',').map(i => [i, '']);
else {
  const t0 = Date.now();
  const o = await call('bc_open_page', { pageId: '9174', filters: [{ column: 'Object Type', value: 'Page' }] });
  if (o.error) { console.log('9174', errOf(o)); process.exit(1); }
  const cols = Object.keys(head(o).rows?.[0]?.cells ?? {}); console.log('9174 columns', cols);
  const all: Json[] = [];
  for (let offset = 0; ; offset += 500) {
    const r = await call('bc_read_data', { pageContextId: o.pageContextId, range: { offset, limit: 500 } });
    if (r.error) { console.log('read', offset, errOf(r)); break; }
    all.push(...head(r).rows); console.log('objects', all.length, r._ms, 'ms', r._bytes, 'bytes', 'hasMore', head(r).hasMore);
    if (!head(r).hasMore || all.length > 6000) break;
  }
  console.log('unique bookmarks', new Set(all.map(r => r.bookmark)).size, 'total ms', Date.now() - t0);
  const pick = all.map(r => [String(r.cells['Object ID'] ?? r.cells['ID'] ?? '').replace(/\D/g, ''), String(r.cells['Object Caption'] ?? r.cells['Object Name'] ?? r.cells['Name'] ?? '')] as [string, string])
    .filter(([i, n]) => i && Number(i) < 99000 && !/wizard|setup assist|sign.?up|api|test|delete|confirm|dialog|guide|consent|logout/i.test(n));
  await call('bc_close_page', { pageContextId: o.pageContextId });
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const n = Number(process.env.SWEEP ?? 200);
  const known = '1,16,18,20,21,22,25,26,27,29,30,31,38,39,40,42,43,46,50,51,53,98,99,108,113,118,119,120,143,254,256,291,344,359,379,403,404,432,459,460,490,521,543,573,595,596,624,672,673,674,676,700,836,914,1003,1060,1173,1210,1751,1805,2500,5050,5052,5124,5200,5600,5740,5767,5768,5802,6510,7002,7016,8615,8629,8700,8888,9004,9006,9022,9026,9027,9062,9080,9082,9084,9094,9170,9171,9204,9245,9305,9807,9808,9816,9855,9990'.split(',');
  const byId = new Map(pick);
  ids = known.map(i => [i, byId.get(i) ?? '']);
  const rest = pick.filter(([i]) => !known.includes(i));
  while (ids.length < n && rest.length) ids.push(rest.splice(Math.floor(rnd() * rest.length), 1)[0]!);
}
const odd: Record<string, string[]> = {}; const note = (k: string, v: string) => { (odd[k] ??= []).push(v); };
const TYPES = new Set(['text', 'decimal', 'boolean', 'datetime', 'integer', 'option', 'progress', 'static', 'duration', 'guid']);
const weird = (v: unknown) => typeof v === 'string' && (/\/Date\(|\[object|^\d{4}-\d\d-\d\dT|sessionid=|System\.|^\{"|undefined|NaN/.test(v));
let traceLine = 0;
for (const [id, name] of ids) {
  const r = await call('bc_open_page', { pageId: id });
  const tag = `${id} ${r.caption ?? name}`.slice(0, 50);
  appendFileSync(out, JSON.stringify({ id, name, ms: r._ms, bytes: r._bytes, r }) + '\n');
  if (r.error) { note(`open ${r.error.code}`, `${tag}: ${errOf(r)}`); continue; }
  if (r._ms > 8000) note('slow open', `${tag}: ${r._ms} ms`);
  if (r._bytes > 60000) note('big open', `${tag}: ${r._bytes}`);
  if (r.dialogsOpened?.length) note('dialog on open', `${tag}: ${r.dialogsOpened.map((d: Json) => d.message ?? d.title).join('|').slice(0, 150)}`);
  if (r.messages?.length) note('message on open', `${tag}: ${JSON.stringify(r.messages).slice(0, 200)}`);
  if (r.pageType === 'Unknown' || !r.pageType) note('page type', `${tag}: ${r.pageType}`);
  for (const s of r.sections as Json[]) {
    const at = `${tag} [${s.sectionId}]`;
    if (!s.fields && !s.rows) note('no fields and no rows', at);
    if (s.fields && !s.fields.length && !s.cues?.length && !s.addIns?.length) note('empty section', at);
    for (const f of s.fields ?? []) {
      if (!TYPES.has(f.type)) note('field type', `${at} ${f.name}: ${f.type}`);
      if (weird(f.value)) note('odd value', `${at} ${f.name}: ${String(f.value).slice(0, 60)}`);
      if (f.type === 'option' && f.options?.length && f.value && !f.selectedOption) note('option without selection', `${at} ${f.name}=${f.value}`);
      if (/^Control\d+$|^\d+$/.test(f.name)) note('opaque field name', `${at} ${f.name}`);
    }
    const names = (s.fields ?? []).map((f: Json) => `${f.tab ?? ''}|${f.name}`); const dup = names.filter((n: string, i: number) => names.indexOf(n) !== i);
    if (dup.length) note('same field name twice in a tab', `${at} ${[...new Set(dup)].join(', ').slice(0, 150)}`);
    const keys = new Set<string>(); for (const row of s.rows ?? []) for (const [k, v] of Object.entries(row.cells)) { keys.add(k); if (weird(v)) note('odd cell', `${at} ${k}: ${String(v).slice(0, 60)}`); }
    const leak = [...keys].filter(k => /^-?\d+_|_c\d+$/.test(k)); if (leak.length) note('internal column key', `${at} ${leak.join(', ').slice(0, 150)}`);
    const again = [...keys].filter(k => /#\d+$/.test(k)); if (again.length) note('numbered column', `${at} ${again.join(', ').slice(0, 150)}`);
    if (s.rows) { const bm = s.rows.map((x: Json) => x.bookmark); if (new Set(bm).size !== bm.length) note('repeated bookmark', at); if (bm.some((b: string) => !b)) note('empty bookmark', at); }
  }
  // What the page's own forms hold that no section shows.
  const rd = await call('bc_read_data', { pageContextId: r.pageContextId });
  if (rd.error) note(`read ${rd.error.code}`, `${tag}: ${errOf(rd)}`);
  else if (JSON.stringify([head(rd).rows, head(rd).fields]) !== JSON.stringify([head(r).rows, head(r).fields])) note('read differs from open', `${tag}: rows ${head(r).rows?.length}->${head(rd).rows?.length}`);
  const c = await call('bc_close_page', { pageContextId: r.pageContextId, discardChanges: true });
  if (c.error) note(`close ${c.error.code}`, `${tag}: ${errOf(c)}`); else if (!c.closed) note('not closed', `${tag}: ${JSON.stringify(c).slice(0, 200)}`);
}
console.log('pages', ids.length);
for (const [k, v] of Object.entries(odd)) { console.log(`\n## ${k} (${v.length})`); for (const x of v.slice(0, 25)) console.log(' -', x); }
await client.close();
