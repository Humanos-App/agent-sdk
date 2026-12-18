/**
 * The JSON-RPC message the MCP pieces exchange, and the plain-language reasons a refusal is given in.
 */
import { defaultPlainReason } from './refusal.js';

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

// Plain-language "why blocked" for the model to relay to the user: kept here for the code that imports it from this module.
export { defaultPlainReason };
