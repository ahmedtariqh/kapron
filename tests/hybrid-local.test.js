import test from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
globalThis.crypto ??= webcrypto;

import {authConfig, deviceOwner} from '../server/auth.js';
import {handleLocalApi} from '../src/local-store.js';

test('authConfig defaults to zero-login device mode when Supabase is unconfigured and preserves email/sites modes', () => {
  assert.deepEqual(authConfig({}), {mode: 'device', ready: true, google: false});
  assert.deepEqual(authConfig({LOCAL_USER: true}), {mode: 'local', ready: true, google: false});
  assert.deepEqual(authConfig({KAPRON_REQUIRE_AUTH: '1'}), {mode: 'sites', ready: false, google: false});
  assert.deepEqual(authConfig({KAPRON_TRUST_SITES_IDENTITY: '1'}), {mode: 'sites', ready: true, google: false});
  assert.deepEqual(
    authConfig({SUPABASE_URL: 'https://test.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_123'}),
    {mode: 'email', ready: true, google: false}
  );
});

test('deviceOwner isolates devices, prefers x-kapron-device-id header, and issues HttpOnly Secure cookie', () => {
  const first = deviceOwner(new Request('https://kapron.ahmedtariq2009.workers.dev/api/session'));
  assert.ok(first.owner.id.startsWith('device:'));
  assert.equal(first.owner.local, true);
  assert.ok(first.setCookie.includes('kapron-device=' + first.owner.deviceId));
  assert.ok(first.setCookie.includes('HttpOnly'));
  assert.ok(first.setCookie.includes('Secure'));

  const fixedId = '11111111-2222-4333-8444-555555555555';
  const viaHeader = deviceOwner(new Request('https://kapron.ahmedtariq2009.workers.dev/api/session', {
    headers: {'x-kapron-device-id': fixedId},
  }));
  assert.equal(viaHeader.owner.id, 'device:' + fixedId);
  assert.ok(viaHeader.setCookie.includes('kapron-device=' + fixedId));

  const viaCookie = deviceOwner(new Request('https://kapron.ahmedtariq2009.workers.dev/api/session', {
    headers: {cookie: 'kapron-device=' + fixedId},
  }));
  assert.equal(viaCookie.owner.id, 'device:' + fixedId);
  assert.equal(viaCookie.setCookie, null);
});

test('handleLocalApi provides full browser-local session and workspace fallback when offline or DB-less', async () => {
  const session = await handleLocalApi('session', {method: 'GET'});
  assert.equal(session.authMode, 'device');
  assert.equal(session.storageMode, 'browser');
  assert.ok(session.user.id.startsWith('device:'));

  const ws = await handleLocalApi('workspace', {method: 'GET'});
  assert.equal(ws.revision, 0);
  assert.ok(Array.isArray(ws.state.chats));

  const probe = await handleLocalApi('sandboxes/test-1/probe', {method: 'POST'});
  assert.equal(probe.ok, true);
  assert.equal(probe.mode, 'local-browser');
});
