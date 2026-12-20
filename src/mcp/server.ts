/**
 * MCP over Streamable HTTP, stateless: each POST carries one JSON-RPC message (or a batch)
 * and gets a plain JSON reply. No server-sent event stream is needed for tools-only servers.
 */
import type { Env } from '../env';
import { UserError } from '../core/errors';
import { GoogleApiError } from '../google/api';
import { GoogleNotConnectedError } from '../google/connection';
import { json } from '../lib/http';
import { CORS_HEADERS, type TokenInfo } from '../oauth/server';
import { InvalidParams, validate } from './schema';
import { tools } from './tools';

const SERVER_INFO = { name: 'planting-backoffice', title: 'Planting back office', version: '0.1.0' };
const FALLBACK_PROTOCOL = '2025-06-18';

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const rpcError = (id: JsonRpcMessage['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const rpcResult = (id: JsonRpcMessage['id'], result: unknown) => ({ jsonrpc: '2.0', id, result });

function instructions(env: Env): string {
  return [
    `Back office for ${env.BUSINESS_NAME ?? 'a planting business'}: clients, their properties, and their documents in Google Drive.`,
    'Client ids look like cl_..., document ids like doc_....',
    'Before create_client, run search_clients to avoid duplicates. create_client also creates the client Drive folder.',
    'create_document writes a Google Doc from Markdown into the client folder.',
    'Before edit_document, run read_document. Prefer append, insert_after_heading or replace_text; use rewrite only when asked to rewrite a whole document.',
    'Always give the user the Google Docs link after creating or editing a document.',
  ].join(' ');
}

async function callTool(env: Env, params: Record<string, unknown> | undefined) {
  const name = params?.name;
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new InvalidParams(`Unknown tool: ${String(name)}`);
  let args: Record<string, unknown>;
  try {
    args = validate(tool.inputSchema, params?.arguments);
  } catch (error) {
    return { content: [{ type: 'text', text: (error as Error).message }], isError: true };
  }
  try {
    const result = await tool.run(env, args);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (error) {
    if (error instanceof UserError || error instanceof GoogleNotConnectedError || error instanceof GoogleApiError) {
      return { content: [{ type: 'text', text: error.message }], isError: true };
    }
    console.error(`Tool ${tool.name} failed`, error);
    return { content: [{ type: 'text', text: `Unexpected error: ${(error as Error).message ?? 'unknown'}` }], isError: true };
  }
}

async function handleMessage(env: Env, message: JsonRpcMessage): Promise<object | null> {
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') return rpcError(null, -32600, 'Invalid Request');
  // A response from the client, or a notification: nothing to send back.
  if (message.method === undefined) return null;
  const isNotification = message.id === undefined;

  try {
    switch (message.method) {
      case 'initialize': {
        const requested = message.params?.protocolVersion;
        const protocolVersion = typeof requested === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(requested) && requested >= '2024-11-05' ? requested : FALLBACK_PROTOCOL;
        return rpcResult(message.id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: instructions(env) });
      }
      case 'ping':
        return isNotification ? null : rpcResult(message.id, {});
      case 'tools/list':
        return rpcResult(message.id, {
          tools: tools.map(({ name, description, inputSchema, annotations }) => ({ name, title: annotations.title, description, inputSchema, annotations })),
        });
      case 'tools/call':
        return rpcResult(message.id, await callTool(env, message.params));
      default:
        if (isNotification || message.method.startsWith('notifications/')) return null;
        return rpcError(message.id, -32601, `Method not found: ${message.method}`);
    }
  } catch (error) {
    if (error instanceof InvalidParams) return rpcError(message.id, -32602, error.message);
    console.error('MCP request failed', error);
    return rpcError(message.id, -32603, 'Internal error');
  }
}

export async function handleMcp(request: Request, env: Env, _token: TokenInfo): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response('This MCP server does not offer an event stream. Send JSON-RPC with POST.', { status: 405, headers: { allow: 'POST', ...CORS_HEADERS } });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json(rpcError(null, -32700, 'Parse error'), 400, CORS_HEADERS);
  }
  if (Array.isArray(body)) {
    const replies = (await Promise.all(body.map((m) => handleMessage(env, m as JsonRpcMessage)))).filter((r) => r !== null);
    return replies.length ? json(replies, 200, CORS_HEADERS) : new Response(null, { status: 202, headers: CORS_HEADERS });
  }
  const reply = await handleMessage(env, body as JsonRpcMessage);
  return reply ? json(reply, 200, CORS_HEADERS) : new Response(null, { status: 202, headers: CORS_HEADERS });
}
