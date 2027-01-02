import { describe, it, expect } from 'vitest';
import { isRpcMessage, rpcError } from '../../src/mcp/json-rpc.js';

describe('JSON-RPC messages', () => {
  it('takes one request or notification, nothing else', () => {
    expect(isRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).toBe(true);
    expect(isRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBe(true);
    for (const v of [null, 5, 'x', [], [{ method: 'tools/list' }], {}, { method: 1 }]) expect(isRpcMessage(v)).toBe(false);
  });

  it('answers an unreadable message with id null', () => {
    expect(rpcError(-32700, 'Parse error')).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  });
});
