import {decryptSecretForUse} from './secrets.js';

export const MCP_TRANSPORTS = ['stdio', 'sse', 'streamable-http'];
const ID_RE = /^[a-zA-Z0-9-]{1,80}$/;
const SAFE_CMD_RE = /^[a-zA-Z0-9._/@:-]{1,120}$/;

function validUrl(raw) {
  const parsed = new URL(raw);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('MCP server URL must use http or https.');
  return parsed.toString().replace(/\/+$/, '');
}

export function validateMcpInput(input) {
  if (!input || typeof input !== 'object') throw new Error('Invalid MCP server configuration.');
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 100) : '';
  if (!name) throw new Error('MCP server name is required.');
  const transport = MCP_TRANSPORTS.includes(input.transport) ? input.transport : 'streamable-http';
  let url = null, command = null, args = [];
  if (transport === 'stdio') {
    command = typeof input.command === 'string' ? input.command.trim() : '';
    if (!SAFE_CMD_RE.test(command)) throw new Error('Invalid stdio command binary name.');
    args = Array.isArray(input.args)
      ? input.args.map(a => String(a).slice(0, 300)).slice(0, 32)
      : [];
  } else {
    if (typeof input.url !== 'string' || !input.url.trim()) throw new Error('HTTP/SSE MCP servers require a URL.');
    url = validUrl(input.url.trim());
  }
  const secretId = input.secretId ? String(input.secretId).trim() : null;
  if (secretId && !ID_RE.test(secretId)) throw new Error('Invalid secret ID.');
  const headers = {};
  if (input.headers && typeof input.headers === 'object' && !Array.isArray(input.headers)) {
    for (const [k, v] of Object.entries(input.headers).slice(0, 16)) {
      const key = String(k).trim();
      if (/^[a-zA-Z0-9-]{1,64}$/.test(key) && key.toLowerCase() !== 'authorization') {
        headers[key] = String(v).slice(0, 500);
      }
    }
  }
  return {
    name,
    transport,
    url,
    command,
    args,
    headers,
    secretId,
    enabled: input.enabled !== false,
    autoStart: input.autoStart === true,
  };
}

function publicMcp(row) {
  return {
    id: row.id,
    name: row.name,
    transport: row.transport,
    url: row.url || null,
    command: row.command || null,
    args: JSON.parse(row.args_json || '[]'),
    headers: JSON.parse(row.headers_json || '{}'),
    secretId: row.secret_id || null,
    enabled: Boolean(row.enabled),
    autoStart: Boolean(row.auto_start),
    status: row.status,
    tools: JSON.parse(row.tools_json || '[]'),
    lastError: row.last_error || null,
    updatedAt: row.updated_at,
  };
}

export function buildStdioDescriptor(server, {envKeys = []} = {}) {
  if (server.transport !== 'stdio') throw new Error('Stdio descriptor only applies to stdio MCP servers.');
  return {
    transport: 'stdio',
    command: server.command,
    args: server.args,
    shell: false,
    envKeys,
    protocolVersion: '2025-03-26',
  };
}

export async function upsertMcpServer(env, owner, input, existingId = null) {
  const clean = validateMcpInput(input);
  const id = existingId && ID_RE.test(existingId) ? existingId : crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO kapron_mcp_servers (owner, id, name, transport, url, command, args_json, headers_json, secret_id, enabled, auto_start, status, tools_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', '[]', ?)
     ON CONFLICT(owner, id) DO UPDATE SET
       name = excluded.name,
       transport = excluded.transport,
       url = excluded.url,
       command = excluded.command,
       args_json = excluded.args_json,
       headers_json = excluded.headers_json,
       secret_id = excluded.secret_id,
       enabled = excluded.enabled,
       auto_start = excluded.auto_start,
       updated_at = excluded.updated_at`
  ).bind(
    owner, id, clean.name, clean.transport, clean.url, clean.command,
    JSON.stringify(clean.args), JSON.stringify(clean.headers), clean.secretId,
    clean.enabled ? 1 : 0, clean.autoStart ? 1 : 0, now
  ).run();
  const row = await env.DB.prepare('SELECT * FROM kapron_mcp_servers WHERE owner = ? AND id = ?').bind(owner, id).first();
  return publicMcp(row);
}

export async function listMcpServers(env, owner) {
  const {results} = await env.DB.prepare('SELECT * FROM kapron_mcp_servers WHERE owner = ? ORDER BY updated_at DESC').bind(owner).all();
  return (results ?? []).map(publicMcp);
}

export async function deleteMcpServer(env, owner, id) {
  if (!ID_RE.test(id)) throw new Error('Invalid MCP server ID.');
  const res = await env.DB.prepare('DELETE FROM kapron_mcp_servers WHERE owner = ? AND id = ?').bind(owner, id).run();
  return {removed: res.meta.changes > 0};
}

export async function setMcpEnabled(env, owner, id, enabled) {
  if (!ID_RE.test(id)) throw new Error('Invalid MCP server ID.');
  const now = new Date().toISOString();
  await env.DB.prepare('UPDATE kapron_mcp_servers SET enabled = ?, updated_at = ? WHERE owner = ? AND id = ?')
    .bind(enabled ? 1 : 0, now, owner, id).run();
  const row = await env.DB.prepare('SELECT * FROM kapron_mcp_servers WHERE owner = ? AND id = ?').bind(owner, id).first();
  if (!row) throw new Error('MCP server not found.');
  return publicMcp(row);
}

async function rpcHeaders(env, owner, server, purpose) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...server.headers,
  };
  if (server.secretId) {
    const secret = await decryptSecretForUse(env, owner, server.secretId, {
      actor: `mcp:${server.id}`,
      purpose,
      allowedScope: 'connector',
    });
    headers.authorization = `Bearer ${secret.value}`;
  }
  return headers;
}

async function parseRpcResponse(res) {
  const contentType = res.headers?.get?.('content-type') || '';
  if (contentType.includes('text/event-stream')) {
    const raw = await res.text();
    const lines = raw.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim());
    for (let i = lines.length - 1; i >= 0; i--) {
      try { return JSON.parse(lines[i]); } catch {}
    }
    throw new Error('Empty SSE response from MCP server.');
  }
  return res.json();
}

export async function mcpRpc(env, owner, server, method, params = {}, {fetcher = fetch} = {}) {
  if (server.transport === 'stdio') {
    return {
      stdio: true,
      descriptor: buildStdioDescriptor(server),
      note: 'Stdio MCP servers execute on your local/Docker/VPS sandbox runner.',
    };
  }
  const headers = await rpcHeaders(env, owner, server, `mcp:${method}`);
  const payload = {jsonrpc: '2.0', id: crypto.randomUUID(), method, params};
  const res = await fetcher(server.url, {method: 'POST', headers, body: JSON.stringify(payload)});
  if (!res.ok) throw new Error(`MCP server returned HTTP ${res.status}.`);
  const body = await parseRpcResponse(res);
  if (body?.error) throw new Error(body.error.message || 'MCP JSON-RPC error.');
  return body?.result ?? {};
}

export async function discoverMcpTools(env, owner, id, {fetcher = fetch} = {}) {
  const row = await env.DB.prepare('SELECT * FROM kapron_mcp_servers WHERE owner = ? AND id = ?').bind(owner, id).first();
  if (!row) throw new Error('MCP server not found.');
  const server = publicMcp(row);
  const now = new Date().toISOString();

  if (server.transport === 'stdio') {
    await env.DB.prepare('UPDATE kapron_mcp_servers SET status = ?, last_error = NULL, updated_at = ? WHERE owner = ? AND id = ?')
      .bind('local-ready', now, owner, id).run();
    return {server: {...server, status: 'local-ready'}, tools: server.tools, descriptor: buildStdioDescriptor(server)};
  }

  try {
    await mcpRpc(env, owner, server, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: {name: 'kapron', version: '0.5.0'},
    }, {fetcher}).catch(() => {});
    const listed = await mcpRpc(env, owner, server, 'tools/list', {}, {fetcher});
    const tools = (Array.isArray(listed?.tools) ? listed.tools : []).slice(0, 100).map(t => ({
      name: String(t.name || '').slice(0, 120),
      description: String(t.description || '').slice(0, 400),
      inputSchema: t.inputSchema ?? {type: 'object', properties: {}},
    }));
    await env.DB.prepare('UPDATE kapron_mcp_servers SET status = ?, tools_json = ?, last_error = NULL, updated_at = ? WHERE owner = ? AND id = ?')
      .bind('connected', JSON.stringify(tools), now, owner, id).run();
    return {server: {...server, status: 'connected', tools}, tools};
  } catch (error) {
    const msg = String(error?.message || error).slice(0, 400);
    await env.DB.prepare('UPDATE kapron_mcp_servers SET status = ?, last_error = ?, updated_at = ? WHERE owner = ? AND id = ?')
      .bind('error', msg, now, owner, id).run();
    throw error;
  }
}

export async function callMcpTool(env, owner, id, toolName, args = {}, {fetcher = fetch} = {}) {
  const row = await env.DB.prepare('SELECT * FROM kapron_mcp_servers WHERE owner = ? AND id = ?').bind(owner, id).first();
  if (!row) throw new Error('MCP server not found.');
  const server = publicMcp(row);
  if (!server.enabled) throw new Error(`MCP server "${server.name}" is disabled.`);
  if (typeof toolName !== 'string' || !toolName.trim()) throw new Error('Tool name is required.');
  return mcpRpc(env, owner, server, 'tools/call', {name: toolName.trim(), arguments: args ?? {}}, {fetcher});
}
