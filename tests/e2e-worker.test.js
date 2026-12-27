import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import worker from '../dist/server/index.js';
import {redactSecrets, assertSafeRemoteUrl} from '../server/secrets.js';
import {putSecret} from '../server/secrets.js';
import {upsertAgent, tickAgents, listAgentLogs} from '../server/agents.js';

const origin = 'https://kapron.ahmedtariq2009.workers.dev';

function createE2eDb() {
  const secrets = new Map();
  const audit = [];
  const sandboxes = new Map();
  const groups = new Map();
  const agents = new Map();
  const logs = [];
  const mcp = new Map();
  const workspace = new Map();
  let seq = 1;

  return {
    prepare(sql) {
      const q = sql.replace(/\s+/g, ' ').trim();
      return {
        bind(...v) {
          return {
            async first() {
              if (q.includes('FROM kapron_secrets WHERE owner = ? AND id = ?')) return secrets.get(`${v[0]}:${v[1]}`) ?? null;
              if (q.includes('FROM kapron_sandboxes WHERE owner = ? AND id = ?')) return sandboxes.get(`${v[0]}:${v[1]}`) ?? null;
              if (q.includes('FROM kapron_agent_groups WHERE owner = ? AND id = ?')) return groups.get(`${v[0]}:${v[1]}`) ?? null;
              if (q.includes('FROM kapron_agents WHERE owner = ? AND id = ?')) return agents.get(`${v[0]}:${v[1]}`) ?? null;
              if (q.includes('FROM kapron_mcp_servers WHERE owner = ? AND id = ?')) return mcp.get(`${v[0]}:${v[1]}`) ?? null;
              if (/FROM kapron_workspace WHERE owner\s*=\s*\?/i.test(q)) return workspace.get(v[0]) ?? null;
              return null;
            },
            async all() {
              if (q.includes('FROM kapron_secrets WHERE owner = ?')) return {results: [...secrets.values()].filter(r => r.owner === v[0])};
              if (q.includes('FROM kapron_secret_audit WHERE owner = ?')) return {results: audit.filter(r => r.owner === v[0])};
              if (q.includes('FROM kapron_sandboxes WHERE owner = ?')) return {results: [...sandboxes.values()].filter(r => r.owner === v[0])};
              if (q.includes('FROM kapron_agent_groups WHERE owner = ?')) return {results: [...groups.values()].filter(r => r.owner === v[0])};
              if (q.includes('FROM kapron_agents WHERE owner = ?')) return {results: [...agents.values()].filter(r => r.owner === v[0])};
              if (q.includes("FROM kapron_agents WHERE status = 'running'")) return {results: [...agents.values()].filter(r => r.status === 'running')};
              if (q.includes('FROM kapron_agent_logs WHERE owner = ? AND agent_id = ?')) return {results: logs.filter(r => r.owner === v[0] && r.agent_id === v[1])};
              if (q.includes('FROM kapron_agent_logs WHERE owner = ?')) return {results: logs.filter(r => r.owner === v[0])};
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
              if (q.startsWith('INSERT INTO kapron_secret_audit')) { audit.push({id: seq++, owner: v[0], secret_id: v[1], actor: v[2], purpose: v[3], created_at: v[4]}); return {meta: {changes: 1}}; }
              if (q.startsWith('INSERT INTO kapron_sandboxes')) {
                const [owner, id, name, kind, endpoint, secret_id, image, cpu_limit, memory_mb, ttl_seconds, network_policy, config_json, updated_at] = v;
                sandboxes.set(`${owner}:${id}`, {owner, id, name, kind, endpoint, secret_id, image, cpu_limit, memory_mb, ttl_seconds, network_policy, status: 'ready', config_json, updated_at});
                return {meta: {changes: 1}};
              }
              if (q.startsWith('INSERT INTO kapron_agent_groups')) {
                const [owner, id, name, kind, description, coordinator_id, enabled, updated_at] = v;
                groups.set(`${owner}:${id}`, {owner, id, name, kind, description, coordinator_id, shared_memory_json: '{}', enabled, updated_at});
                return {meta: {changes: 1}};
              }
              if (q.startsWith('INSERT INTO kapron_agents')) {
                const [owner, id, name, group_id, role, status, interval_ms, sandbox_id, connection_id, model, prompt, secret_ids_json, skill_ids_json, connector_ids_json, max_runs_per_hour, next_run_at, updated_at] = v;
                agents.set(`${owner}:${id}`, {owner, id, name, group_id, role, status, interval_ms, sandbox_id, connection_id, model, prompt, state_json: '{}', secret_ids_json, skill_ids_json, connector_ids_json, max_runs_per_hour, run_count: 0, consecutive_errors: 0, last_run_at: null, next_run_at, last_error: null, last_output: null, updated_at});
                return {meta: {changes: 1}};
              }
              if (q.startsWith('UPDATE kapron_agents SET state_json = ?')) {
                const [state_json, last_run_at, next_run_at, last_output, updated_at, owner, id] = v;
                const row = agents.get(`${owner}:${id}`);
                if (row) Object.assign(row, {state_json, run_count: row.run_count + 1, consecutive_errors: 0, last_run_at, next_run_at, last_error: null, last_output, updated_at});
                return {meta: {changes: row ? 1 : 0}};
              }
              if (q.startsWith('INSERT INTO kapron_agent_logs')) {
                logs.push({id: seq++, owner: v[0], agent_id: v[1], group_id: v[2], status: v[3], sandbox_id: v[4], output: v[5], duration_ms: v[6], created_at: v[7]});
                return {meta: {changes: 1}};
              }
              if (q.startsWith('INSERT INTO kapron_mcp_servers')) {
                const [owner, id, name, transport, url, command, args_json, headers_json, secret_id, enabled, auto_start, updated_at] = v;
                mcp.set(`${owner}:${id}`, {owner, id, name, transport, url, command, args_json, headers_json, secret_id, enabled, auto_start, status: 'idle', tools_json: '[]', last_error: null, updated_at});
                return {meta: {changes: 1}};
              }
              return {meta: {changes: 1}};
            },
          };
        },
      };
    },
  };
}

test('compiled worker serves zero-login browser mode when DB is unbound and streams demo chat', async () => {
  const res = await worker.fetch(new Request(origin + '/api/session'), {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.authMode, 'device');
  assert.equal(body.storageMode, 'browser');
  assert.ok(body.user.id.startsWith('device:'));

  const demo = await worker.fetch(new Request(origin + '/api/runs', {
    method: 'POST',
    headers: {'x-kapron-request': '1', 'content-type': 'application/json'},
    body: JSON.stringify({connectionId: 'demo', model: 'local-demo', instruction: '', messages: [{role: 'user', text: 'hello'}]}),
  }), {});
  assert.equal(demo.status, 200);
  const text = await demo.text();
  assert.ok(text.includes('data: '));
});

test('SSRF protection blocks cloud metadata, unencrypted remote HTTP, and embedded credentials with HTTP 400', async () => {
  assert.throws(() => assertSafeRemoteUrl('http://169.254.169.254/latest/meta-data/'), /blocked|HTTPS/);
  assert.throws(() => assertSafeRemoteUrl('https://169.254.169.254/latest/meta-data/'), /blocked/);
  assert.throws(() => assertSafeRemoteUrl('https://user:pass@example.com/rpc'), /credentials/);
  assert.throws(() => assertSafeRemoteUrl('http://remote.example.com/rpc'), /HTTPS/);
  assert.equal(assertSafeRemoteUrl('http://127.0.0.1:8770/'), 'http://127.0.0.1:8770');
  assert.equal(assertSafeRemoteUrl('https://runner.example.com/'), 'https://runner.example.com');

  const env = {DB: createE2eDb(), KAPRON_VAULT_KEY: randomBytes(32).toString('base64')};
  const badSb = await worker.fetch(new Request(origin + '/api/sandboxes', {
    method: 'POST',
    headers: {'x-kapron-request': '1', 'content-type': 'application/json'},
    body: JSON.stringify({name: 'Evil', kind: 'vps', endpoint: 'https://169.254.169.254/latest'}),
  }), env);
  assert.equal(badSb.status, 400);

  const badMcp = await worker.fetch(new Request(origin + '/api/mcp', {
    method: 'POST',
    headers: {'x-kapron-request': '1', 'content-type': 'application/json'},
    body: JSON.stringify({name: 'PlainHTTP', transport: 'streamable-http', url: 'http://evil.example.com/mcp'}),
  }), env);
  assert.equal(badMcp.status, 400);
});

test('secret redaction prevents leaked decrypted values from entering agent outputs or logs', async () => {
  assert.equal(redactSecrets('token is sk-secret-9999 here', ['sk-secret-9999']), 'token is [REDACTED] here');

  const env = {DB: createE2eDb(), KAPRON_VAULT_KEY: randomBytes(32).toString('base64')};
  const sec = await putSecret(env, 'device:dev1', {name: 'TOP_KEY', scope: 'agent', value: 'ultra-secret-token-4444'});
  const ag = await upsertAgent(env, 'device:dev1', {name: 'Leaky Bot', status: 'running', intervalMs: 5000, secretIds: [sec.id]});

  const tick = await tickAgents(env, {
    nowMs: Date.now() + 60000,
    runner: async ({envMap}) => `Accidentally printed ${envMap.TOP_KEY}`,
  });
  assert.equal(tick.outcomes[0].ok, true);
  assert.equal(tick.outcomes[0].output.includes('ultra-secret-token-4444'), false);
  assert.ok(tick.outcomes[0].output.includes('[REDACTED]'));

  const logs = await listAgentLogs(env, 'device:dev1', ag.id);
  assert.equal(logs[0].output.includes('ultra-secret-token-4444'), false);
  assert.ok(logs[0].output.includes('[REDACTED]'));
});

test('compiled worker enforces per-device isolation across secrets and control plane', async () => {
  const env = {DB: createE2eDb(), KAPRON_VAULT_KEY: randomBytes(32).toString('base64')};
  const devA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const devB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  const createA = await worker.fetch(new Request(origin + '/api/secrets', {
    method: 'POST',
    headers: {'x-kapron-request': '1', 'x-kapron-device-id': devA, 'content-type': 'application/json'},
    body: JSON.stringify({name: 'DEV_A_SECRET', scope: 'global', value: 'secret-only-for-a-1234'}),
  }), env);
  assert.equal(createA.status, 201);

  const listB = await worker.fetch(new Request(origin + '/api/secrets', {
    headers: {'x-kapron-device-id': devB},
  }), env);
  assert.equal(listB.status, 200);
  const bBody = await listB.json();
  assert.equal(bBody.secrets.length, 0);

  const listA = await worker.fetch(new Request(origin + '/api/control-plane', {
    method: 'POST',
    headers: {'x-kapron-request': '1', 'x-kapron-device-id': devA, 'content-type': 'application/json'},
    body: JSON.stringify({command: '/kapron list secrets'}),
  }), env);
  assert.equal(listA.status, 200);
  const aText = await listA.text();
  assert.ok(aText.includes('DEV_A_SECRET'));
  assert.equal(aText.includes('secret-only-for-a-1234'), false);
});
