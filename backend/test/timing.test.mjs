import test from 'node:test';
import assert from 'node:assert/strict';
import { callKind, installFetchTiming, measure, serverTiming, summarize } from '../lib/timing.js';

test('바깥 호출은 종류 이름만 남기고 주소의 토큰과 ID는 남기지 않는다', () => {
  const base = 'https://abcdefghijklmnopqrst.supabase.co';
  assert.equal(callKind(`${base}/auth/v1/user`), 'auth');
  assert.equal(callKind(`${base}/rest/v1/rpc/list_my_garments`), 'rpc.list_my_garments');
  assert.equal(callKind(`${base}/rest/v1/garments?id=eq.1`), 'rest');
  assert.equal(callKind(`${base}/storage/v1/object/sign/closet-private?token=secret`), 'storage');
  assert.equal(callKind('https://team--app.us-east.modal.run/v1/analyze'), 'ai');
  assert.equal(callKind('https://example.com/x'), 'other');
  assert.equal(callKind('not a url'), 'other');
});

test('같은 종류는 횟수와 합계로 묶고 Server-Timing 형식으로 만든다', () => {
  const calls = summarize([{ kind: 'auth', ms: 40.4 }, { kind: 'storage', ms: 100 }, { kind: 'auth', ms: 30 }]);
  assert.deepEqual(calls, [{ kind: 'storage', count: 1, ms: 100 }, { kind: 'auth', count: 2, ms: 70 }]);
  assert.equal(serverTiming({ totalMs: 250.6, cold: true, calls }),
    'total;dur=251, storage;dur=100;desc=1, auth;dur=70;desc=2, cold;desc=1');
});

test('요청 안의 fetch만 모아 헤더와 로그 한 줄로 남긴다', async () => {
  const target = { fetch: async () => ({ ok: true }) };
  installFetchTiming(target);
  await target.fetch('https://abcdefghijklmnopqrst.supabase.co/auth/v1/user'); // 요청 밖: 기록하지 않는다
  const headers = {}; const logs = [];
  const res = { statusCode: 200, headersSent: false, setHeader(k, v) { headers[k] = v; }, end() { this.headersSent = true; } };
  await measure('v1/garments', res, async () => {
    await target.fetch('https://abcdefghijklmnopqrst.supabase.co/auth/v1/user');
    await target.fetch('https://abcdefghijklmnopqrst.supabase.co/rest/v1/rpc/list_my_garments');
    res.end();
  }, { log: line => logs.push(JSON.parse(line)) });
  assert.match(headers['Server-Timing'], /^total;dur=\d+, /);
  assert.match(headers['Server-Timing'], /auth;dur=\d+;desc=1/);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].event, 'request_timing'); assert.equal(logs[0].route, 'v1/garments');
  assert.deepEqual(logs[0].calls.map(c => [c.kind, c.count]).sort(), [['auth', 1], ['rpc.list_my_garments', 1]]);
  assert.equal(JSON.stringify(logs).includes('supabase.co'), false);
});
