import type { JsonRpcRequest } from './handler.js';

/** A JSON-RPC error that answers no particular request: `id` is null by the specification. */
export function rpcError(code: -32700 | -32600, message: string) {
  return { jsonrpc: '2.0' as const, id: null, error: { code, message } };
}

/** Message batches (arrays) are not supported: MCP dropped them in protocol 2025-06-18. */
export function isRpcMessage(value: unknown): value is JsonRpcRequest {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && typeof (value as { method?: unknown }).method === 'string';
}
