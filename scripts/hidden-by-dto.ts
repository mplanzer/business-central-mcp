// Reads a frame trace: fields a page shows beside its list, further lists on one form, and control
// types the tree does not know. Prints names, no values. usage: npx tsx scripts/hidden-by-dto.ts <frames.jsonl>
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { buildFormTree } from '../src/protocol/form-tree-builder.js';
import { fields, repeaters, groupVisibility, fieldName, filterControlPath } from '../src/protocol/form-views.js';
import { walkTree } from '../src/protocol/form-tree-walk.js';
import { isEffectivelyVisible } from '../src/protocol/visibility.js';
const unknown = new Map<string, Set<string>>(); const seen = new Set<string>(); const beside: string[] = []; const many: string[] = []; const noFilter: string[] = [];
const visit = (v: any, top: boolean): void => {
  if (!v || typeof v !== 'object') return;
  if (Array.isArray(v)) { for (const x of v) visit(x, top); return; }
  if (v.t === 'lf') {
    const id = `${v.Metadata?.id ?? '?'} ${v.DesignName ?? v.Caption}`;
    if (!seen.has(id)) { seen.add(id);
      const root = buildFormTree(v); const gv = groupVisibility(root); const reps = repeaters(root);
      const vis = fields(root).filter(f => fieldName(f) && isEffectivelyVisible(root, f.controlPath, gv) && ![...reps.keys()].some(r => f.controlPath.startsWith(r + '/')) && !(filterControlPath(root) && f.controlPath.startsWith(filterControlPath(root)! + '/')));
      if (reps.size && vis.length) beside.push(`${id}: ${vis.map(f => fieldName(f)).join(', ').slice(0, 250)}`);
      if (reps.size > 1) many.push(`${id}: ${[...reps.values()].map(r => `${r.properties.caption ?? r.properties.designName ?? r.controlPath}(${r.columns.length} cols)`).join(' | ')}`);
      if (reps.size && !filterControlPath(root)) noFilter.push(id);
      for (const n of walkTree(root)) if ((n as any).__unknown) { const s = unknown.get(n.type) ?? new Set(); s.add(`${id}: ${n.properties.caption ?? n.properties.designName ?? ''}${n.properties.stringValue ? ' (has value)' : ''}`); unknown.set(n.type, s); }
    }
  }
  for (const x of Object.values(v)) visit(x, false);
};
for await (const line of createInterface({ input: createReadStream(process.argv[2]!) })) { const f = JSON.parse(line); if (f.dir === 'in') { let fr = f.frame; visit(fr, true); } }
const show = (t: string, a: string[]) => { console.log(`\n## ${t} (${a.length})`); a.slice(0, 60).forEach(x => console.log(' -', x)); };
show('visible fields beside a list (section shows rows only)', beside); show('several lists on one form', many); show('list without a filter control', noFilter);
for (const [t, s] of unknown) { console.log(`\n## unknown control '${t}' (${s.size})`); [...s].slice(0, 12).forEach(x => console.log(' -', x)); }
