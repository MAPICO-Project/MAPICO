// 2026-12-16 옷장 빈틈: GET /closet/gaps → AI POST /v1/wardrobe/gaps. 실패해도 오류 대신 빈 목록.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../api/v1/closet/gaps.js';
import { requestAiGaps } from '../lib/ai-recommend.js';

const userId = '22222222-2222-4222-8222-222222222222'; const requestId = '11111111-1111-4111-8111-111111111111';
const mainAesthetic = '99999999-9999-4999-8999-999999999991'; const subAesthetic = '99999999-9999-4999-8999-999999999992';
const topId = '66666666-6666-4666-8666-666666666661'; const bottomId = '66666666-6666-4666-8666-666666666662';
const secret = 'fixture-ai-shared-secret';
const baseEnv = { SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'publishable-test',
  SUPABASE_SECRET_KEY: 'fixture-server-secret-key-long-enough' };
const aiEnv = { ...baseEnv, AI_SERVER_BASE_URL: 'https://gpu.example.test/', AI_RECOMMEND_BASE_URL: 'https://ai.example.test/', AI_SERVER_SECRET: secret };
const gap = { code: 'few_items', category: 'bottom', count: 1, combos_now: 2, combos_after: 4, message: '하의를 한 벌 더 등록하면 코디가 2개에서 4개로 늘어요' };

function response(status, body) {
  return { status, headers: { get: () => null }, async json() { return body; }, async text() { return typeof body === 'string' ? body : JSON.stringify(body); } };
}

function run({ env = aiEnv, ai = () => response(200, { gaps: [gap] }) } = {}) {
  const captured = { aiCalls: [], logs: [] };
  const request = async (url, options) => {
    const value = String(url);
    if (value.startsWith('https://ai.example.test/') || value.startsWith('https://gpu.example.test/')) {
      captured.aiCalls.push({ url: value, options, body: JSON.parse(options.body) }); return ai();
    }
    if (value.includes('/auth/v1/user')) return response(200, { id: userId });
    if (value.includes('/rest/v1/user_aesthetic_preferences')) return response(200, [
      { aesthetic_id: subAesthetic, role: 'sub' }, { aesthetic_id: mainAesthetic, role: 'main' }]);
    if (value.includes('/rest/v1/garments')) return response(200, [
      { id: topId, category: 'top', attributes: { subcategory: 'knit', name: 'private name' } },
      { id: bottomId, category: 'bottom', attributes: { subcategory: 'jeans' } }]);
    if (value.includes('/rest/v1/garment_aesthetic_scores')) return response(200, [{ garment_id: topId, aesthetic_id: mainAesthetic, score: 0.8 }]);
    if (value.includes('/rest/v1/aesthetics')) return response(200, [{ id: mainAesthetic, style_id: 1 }, { id: subAesthetic, style_id: 7 }]);
    assert.fail(`unexpected ${value}`);
  };
  const out = { headers: {} };
  const req = { method: 'GET', query: {}, headers: { authorization: 'Bearer header.payload.signature' } };
  const res = { setHeader(k, v) { out.headers[k] = v; }, status(v) { out.statusCode = v; return this; }, json(v) { out.body = v; return out; }, end() { return out; } };
  const logger = { warn: line => captured.logs.push(JSON.parse(line)) };
  return createHandler({ env, request, logger, createRequestId: () => requestId })(req, res).then(result => ({ result, captured }));
}

test('옷장 빈틈: 추천 전용 서버에 옷장과 메인·보조 추구미를 보내고 문구를 돌려준다', async () => {
  const { result, captured } = await run();
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.body, { gaps: [{ code: 'few_items', message: gap.message, category: 'bottom' }] });
  const call = captured.aiCalls[0];
  assert.equal(call.url, 'https://ai.example.test/v1/wardrobe/gaps');
  assert.equal(call.options.headers['X-AI-Server-Secret'], secret);
  assert.equal(call.body.main_style_id, 1); assert.deepEqual(call.body.sub_style_ids, [7]);
  assert.deepEqual(call.body.wardrobe.map(item => item.item_id), [topId, bottomId]);
  assert.deepEqual(call.body.wardrobe[0].style_scores, [{ style_id: 1, score: 0.8 }]);
  assert.equal(JSON.stringify(call.body).includes('private name'), false);
  assert.equal(captured.logs.length, 0);
});

for (const [name, options, cause] of [
  ['AI 오류', { ai: () => response(503, {}) }, 'http_503'],
  ['모르는 코드', { ai: () => response(200, { gaps: [{ code: 'new_code', message: 'x' }] }) }, 'invalid_response'],
  ['문구 없음', { ai: () => response(200, { gaps: [{ code: 'no_base' }] }) }, 'invalid_response']
]) {
  test(`옷장 빈틈: ${name}이면 오류 대신 빈 목록`, async () => {
    const { result, captured } = await run(options);
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.body, { gaps: [] });
    assert.deepEqual(captured.logs, [{ event: 'ai_gaps_unavailable', cause, request_id: requestId }]);
  });
}

test('옷장 빈틈: AI 설정이 없으면 부르지 않고 빈 목록', async () => {
  const { result, captured } = await run({ env: baseEnv });
  assert.deepEqual(result.body, { gaps: [] });
  assert.equal(captured.aiCalls.length, 0);
});

test('빈틈 분석은 동일한 요청만 공유하고 옷장·추구미·계정 변경과 30초 경과를 반영한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  let calls = 0;
  const request = async () => { calls++; return response(200, { gaps: [gap] }); };
  const payload = { main_style_id: 1, sub_style_ids: [7], wardrobe: [{ item_id: topId }] };
  const options = { env: aiEnv, userId, payload, request };
  const [a, b] = await Promise.all([requestAiGaps(options), requestAiGaps(options)]);
  assert.deepEqual(a.data, b.data);
  assert.equal(a.data.length, 1);
  t.mock.timers.tick(29_999);
  await requestAiGaps(options);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  await requestAiGaps(options);
  await requestAiGaps({ ...options, userId: requestId });
  await requestAiGaps({ ...options, payload: { ...payload, main_style_id: 3 } });
  await requestAiGaps({ ...options, payload: { ...payload, wardrobe: [{ item_id: bottomId }] } });
  assert.equal(calls, 5);
});

test('빈틈 분석의 지연과 잘못된 응답은 캐시에 남기지 않는다', async () => {
  let calls = 0;
  const request = async () => {
    calls++;
    if (calls === 1) return new Promise(() => {});
    return response(200, { gaps: calls === 2 ? [{ code: 'invalid' }] : [gap] });
  };
  const options = { env: aiEnv, request, userId, timeoutMs: 15, payload: { main_style_id: 1, wardrobe: [] } };
  assert.equal((await requestAiGaps(options)).fallback, 'timeout');
  assert.equal((await requestAiGaps(options)).fallback, 'invalid_response');
  assert.equal((await requestAiGaps(options)).data.length, 1);
  assert.equal(calls, 3);
});
