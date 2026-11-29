import test from 'node:test';
import assert from 'node:assert/strict';
import { getAuthMode, isAddressAllowed, isUuid, parseOpenLanCidrs } from './accessMode.ts';

const directAccessEnv: NodeJS.ProcessEnv = {
  AUTH_MODE: 'disabled',
  APP_ACCESS_MODE: 'OPEN_LAN',
  OPEN_LAN_CIDRS: '192.168.10.0/24,fd12:3456:789a::/48',
  BUSINESS_ID: '11111111-1111-4111-8111-111111111111',
  BRANCH_ID: '22222222-2222-4222-8222-222222222222',
  EDGE_NODE_ID: '33333333-3333-4333-8333-333333333333',
  EDGE_SYNC_SECRET: 'edge-secret-with-at-least-thirty-two-characters',
};

test('OPEN_LAN allows only configured private IPv4 and IPv6 addresses', () => {
  const networks = parseOpenLanCidrs(directAccessEnv.OPEN_LAN_CIDRS);
  assert.equal(isAddressAllowed('192.168.10.44', networks), true);
  assert.equal(isAddressAllowed('192.168.11.44', networks), false);
  assert.equal(isAddressAllowed('fd12:3456:789a::5', networks), true);
  assert.equal(isAddressAllowed('2001:4860:4860::8888', networks), false);
});

test('OPEN_LAN rejects public and unrestricted network ranges', () => {
  assert.throws(() => parseOpenLanCidrs('8.8.8.0/24'), /jaringan privat/);
  assert.throws(() => parseOpenLanCidrs('0.0.0.0/0'), /jaringan privat/);
  assert.throws(() => parseOpenLanCidrs('fd12::/0'), /jaringan privat/);
});

test('disabled authentication requires private Edge configuration and is forbidden on Vercel', () => {
  assert.equal(getAuthMode({}), 'enabled');
  assert.equal(getAuthMode(directAccessEnv), 'disabled');
  assert.throws(() => getAuthMode({ ...directAccessEnv, OPEN_LAN_CIDRS: '' }), /OPEN_LAN_CIDRS/);
  assert.throws(() => getAuthMode({ ...directAccessEnv, APP_ACCESS_MODE: 'PUBLIC' }), /OPEN_LAN/);
  assert.throws(() => getAuthMode({ ...directAccessEnv, VERCEL: '1' }), /tidak diizinkan pada Vercel/);
  assert.throws(() => getAuthMode({ ...directAccessEnv, EDGE_SYNC_SECRET: 'short' }), /minimal 32 karakter/);
});

test('device and branch identifiers must be UUIDs', () => {
  assert.equal(isUuid(directAccessEnv.BUSINESS_ID), true);
  assert.equal(isUuid('not-a-uuid'), false);
});
