// The published input schema (tools/list) must offer exactly the parameters the server accepts.
// bc_open_page's hand-copied one left out `filters` and `columns` while its description explained
// them, and additionalProperties: false kept a client that follows the schema from sending them.

import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { buildToolRegistry, type Operations } from '../../src/mcp/tool-registry.js';

const tools = buildToolRegistry(new Proxy({}, { get: () => ({}) }) as Operations);

describe('published input schemas', () => {
  it.each(tools.map(t => [t.name, t] as const))('%s publishes the parameters it accepts', (_name, tool) => {
    const accepted = tool.zodSchema as z.ZodObject;
    const published = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
    expect(Object.keys(published.properties ?? {}).sort()).toEqual(Object.keys(accepted.shape).sort());
    const required = Object.entries(accepted.shape)
      .filter(([, field]) => !(field as z.ZodType).safeParse(undefined).success)
      .map(([name]) => name);
    expect([...(published.required ?? [])].sort()).toEqual(required.sort());
  });

  it('bc_open_page publishes filters, columns and a pageId that may be a number or text', () => {
    const props = (tools.find(t => t.name === 'bc_open_page')!.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties;
    expect(props['filters']).toMatchObject({ type: 'array', minItems: 1, items: { required: ['column', 'value'] } });
    expect(props['columns']).toMatchObject({ type: 'array', minItems: 1, items: { type: 'string' } });
    expect(props['pageId']!['type']).toEqual(['string', 'number']);
    expect(props['pageId']!['description']).toContain('Numeric BC page ID');
  });
});
