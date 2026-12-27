import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes, webcrypto} from 'node:crypto';
globalThis.crypto ??= webcrypto;

import {putSecret} from '../server/secrets.js';
import {upsertMcpServer, listMcpServers, discoverMcpTools, callMcpTool, setMcpEnabled, deleteMcpServer, buildStdioDescriptor} from '../server/mcp.js';
import {splitReasoning, extractReasoning} from '../server/reasoning.js';
import {executeControlCommand} from '../server/control-plane.js';

function createMcpEnv() {
  const secrets = new Map();
  const audit = [];
  const mcp = new Map();
  const DB = {
    prepare(sql) {
      const q = sql.replace(/\s+/g, ' ').trim();
      return {
        bind(...v) {
          return {
            async first() {
              if (q.includes('FROM kapron_secrets WHERE owner = ? AND id = ?')) return secrets.get(`${v[0]}:${v[1]}`) ?? null;
              if (q.includes('FROM kapron_mcp_servers WHERE owner = ? AND id = ?')) return mcp.get(`${v[0]}:${v[1]}`) ?? null;
              return null;
            },
            async all() {
              if (q.includes('FROM kapron_mcp_servers WHERE owner = ?')) return {results: [...mcp.values()].filter(r => r.owner === v[0])};
              return {results: []};
            },
            async run() {
              if (q.startsWith('INSERT INTO kapron_secrets')) {
                const [owner, id, name, scope, scope_id, description, masked, sealed, expires_at, created_at, updated_at] = v;
                secrets.set(`${owner}:${id}`, {owner, id, name, scope, scope_id, description, masked, sealed, expires_at, created_at, updated_at, last_used_at: null, use_count: 0});
                return {meta: {changes: 1}};
              }
              if (q.startsWith('UPDATE kapron_secrets SET last_used_at')) {
                const row = secrets.get(`${v[1]}:${v[2]}`);
                if (row) { row.last_used_at = v[0]; row.use_count += 1; }
                return {meta: {changes: row ? 1 : 0}};
              }
              if (q.startsWith('INSERT INTO kapron_secret_audit')) {
                audit.push(v);
                return {meta: {changes: 1}};
              }
              if (q.startsWith('INSERT INTO kapron_mcp_servers')) {
                const [owner, id, name, transport, url, command, args_json, headers_json, secret_id, enabled, auto_start, updated_at] = v;
                mcp.set(`${owner}:${id}`, {owner, id, name, transport, url, command, args_json, headers_json, secret_id, enabled, auto_start, status: 'idle', tools_json: '[]', last_error: null, updated_at});
                return {meta: {changes: 1}};
              }
              if (q.startsWith('UPDATE kapron_mcp_servers SET enabled = ?')) {
                const row = mcp.get(`${v[2]}:${v[3]}`);
                if (row) { row.enabled = v[0]; row.updated_at = v[1]; }
                return {meta: {changes: row ? 1 : 0}};
              }
              if (q.startsWith('UPDATE kapron_mcp_servers SET status = ?, tools_json = ?')) {
                const row = mcp.get(`${v[3]}:${v[4]}`);
                if (row) { row.status = v[0]; row.tools_json = v[1]; row.last_error = null; row.updated_at = v[2]; }
                return {meta: {changes: row ? 1 : 0}};
              }
              if (q.startsWith('UPDATE kapron_mcp_servers SET status = ?, last_error = NULL')) {
                const row = mcp.get(`${v[2]}:${v[3]}`);
                if (row) { row.status = v[0]; row.last_error = null; row.updated_at = v[1]; }
                return {meta: {changes: row ? 1 : 0}};
              }
              if (q.startsWith('UPDATE kapron_mcp_servers SET status = ?, last_error = ?')) {
                const row = mcp.get(`${v[3]}:${v[4]}`);
                if (row) { row.status = v[0]; row.last_error = v[1]; row.updated_at = v[2]; }
                return {meta: {changes: row ? 1 : 0}};
              }
              if (q.startsWith('DELETE FROM kapron_mcp_servers')) {
                return {meta: {changes: mcp.delete(`${v[0]}:${v[1]}`) ? 1 : 0}};
              }
              return {meta: {changes: 0}};
            },
          };
        },
      };
    },
  };
  return {DB, KAPRON_VAULT_KEY: randomBytes(32).toString('base64')};
}

test('MCP client discovers tools via Streamable HTTP + SSE with JIT secret auth and builds safe stdio descriptors', async () => {
  const env = createMcpEnv();
  const sec = await putSecret(env, 'alice', {name: 'MCP_API_KEY', scope: 'connector', value: 'mcp-secret-token-777'});

  const httpServer = await upsertMcpServer(env, 'alice', {
    name: 'Fetch MCP',
    transport: 'streamable-http',
    url: 'https://mcp.example.com/rpc',
    secretId: sec.id,
  });

  const seenAuth = [];
  const fakeFetch = async (_url, init) => {
    seenAuth.push(init.headers.authorization);
    const req = JSON.parse(init.body);
    if (req.method === 'initialize') {
      return {ok: true, headers: new Headers({'content-type': 'application/json'}), json: async () => ({jsonrpc: '2.0', id: req.id, result: {protocolVersion: '2025-03-26'}})};
    }
    if (req.method === 'tools/list') {
      return {
        ok: true,
        headers: new Headers({'content-type': 'text/event-stream'}),
        text: async () => 'event: message\ndata: ' + JSON.stringify({jsonrpc: '2.0', id: req.id, result: {tools: [{name: 'fetch_url', description: 'Fetch a page'}]}}),
      };
    }
    if (req.method === 'tools/call') {
      return {ok: true, headers: new Headers({'content-type': 'application/json'}), json: async () => ({jsonrpc: '2.0', id: req.id, result: {content: [{type: 'text', text: 'Fetched ' + req.params.arguments.url}]}})};
    }
    return {ok: false, status: 404};
  };

  const discovered = await discoverMcpTools(env, 'alice', httpServer.id, {fetcher: fakeFetch});
  assert.equal(discovered.tools.length, 1);
  assert.equal(discovered.tools[0].name, 'fetch_url');
  assert.ok(seenAuth.every(a => a === 'Bearer mcp-secret-token-777'));

  const result = await callMcpTool(env, 'alice', httpServer.id, 'fetch_url', {url: 'https://example.com'}, {fetcher: fakeFetch});
  assert.equal(result.content[0].text, 'Fetched https://example.com');

  await setMcpEnabled(env, 'alice', httpServer.id, false);
  await assert.rejects(() => callMcpTool(env, 'alice', httpServer.id, 'fetch_url', {}, {fetcher: fakeFetch}), /disabled/);

  const stdioServer = await upsertMcpServer(env, 'alice', {
    name: 'Local Git MCP',
    transport: 'stdio',
    command: 'npx',
    args: ['@modelcontextprotocol/server-git'],
  });
  const desc = buildStdioDescriptor(stdioServer);
  assert.equal(desc.shell, false);
  assert.equal(desc.command, 'npx');
  assert.equal((await listMcpServers(env, 'alice')).length, 2);

  // Control plane can list and delete MCP servers
  const listed = await executeControlCommand(env, 'alice', 'list mcp');
  assert.equal(listed.data.length, 2);
  const del = await executeControlCommand(env, 'alice', '/kapron delete mcp Local Git MCP', {confirmed: true});
  assert.ok(del.summary.includes('Deleted MCP server'));
  assert.deepEqual(await deleteMcpServer(env, 'alice', httpServer.id), {removed: true});
});

test('reasoning parser splits complete and streaming <think> blocks and extracts multi-provider deltas', () => {
  const closed = splitReasoning('<think>Step 1: verify\nStep 2: solve</think>\n\nThe answer is 42.');
  assert.equal(closed.reasoning, 'Step 1: verify\nStep 2: solve');
  assert.equal(closed.answer, 'The answer is 42.');
  assert.equal(closed.thinkingInProgress, false);

  const streaming = splitReasoning('<think>Still reasoning about the edge case');
  assert.equal(streaming.reasoning, 'Still reasoning about the edge case');
  assert.equal(streaming.answer, '');
  assert.equal(streaming.thinkingInProgress, true);

  const claudeTag = splitReasoning('<thinking>Checking constraints</thinking>Done.');
  assert.equal(claudeTag.reasoning, 'Checking constraints');
  assert.equal(claudeTag.answer, 'Done.');

  assert.equal(extractReasoning('openrouter', {choices: [{delta: {reasoning_content: 'r1'}}]}), 'r1');
  assert.equal(extractReasoning('gemini', {candidates: [{content: {parts: [{thought: true, text: 'gem-thought'}, {text: 'visible'}]}}]}), 'gem-thought');
  assert.equal(extractReasoning('custom', {delta: {thinking: 'claude-thought'}}), 'claude-thought');
});
