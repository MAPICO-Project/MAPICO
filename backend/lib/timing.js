// 요청별 처리 시간 측정(2026-12-14). 어느 구간이 느린지 운영에서 보려고 둔다.
// 요청 하나 안에서 나간 fetch를 종류별로 모아 Server-Timing 헤더와 로그 한 줄로 남긴다.
// 주소의 쿼리(토큰)·키·본문은 남기지 않는다. 종류 이름과 RPC 이름, 걸린 시간만 남긴다.
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage();
const startedAt = Date.now();
let served = 0;

// 바깥 호출의 종류. Supabase는 인증·RPC·표·Storage로 나누고, 그 밖은 AI와 기타로 나눈다.
export function callKind(url) {
  let parsed;
  try { parsed = new URL(String(url)); } catch { return 'other'; }
  const path = parsed.pathname;
  if (parsed.hostname.endsWith('.supabase.co')) {
    if (path.startsWith('/auth/')) return 'auth';
    const rpc = path.match(/^\/rest\/v1\/rpc\/([a-z0-9_]{1,63})$/);
    if (rpc) return `rpc.${rpc[1]}`;
    if (path.startsWith('/rest/')) return 'rest';
    if (path.startsWith('/storage/')) return 'storage';
    return 'supabase';
  }
  if (parsed.hostname.endsWith('.modal.run')) return 'ai';
  return 'other';
}

let installed = false;
// 전역 fetch를 한 번 감싼다. 측정 중인 요청 밖에서 부른 fetch는 그대로 지나간다.
export function installFetchTiming(target = globalThis) {
  if (installed || typeof target.fetch !== 'function') return;
  const original = target.fetch.bind(target);
  target.fetch = async function timedFetch(input, init) {
    const spans = store.getStore();
    if (!spans) return original(input, init);
    const start = performance.now();
    try { return await original(input, init); } finally {
      spans.push({ kind: callKind(input instanceof Request ? input.url : input), start, end: performance.now() });
    }
  };
  installed = true;
}

// 겹치는 구간을 한 번만 센 실제 경과 시간. 호출을 동시에 하면 합계(sum)보다 작다.
// 예: 100ms 호출 두 개를 동시에 하면 sum 200ms, wall 100ms.
export function wallTime(spans) {
  if (!spans.length) return 0;
  const [first, ...rest] = [...spans].sort((a, b) => a.start - b.start);
  let total = 0; let open = first.start; let close = first.end;
  for (const { start, end } of rest) {
    if (start > close) { total += close - open; open = start; close = end; } else close = Math.max(close, end);
  }
  return total + close - open;
}

// 같은 종류는 횟수, 실제 경과 시간(wall_ms), 합계(sum_ms)로 묶는다.
// external_wall_ms: 모든 바깥 호출의 실제 경과 시간. own_ms: 전체에서 그 시간을 뺀 백엔드 자체 처리 시간.
export function summarize(spans, totalMs = 0) {
  const groups = new Map();
  for (const span of spans) {
    const group = groups.get(span.kind) ?? { kind: span.kind, spans: [] };
    group.spans.push(span); groups.set(span.kind, group);
  }
  const calls = [...groups.values()].map(g => ({ kind: g.kind, count: g.spans.length, wall_ms: Math.round(wallTime(g.spans)),
    sum_ms: Math.round(g.spans.reduce((sum, s) => sum + s.end - s.start, 0)) })).sort((a, b) => b.wall_ms - a.wall_ms);
  const externalWall = wallTime(spans);
  return { calls, external_wall_ms: Math.round(externalWall), own_ms: Math.max(0, Math.round(totalMs - externalWall)) };
}

// Server-Timing의 dur는 실제 경과 시간이다. desc에 횟수와 합계를 적는다. 예: storage;dur=120;desc="3x sum 340"
export function serverTiming({ totalMs, cold, calls, external_wall_ms: external, own_ms: own }) {
  const parts = [`total;dur=${Math.round(totalMs)}`, `external;dur=${external}`, `own;dur=${own}`,
    ...calls.map(c => `${c.kind};dur=${c.wall_ms};desc="${c.count}x sum ${c.sum_ms}"`)];
  if (cold) parts.push('cold;desc=1');
  return parts.join(', ');
}

// route: 경로 형태(예: v1/garments/[garmentId]). ID는 넣지 않는다.
export async function measure(route, res, run, { log = console.log } = {}) {
  const spans = []; const begin = performance.now();
  const cold = served === 0; served += 1;
  const finish = () => { const totalMs = performance.now() - begin; return { totalMs, cold, ...summarize(spans, totalMs) }; };
  // 응답을 보내기 직전에 헤더를 넣는다. 헤더를 보낸 뒤에는 넣지 않는다.
  const end = res.end;
  res.end = function timedEnd(...args) {
    if (!res.headersSent) res.setHeader('Server-Timing', serverTiming(finish()));
    return end.apply(this, args);
  };
  try {
    return await store.run(spans, run);
  } finally {
    const result = finish();
    log(JSON.stringify({ event: 'request_timing', route, status: res.statusCode, total_ms: Math.round(result.totalMs),
      cold: result.cold, instance_age_s: Math.round((Date.now() - startedAt) / 1000), external_wall_ms: result.external_wall_ms,
      own_ms: result.own_ms, calls: result.calls }));
  }
}
