import test from 'node:test';
import assert from 'node:assert/strict';
import { callKind, installFetchTiming, measure, serverTiming, summarize, wallTime } from '../lib/timing.js';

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

test('동시에 한 호출은 겹친 구간을 한 번만 세어 실제 경과 시간을 남기고 합계도 함께 남긴다', () => {
  assert.equal(wallTime([]), 0);
  assert.equal(wallTime([{ start: 0, end: 100 }, { start: 0, end: 100 }]), 100);
  assert.equal(wallTime([{ start: 0, end: 100 }, { start: 50, end: 150 }, { start: 200, end: 230 }]), 180);
  const spans = [{ kind: 'storage', start: 0, end: 100 }, { kind: 'storage', start: 0, end: 120 },
    { kind: 'auth', start: 130, end: 170 }, { kind: 'auth', start: 180, end: 210 }];
  const summary = summarize(spans, 300);
  assert.deepEqual(summary.calls, [{ kind: 'storage', count: 2, wall_ms: 120, sum_ms: 220 }, { kind: 'auth', count: 2, wall_ms: 70, sum_ms: 70 }]);
  assert.equal(summary.external_wall_ms, 190); assert.equal(summary.own_ms, 110);
  assert.equal(serverTiming({ totalMs: 300.4, cold: true, ...summary }),
    'total;dur=300, external;dur=190, own;dur=110, storage;dur=120;desc="2x sum 220", auth;dur=70;desc="2x sum 70", cold;desc=1');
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
  assert.match(headers['Server-Timing'], /auth;dur=\d+;desc="1x sum \d+"/);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].event, 'request_timing'); assert.equal(logs[0].route, 'v1/garments');
  assert.ok(Number.isInteger(logs[0].external_wall_ms) && Number.isInteger(logs[0].own_ms));
  assert.deepEqual(logs[0].calls.map(c => [c.kind, c.count]).sort(), [['auth', 1], ['rpc.list_my_garments', 1]]);
  assert.equal(JSON.stringify(logs).includes('supabase.co'), false);
});
