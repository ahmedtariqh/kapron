import {seal, unseal} from './vault.js';

export const SECRET_SCOPES = ['global', 'agent', 'group', 'connector', 'sandbox', 'workflow'];
const ID_RE = /^[a-zA-Z0-9-]{1,80}$/;
const NAME_RE = /^[A-Za-z0-9_.-]{1,80}$/;

function secretContext(owner, id, scope, scopeId) {
  return JSON.stringify(['secret-v1', owner, id, scope, scopeId || '']);
}

export function maskSecret(value) {
  const raw = String(value ?? '').trim();
  if (raw.length <= 8) return '••••';
  return raw.slice(0, 3) + '…' + raw.slice(-4);
}

export function validateSecretInput(input, {requireValue = true} = {}) {
  if (!input || typeof input !== 'object') throw new Error('Invalid secret payload.');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!NAME_RE.test(name)) throw new Error('Secret name must use letters, numbers, _, ., or - (1-80 chars).');
  const scope = input.scope ?? 'global';
  if (!SECRET_SCOPES.includes(scope)) throw new Error('Unsupported secret scope.');
  const scopeId = typeof input.scopeId === 'string' ? input.scopeId.trim() : '';
  if (scope !== 'global' && scopeId && !ID_RE.test(scopeId)) throw new Error('Invalid scope ID.');
  const description = typeof input.description === 'string' ? input.description.trim().slice(0, 280) : '';
  const expiresAt = input.expiresAt ? new Date(input.expiresAt).toISOString() : null;
  if (input.expiresAt && Number.isNaN(Date.parse(input.expiresAt))) throw new Error('Invalid expiry date.');
  const value = typeof input.value === 'string' ? input.value.trim() : '';
  if (requireValue && (!value || value.length > 8000)) throw new Error('Secret value must be between 1 and 8,000 characters.');
  return {name, scope, scopeId, description, expiresAt, value};
}

function publicSecret(row) {
  return {
    id: row.id,
    name: row.name,
    scope: row.scope,
    scopeId: row.scope_id || null,
    description: row.description || '',
    masked: row.masked,
    expiresAt: row.expires_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at || null,
    useCount: row.use_count ?? 0,
    expired: Boolean(row.expires_at && Date.parse(row.expires_at) <= Date.now()),
  };
}

async function audit(env, owner, secretId, actor, purpose) {
  await env.DB.prepare(
    'INSERT INTO kapron_secret_audit (owner, secret_id, actor, purpose, created_at) VALUES (?, ?, ?, ?, ?)'
  ).bind(owner, secretId, String(actor || 'system').slice(0, 120), String(purpose || 'use').slice(0, 200), new Date().toISOString()).run();
}

export async function putSecret(env, owner, input, existingId = null) {
  if (!env.KAPRON_VAULT_KEY) throw new Error('Server vault key is not configured.');
  const clean = validateSecretInput(input, {requireValue: true});
  const id = existingId && ID_RE.test(existingId) ? existingId : crypto.randomUUID();
  const now = new Date().toISOString();
  const sealed = await seal(env.KAPRON_VAULT_KEY, clean.value, secretContext(owner, id, clean.scope, clean.scopeId));
  const masked = maskSecret(clean.value);

  await env.DB.prepare(
    `INSERT INTO kapron_secrets (owner, id, name, scope, scope_id, description, masked, sealed, expires_at, created_at, updated_at, use_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT(owner, id) DO UPDATE SET
       name = excluded.name,
       scope = excluded.scope,
       scope_id = excluded.scope_id,
       description = excluded.description,
       masked = excluded.masked,
       sealed = excluded.sealed,
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at`
  ).bind(owner, id, clean.name, clean.scope, clean.scopeId, clean.description, masked, sealed, clean.expiresAt, now, now).run();

  await audit(env, owner, id, existingId ? 'owner:rotate' : 'owner:create', clean.scope + (clean.scopeId ? ':' + clean.scopeId : ''));
  const row = await env.DB.prepare('SELECT * FROM kapron_secrets WHERE owner = ? AND id = ?').bind(owner, id).first();
  return publicSecret(row);
}

export async function listSecrets(env, owner, {scope, scopeId} = {}) {
  const {results} = await env.DB.prepare('SELECT * FROM kapron_secrets WHERE owner = ? ORDER BY updated_at DESC').bind(owner).all();
  return (results ?? [])
    .filter(row => (!scope || row.scope === scope) && (!scopeId || row.scope_id === scopeId))
    .map(publicSecret);
}

export async function deleteSecret(env, owner, id) {
  if (!ID_RE.test(id)) throw new Error('Invalid secret ID.');
  const res = await env.DB.prepare('DELETE FROM kapron_secrets WHERE owner = ? AND id = ?').bind(owner, id).run();
  if (res.meta.changes) await audit(env, owner, id, 'owner:delete', 'removed');
  return {removed: res.meta.changes > 0};
}

export async function getSecretAudit(env, owner, secretId = null, limit = 50) {
  const bounded = Math.max(1, Math.min(200, Number(limit) || 50));
  const {results} = secretId
    ? await env.DB.prepare('SELECT * FROM kapron_secret_audit WHERE owner = ? AND secret_id = ? ORDER BY id DESC LIMIT ?').bind(owner, secretId, bounded).all()
    : await env.DB.prepare('SELECT * FROM kapron_secret_audit WHERE owner = ? ORDER BY id DESC LIMIT ?').bind(owner, bounded).all();
  return results ?? [];
}

/**
 * Just-in-time decryption ONLY for trusted server-side runtime paths.
 * Never expose return values to chat responses or list endpoints.
 */
export async function decryptSecretForUse(env, owner, id, {actor = 'runtime', purpose = 'execution', allowedScope = null} = {}) {
  if (!env.KAPRON_VAULT_KEY) throw new Error('Server vault key is not configured.');
  if (!ID_RE.test(id)) throw new Error('Invalid secret ID.');
  const row = await env.DB.prepare('SELECT * FROM kapron_secrets WHERE owner = ? AND id = ?').bind(owner, id).first();
  if (!row) throw new Error('Secret not found.');
  if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
    throw new Error(`Secret "${row.name}" has expired. Rotate it in the Secrets Vault.`);
  }
  if (allowedScope && row.scope !== 'global' && row.scope !== allowedScope) {
    throw new Error(`Secret "${row.name}" is scoped to ${row.scope} and cannot be used by ${allowedScope}.`);
  }
  const plaintext = await unseal(env.KAPRON_VAULT_KEY, row.sealed, secretContext(owner, row.id, row.scope, row.scope_id));
  const now = new Date().toISOString();
  await env.DB.prepare('UPDATE kapron_secrets SET last_used_at = ?, use_count = use_count + 1 WHERE owner = ? AND id = ?')
    .bind(now, owner, id).run();
  await audit(env, owner, id, actor, purpose);
  return {name: row.name, value: plaintext, scope: row.scope, scopeId: row.scope_id || null};
}

/**
 * Scrubs any decrypted secret values from strings before logging or returning to UI.
 */
export function redactSecrets(text, values = []) {
  let out = String(text ?? '');
  for (const val of values) {
    if (typeof val === 'string' && val.length >= 4) {
      out = out.split(val).join('[REDACTED]');
    }
  }
  return out;
}

/**
 * Validates outbound remote URLs to prevent SSRF against cloud metadata services,
 * embedded credentials, or unencrypted non-loopback HTTP endpoints.
 */
export function assertSafeRemoteUrl(raw, label = 'Endpoint URL') {
  let parsed;
  try { parsed = new URL(String(raw || '').trim()); }
  catch { throw Object.assign(new Error(`${label} is not a valid URL.`), {status: 400}); }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error(`${label} must not embed credentials.`), {status: 400});
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw Object.assign(new Error(`${label} must use HTTPS (HTTP is only allowed for loopback).`), {status: 400});
  }
  const blocked = [
    '169.254.169.254', 'metadata.google.internal', 'metadata.azure.com',
    '100.100.100.200', '0.0.0.0', '::', '[::]',
  ];
  if (blocked.includes(host) || host.startsWith('169.254.')) {
    throw Object.assign(new Error(`${label} targets a blocked metadata or unspecified address.`), {status: 400});
  }
  return parsed.toString().replace(/\/+$/, '');
}
