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
    const begin = performance.now();
    try { return await original(input, init); } finally {
      spans.push({ kind: callKind(input instanceof Request ? input.url : input), ms: performance.now() - begin });
    }
  };
  installed = true;
}

// 같은 종류는 횟수와 합계로 묶는다. 예: rpc.list_my_garments 2회 140ms → "rpc.list_my_garments;dur=140;desc=2"
export function summarize(spans) {
  const groups = new Map();
  for (const { kind, ms } of spans) {
    const group = groups.get(kind) ?? { kind, count: 0, ms: 0 };
    group.count += 1; group.ms += ms; groups.set(kind, group);
  }
  return [...groups.values()].sort((a, b) => b.ms - a.ms).map(g => ({ kind: g.kind, count: g.count, ms: Math.round(g.ms) }));
}

export function serverTiming({ totalMs, cold, calls }) {
  const parts = [`total;dur=${Math.round(totalMs)}`, ...calls.map(c => `${c.kind};dur=${c.ms};desc=${c.count}`)];
  if (cold) parts.push('cold;desc=1');
  return parts.join(', ');
}

// route: 경로 형태(예: v1/garments/[garmentId]). ID는 넣지 않는다.
export async function measure(route, res, run, { log = console.log } = {}) {
  const spans = []; const begin = performance.now();
  const cold = served === 0; served += 1;
  const finish = () => ({ totalMs: performance.now() - begin, cold, calls: summarize(spans) });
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
      cold: result.cold, instance_age_s: Math.round((Date.now() - startedAt) / 1000), calls: result.calls }));
  }
}
