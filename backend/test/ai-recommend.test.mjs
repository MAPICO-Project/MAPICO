// 2026-12-02 AI 추천 어댑터: 성공, 시간 초과, 옷장 밖 id, 422(뼈대 없음), 설정 없음 → 규칙 엔진 대체, 원피스 대체 조합.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler as createRecommendation } from '../api/v1/recommendations/index.js';
import { createHandler as getRecommendation } from '../api/v1/recommendations/[recommendationId]/index.js';
import { aiServerUrl, requestAiRecommendation, styleSelection, validateRecommendResult, wardrobeItem, weatherInput } from '../lib/ai-recommend.js';
import { combinations, missingCategories } from '../lib/recommendations.js';

const requestId = '11111111-1111-4111-8111-111111111111'; const userId = '22222222-2222-4222-8222-222222222222';
const recommendationId = '33333333-3333-4333-8333-333333333333'; const snapshotId = '44444444-4444-4444-8444-444444444444';
const reservationToken = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const mainAesthetic = '99999999-9999-4999-8999-999999999991'; const subAesthetic = '99999999-9999-4999-8999-999999999992';
const thirdAesthetic = '99999999-9999-4999-8999-999999999993';
const topId = '66666666-6666-4666-8666-666666666661'; const bottomId = '66666666-6666-4666-8666-666666666662';
const dressId = '66666666-6666-4666-8666-666666666663'; const shoesId = '66666666-6666-4666-8666-666666666664';
const coatId = '66666666-6666-4666-8666-666666666665';
const secret = 'fixture-ai-shared-secret';
test('AI v1 추천 요청에는 모자를 hat / 세부 종류 그대로 보낸다', () => {
  const item = wardrobeItem({ id: topId, category: 'hat', attributes: { subcategory: 'beanie' } }, []);
  assert.equal(item.category, 'hat');
  assert.equal(item.subcategory, 'beanie');
  const unknown = wardrobeItem({ id: topId, category: 'hat', attributes: {} }, []);
  assert.equal(unknown.category, 'hat');
  assert.equal(unknown.subcategory, null);
});
const baseEnv = { SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'publishable-test',
  SUPABASE_SECRET_KEY: 'fixture-server-secret-key-long-enough' };
const aiEnv = { ...baseEnv, AI_SERVER_BASE_URL: 'https://ai.example.test/', AI_SERVER_SECRET: secret };
const garments = [
  { id: topId, category: 'top', attributes: { subcategory: 'knit', sleeve: 'long', fit: 'oversized', off_shoulder: true, material: 'knit', user_warmth: 'warm', name: 'private name' } },
  { id: bottomId, category: 'bottom', attributes: { subcategory: 'long_skirt' } },
  { id: dressId, category: 'dress', attributes: { subcategory: 'mini_dress', sleeve: 'short', fit: 'baggy' } },
  { id: shoesId, category: 'shoes', attributes: { subcategory: 'boots', material: 'suede' } },
  { id: coatId, category: 'outerwear', attributes: null }];
const weatherRow = { id: snapshotId, source: 'kma_short_term', issued_at: '2026-10-01T02:00:00.000Z', valid_at: '2026-10-01T03:00:00.000Z',
  fetched_at: '2026-10-01T03:00:00.000Z', grid_x: 62, grid_y: 89, payload: { temperature_c: 8.5, feels_like_c: 6, precipitation_probability: 70,
    precipitation_type: 'mixed', humidity: 45, air_quality: null } };

function response(status, body) {
  return { status, headers: { get: () => null }, async json() { return body; }, async text() { return typeof body === 'string' ? body : JSON.stringify(body); } };
}
// AI /v1/recommend/daily 응답. 고른 칩(메인, style_id 3)의 결과만 쓰인다
function daily(styleResult, review = 'skipped') {
  return response(200, { results: [{ style_id: 3, ...styleResult }], review, llm_tokens: null });
}
function scenario({ env = aiEnv, ai, preferences, aesthetics, requestedCount = 3, aiTimeoutMs, feedbackStatus = 200,
  closet = garments, failCategory, chip, storeError } = {}) {
  const captured = { aiCalls: [], logs: [], queries: [] };
  const request = async (url, options) => {
    const value = String(url);
    if (value.startsWith('https://ai.example.test/')) { captured.aiCalls.push({ url: value, options, body: JSON.parse(options.body) }); return ai(options); }
    if (value.includes('/auth/v1/user')) return response(200, { id: userId });
    if (value.includes('/rpc/begin_my_recommendation')) { captured.begin = JSON.parse(options.body); return response(200, { request_id: recommendationId,
      replayed: Boolean(captured.store), in_progress: false, reservation_token: reservationToken, lease_expires_at: '2026-10-01T03:07:00.000Z' }); }
    if (value.includes('/rpc/find_weather_snapshot') || value.includes('/rpc/get_weather_snapshot')) return response(200, weatherRow);
    if (value.includes('/rest/v1/garments')) {
      const query = new URL(url).searchParams;
      captured.queries.push(query);
      const category = query.get('category')?.slice(3);
      if (category && category === failCategory) return response(503, {});
      const rows = closet.filter(row => (!category || row.category === category) &&
        (!query.has('user_id') || query.get('user_id') === `eq.${row.user_id ?? userId}`) &&
        (!query.has('deleted_at') || !row.deleted_at));
      if (query.get('order') === 'attributes->>subcategory.asc.nullslast,id.asc') {
        rows.sort((a, b) => Number(!a.attributes?.subcategory) - Number(!b.attributes?.subcategory));
      }
      return response(200, rows.slice(0, Number(query.get('limit'))));
    }
    if (value.includes('/rpc/get_my_recommendation_wear_feedback')) {
      captured.feedbackIds = JSON.parse(options.body).p_garment_ids;
      return response(feedbackStatus, { [topId]: { rating: 4.2, wear_count: 7 }, [bottomId]: { rating: 4, wear_count: 2 },
        [dressId]: { rating: null, wear_count: 0 } });
    }
    if (value.includes('/rest/v1/user_aesthetic_preferences')) return response(200, preferences ?? [
      { aesthetic_id: mainAesthetic, weight: 0.5, role: 'main' }, { aesthetic_id: subAesthetic, weight: 0.3, role: 'sub' },
      { aesthetic_id: thirdAesthetic, weight: 0.2, role: 'sub' }]);
    if (value.includes('/rest/v1/garment_aesthetic_scores')) {
      captured.scoreQuery = new URL(url).searchParams;
      return response(200, [
        { garment_id: topId, aesthetic_id: mainAesthetic, score: 0.82 }, { garment_id: topId, aesthetic_id: subAesthetic, score: 0.41 },
        { garment_id: bottomId, aesthetic_id: subAesthetic, score: 0.41 }, { garment_id: dressId, aesthetic_id: thirdAesthetic, score: 0.7 }
      ].filter(row => captured.scoreQuery.get('garment_id')?.includes(row.garment_id)));
    }
    if (value.includes('/rest/v1/aesthetics')) { captured.aestheticsUrl = value; return response(200, aesthetics ?? [
      { id: mainAesthetic, style_id: 3 }, { id: subAesthetic, style_id: 5 }, { id: thirdAesthetic, style_id: 7 }]); }
    if (value.includes('/rpc/store_recommendation')) {
      captured.store = JSON.parse(options.body);
      if (storeError) return response(400, { message: storeError });
      return response(200, { recommendation_id: recommendationId, replayed: false });
    }
    if (value.includes('/rest/v1/recommendation_requests')) return response(200, [{ id: recommendationId, weather_snapshot_id: snapshotId, tpo: null,
      target_date: '2026-10-01', requested_count: requestedCount, status: captured.store?.p_outfits.length ? 'ready' : 'insufficient_wardrobe',
      engine_version: captured.store?.p_engine_version ?? 'deterministic-g10-v1', rules_version: captured.store?.p_rules_version ?? 'weather-category-aesthetic-g10-v1',
      shortfall_reasons: captured.store?.p_shortfall_reasons ?? [], created_at: '2026-10-01T03:05:00.000Z', expires_at: '2026-10-02T03:05:00.000Z',
      weather_was_stale: false, selected_aesthetic_id: mainAesthetic }]);
    if (value.includes('/rest/v1/outfit_recommendations')) return response(200, (captured.store?.p_outfits ?? []).map((outfit, index) => ({
      id: `55555555-5555-4555-8555-55555555555${index}`, rank: outfit.rank, scores: outfit.scores, reason_facts: outfit.reason_facts,
      explanation: outfit.explanation, explanation_source: outfit.explanation_source })));
    if (value.includes('/rest/v1/outfit_items')) return response(200, (captured.store?.p_outfits ?? []).flatMap((outfit, index) =>
      outfit.items.map(item => ({ outfit_id: `55555555-5555-4555-8555-55555555555${index}`, ...item }))));
    assert.fail(`unexpected ${value}`);
  };
  const logger = { warn: line => captured.logs.push(JSON.parse(line)) };
  const invoke = (method = 'POST') => { const out = { headers: {} };
    const req = { method: 'POST', query: {}, body: { location: { lat: 37.45, lon: 127.12 }, requested_count: requestedCount, ...(chip && { aesthetic_id: chip }) },
      headers: { authorization: 'Bearer header.payload.signature', 'content-type': 'application/json', 'idempotency-key': 'ai-recommend-1' } };
    const res = { setHeader(k, v) { out.headers[k] = v; }, status(v) { out.statusCode = v; return this; }, json(v) { out.body = v; return out; }, end() { return out; } };
    const handler = method === 'GET' ? getRecommendation : createRecommendation;
    if (method === 'GET') Object.assign(req, { method, query: { recommendationId }, body: undefined });
    return handler({ env, request, logger, aiTimeoutMs, now: () => new Date('2026-10-01T03:05:00.000Z'), createRequestId: () => requestId })(req, res);
  };
  return { captured, invoke };
}

test('AI /daily: 칩과 상관없이 추구미 순서를 고정하고, 고른 칩의 결과만 쓰며, LLM 검수 적용을 남긴다', async () => {
  const results = [{ style_id: 3, sets: [{ item_ids: [topId, bottomId], score: 0.8 }], reasons: [] },
    { style_id: 5, sets: [{ item_ids: [dressId, coatId], score: 0.6 }], reasons: ['repeated_across_styles', 'fewer_than_requested'] }];
  const { captured, invoke } = scenario({ chip: subAesthetic, ai: () => response(200, { results, review: 'applied', llm_tokens: 900 }) });
  const result = await invoke();
  assert.equal(result.statusCode, 201);
  assert.deepEqual(captured.aiCalls[0].body.style_ids, [3, 5, 7], '보조 칩을 골라도 메인부터 같은 순서');
  assert.deepEqual(captured.store.p_outfits[0].items.map(item => item.garment_id), [dressId, coatId]);
  assert.ok(captured.store.p_outfits[0].reason_facts.includes('llm_review:applied'));
  assert.doesNotMatch(captured.store.p_outfits[0].explanation, /검토/);
  assert.equal(captured.store.p_rules_version, 'my-fit-core-ai-api-v1;review=applied');
  assert.ok(captured.store.p_shortfall_reasons.includes('repeated_across_styles'));
});

for (const [name, body] of [
  ['고른 추구미 결과 없음', { results: [{ style_id: 5, sets: [{ item_ids: [topId, bottomId], score: 0.8 }] }], review: 'skipped' }],
  ['고른 추구미 세트 0개', { results: [{ style_id: 3, sets: [], reasons: ['fewer_than_requested'] }], review: 'skipped' }],
  ['예전 /v1/recommend 형식', { sets: [{ item_ids: [topId, bottomId], score: 0.8 }], reasons: [] }]
]) {
  test(`AI /daily ${name} → 예비 추천`, async () => {
    const { captured, invoke } = scenario({ ai: () => response(200, body) });
    assert.equal((await invoke()).statusCode, 201);
    assert.equal(captured.store.p_rules_version, 'weather-category-aesthetic-g10-v1;ai=invalid_response');
  });
}

test('착용 이력 조회가 실패해도 AI 추천을 계속한다', async () => {
  const { captured, invoke } = scenario({ feedbackStatus: 503, ai: () => daily({
    sets: [{ item_ids: [topId, bottomId], score: 0.7 }], reasons: []
  }) });
  assert.equal((await invoke()).statusCode, 201);
  assert.ok(captured.aiCalls[0].body.wardrobe.every(item => !('rating' in item) && !('wear_count' in item)));
  assert.equal(captured.store.p_engine_version, 'ai-server-daily-v1');
});

test('AI success: request is built from wardrobe, weather and styles; result is validated, capped and stored with the AI engine', async () => {
  const { captured, invoke } = scenario({ requestedCount: 2, ai: async () => daily({ sets: [
    { item_ids: [topId, bottomId, coatId, shoesId], score: 0.71, aesthetic_score: 0.82, weather_score: 0.6, warmth: 6,
      slots: { top: topId, bottom: bottomId, outerwear: coatId, shoes: shoesId } },
    { item_ids: [dressId.toUpperCase(), coatId], score: 0.65 },
    { item_ids: [dressId, shoesId], score: 0.5 }], reasons: ['diversity_relaxed', 'fewer_than_requested', 'skipped_unknown_subcategory', 'new_unknown_code'] }) });
  const result = await invoke();
  assert.equal(result.statusCode, 201);
  assert.equal(captured.aiCalls.length, 1);
  const call = captured.aiCalls[0];
  assert.deepEqual(captured.feedbackIds, garments.map(row => row.id));
  assert.equal(call.url, 'https://ai.example.test/v1/recommend/daily');
  assert.equal(call.options.headers['X-AI-Server-Secret'], secret);
  assert.equal(call.options.method, 'POST');
  assert.deepEqual(call.body.weather, { temperature: 8.5, feels_like: 6, precipitation_type: 'rain', humidity: 45, wind_speed: null, precipitation_prob: 70 });
  assert.deepEqual(call.body.style_ids, [3, 5, 7]); assert.equal('main_style_id' in call.body, false);
  assert.deepEqual(call.body.wardrobe[0], { item_id: topId, category: 'top', subcategory: 'knit', rating: 4.2, wear_count: 7,
    style_scores: [{ style_id: 3, score: 0.82 }, { style_id: 5, score: 0.41 }], sleeve: 'long', fit: 'oversized', off_shoulder: true, material: 'knit', warmth: 'warm' });
  assert.deepEqual(call.body.wardrobe[2], { item_id: dressId, category: 'dress', subcategory: 'mini_dress', wear_count: 0, style_scores: [{ style_id: 7, score: 0.7 }], sleeve: 'short' });
  assert.deepEqual(call.body.wardrobe[4], { item_id: coatId, category: 'outerwear', subcategory: null, style_scores: [] });
  assert.equal(JSON.stringify(call.body).includes('private name'), false, 'user-entered names are not sent');
  assert.match(captured.aestheticsUrl, /select=id%2Cstyle_id/);
  const store = captured.store;
  assert.equal(store.p_engine_version, 'ai-server-daily-v1'); assert.equal(store.p_rules_version, 'my-fit-core-ai-api-v1;review=skipped');
  assert.equal(store.p_outfits.length, 2, 'capped to requested_count');
  assert.deepEqual(store.p_outfits[0].items.map(item => item.garment_id), [topId, bottomId, coatId, shoesId]);
  assert.deepEqual(store.p_outfits[0].scores, { weather: 0.6, tpo: null, aesthetic: 0.82, harmony: 0.71 });
  assert.match(store.p_outfits[0].explanation, /추구미 적합도 82점과 날씨 적합도 60점/);
  assert.match(store.p_outfits[0].explanation, /비나 눈 예보/);
  assert.ok(store.p_outfits[0].reason_facts.includes('engine:ai'));
  assert.ok(store.p_outfits[0].reason_facts.includes(`selected_aesthetic:${mainAesthetic}`));
  assert.deepEqual(store.p_outfits[1].items.map(item => item.garment_id), [dressId, coatId]);
  assert.deepEqual(store.p_outfits[1].scores, { weather: 0.65, tpo: null, aesthetic: 0.65, harmony: 0.65 });
  assert.match(store.p_outfits[1].explanation, /종합 점수는 65점/);
  assert.deepEqual(store.p_shortfall_reasons, ['diversity_relaxed', 'garments_skipped_unknown_subcategory']);
  assert.equal(result.body.engine_version, 'ai-server-daily-v1');
  assert.equal(captured.logs.length, 0);
  assert.equal(JSON.stringify(result.body).includes(secret), false);
});

for (const [name, options, cause] of [
  ['timeout', { aiTimeoutMs: 30, ai: options => new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')))) }, 'timeout'],
  ['foreign item id', { ai: async () => daily({ sets: [{ item_ids: [topId, '77777777-7777-4777-8777-777777777777'], score: 0.9 }], reasons: [] }) }, 'invalid_response'],
  ['422 no base outfit', { ai: async () => response(422, { detail: '옷장에 추천 가능한 조합이 없습니다.' }) }, 'http_422'],
  ['server error', { ai: async () => response(503, {}) }, 'http_503'],
  ['network error', { ai: async () => { throw new Error('ECONNREFUSED'); } }, 'network'],
  ['score out of range', { ai: async () => daily({ sets: [{ item_ids: [topId, bottomId], score: 1.4 }] }) }, 'invalid_response'],
  ['not json', { ai: async () => response(200, 'not json') }, 'invalid_response'],
  ['main style without style_id', { ai: async () => assert.fail('AI must not be called'), aesthetics: [{ id: mainAesthetic, style_id: null }] }, 'unmapped_style']
]) {
  test(`AI ${name} falls back to the deterministic engine and records the cause`, async () => {
    const { captured, invoke } = scenario(options);
    const result = await invoke();
    assert.equal(result.statusCode, 201);
    assert.equal(captured.store.p_engine_version, 'deterministic-g10-v1:ai-fallback');
    assert.equal(captured.store.p_rules_version, `weather-category-aesthetic-g10-v1;ai=${cause}`);
    assert.ok(result.body.shortfall_reasons.includes(`ai_fallback:${cause}`));
    assert.ok(captured.store.p_outfits.length >= 1, 'local engine still recommends');
    assert.ok(captured.store.p_outfits.every(outfit => !outfit.reason_facts.includes('engine:ai')));
    assert.deepEqual(captured.logs, [{ event: 'ai_recommend_fallback', cause, request_id: requestId }]);
    assert.equal(JSON.stringify(captured.logs).includes(secret), false);
  });
}

for (const storeError of ['recommendation_not_found', 'weather_not_found', 'stale_recommendation_reservation', 'recommendation_result_conflict']) {
  test(`AI 대기 중 저장 조건이 달라지면 예비 코디를 반환하지 않고 409로 응답한다 (${storeError})`, async () => {
    const { captured, invoke } = scenario({ aiTimeoutMs: 10, ai: () => new Promise(() => {}), storeError });
    const result = await invoke();
    assert.ok(captured.store.p_outfits.length);
    assert.equal(result.statusCode, 409);
    assert.equal(result.body.error.code, 'RECOMMENDATION_CONFLICT');
    assert.equal(result.body.outfits, undefined);
    assert.deepEqual(captured.logs.at(-1), { event: 'recommendation_store_failed', cause: storeError, request_id: requestId });
  });
}

test('세부 분류가 없는 상의와 하의는 AI를 기다리지 않고 예비 추천을 저장한다', async () => {
  const closet = garments.filter(row => row.category !== 'dress').map(row => ({ ...row, attributes: null }));
  const { captured, invoke } = scenario({ closet });
  const result = await invoke();
  assert.equal(result.statusCode, 201);
  assert.ok(result.body.outfits.length);
  assert.deepEqual(captured.aiCalls, []);
  assert.equal(captured.feedbackIds, undefined);
  assert.ok(result.body.shortfall_reasons.includes('ai_fallback:no_classified_base'));
  assert.deepEqual((await invoke('GET')).body, result.body);
});

test('분류한 원피스가 있으면 상의·하의가 없어도 AI에 보낸다', async () => {
  const { captured, invoke } = scenario({ closet: garments.slice(2),
    ai: () => daily({ sets: [{ item_ids: [dressId, shoesId], score: 0.9 }] }) });
  const result = await invoke();
  assert.equal(result.body.engine_version, 'ai-server-daily-v1');
  assert.equal(captured.aiCalls.length, 1);
});

test('동시 추구미 요청은 하루 추천을 한 번만 호출하고 각자 고른 추구미와 개수를 지킨다', async () => {
  let calls = 0;
  const request = async () => {
    calls++;
    return response(200, { review: 'applied', results: [
      { style_id: 3, sets: [{ item_ids: [topId, bottomId], score: 0.9 }, { item_ids: [dressId], score: 0.8 }] },
      { style_id: 5, sets: [{ item_ids: [dressId, shoesId], score: 0.6 }] }
    ] });
  };
  const options = { env: aiEnv, request, userId, styleId: 3, requestedCount: 3,
    wardrobeIds: new Set(garments.map(row => row.id)), payload: { style_ids: [3, 5], wardrobe: garments, weather: { temperature: 8 } } };
  const [main, sub] = await Promise.all([requestAiRecommendation({ ...options, requestedCount: 1 }),
    requestAiRecommendation({ ...options, styleId: 5 })]);
  assert.equal(main.data.sets.length, 1);
  assert.deepEqual(sub.data.sets[0].item_ids, [dressId, shoesId]);
  assert.equal((await requestAiRecommendation(options)).data.sets.length, 2);
  assert.equal(calls, 1);
  await requestAiRecommendation({ ...options, payload: { ...options.payload, weather: { temperature: 10 } } });
  await requestAiRecommendation({ ...options, userId: requestId });
  assert.equal(calls, 3);
});

test('AI 응답이 시간 안에 오지 않으면 예비 추천을 만들고 다음 호출은 새로 시도한다', async () => {
  let calls = 0;
  const request = async () => ++calls === 1 ? new Promise(() => {}) : daily({ sets: [{ item_ids: [dressId], score: 1 }] });
  const options = { env: aiEnv, request, userId, styleId: 3, requestedCount: 1, timeoutMs: 15,
    payload: { style_ids: [3], wardrobe: [garments[2]] }, wardrobeIds: new Set([dressId]) };
  assert.equal((await requestAiRecommendation(options)).fallback, 'timeout');
  assert.equal((await requestAiRecommendation(options)).data.sets.length, 1);
  assert.equal(calls, 2);
});

test('AI env missing: no AI call, no engine override, existing deterministic behaviour', async () => {
  for (const env of [baseEnv, { ...baseEnv, AI_SERVER_BASE_URL: 'https://ai.example.test' }, { ...baseEnv, AI_SERVER_SECRET: secret },
    { ...baseEnv, AI_SERVER_BASE_URL: 'http://ai.example.test', AI_SERVER_SECRET: secret }]) {
    const { captured, invoke } = scenario({ env, ai: async () => assert.fail('AI must not be called') });
    const result = await invoke();
    assert.equal(result.statusCode, 201);
    assert.equal(captured.aiCalls.length, 0); assert.equal(captured.aestheticsUrl, undefined);
    assert.equal(Object.hasOwn(captured.store, 'p_engine_version'), false);
    assert.equal(Object.hasOwn(captured.store, 'p_rules_version'), false);
    assert.ok(!result.body.shortfall_reasons.some(reason => reason.startsWith('ai_fallback:')));
    assert.equal(captured.logs.length, 0);
  }
});

for (const [reason, ai] of [
  ['ai_fallback:http_422', () => response(422, { detail: '내부 오류 본문' })],
  ['cold_rules_relaxed', () => daily({ sets: [{ item_ids: [topId, bottomId], score: 0.55 }],
    reasons: ['cold_rules_relaxed', 'cold_rules_relaxed', 'unknown', 'constructor'] })]
]) {
  test(`생성·재시도·재조회에서 ${reason} 사유를 한 번만 전달한다`, async () => {
    const { captured, invoke } = scenario({ requestedCount: 1, ai });
    for (const method of ['POST', 'POST', 'GET']) {
      const result = await invoke(method);
      assert.equal(result.statusCode, method === 'GET' ? 200 : 201);
      assert.deepEqual(result.body.shortfall_reasons, [reason]);
      assert.deepEqual(result.body.missing_categories, []);
      assert.equal(result.body.status, 'ready');
      assert.ok(!JSON.stringify(result.body).includes('내부 오류 본문'));
    }
    assert.equal(captured.aiCalls.length, 1);
    assert.deepEqual(captured.store.p_shortfall_reasons, [reason]);
  });
}

function tops(n) {
  return Array.from({ length: n }, (_, i) => ({ category: 'top', attributes: { subcategory: 'knit' },
    id: `11111111-1111-4111-8111-${String(i).padStart(12, '0')}` }));
}

for (const count of [100, 101]) {
  test(`옷 ${count}벌 중 마지막 하의를 추천하고 후보는 100벌로 제한한다`, async () => {
    const closet = [...tops(count - 1), garments[1]];
    const { captured, invoke } = scenario({ closet, ai: () => daily({
      sets: [{ item_ids: [closet[0].id, bottomId], score: 0.8 }]
    }) });
    const { body } = await invoke();
    assert.equal(body.engine_version, 'ai-server-daily-v1');
    assert.ok(!body.missing_categories.includes('bottom'));
    assert.equal(new Set(captured.feedbackIds).size, 100);
    assert.equal(captured.feedbackIds.length, 100);
    assert.equal(captured.queries.length === 1, count === 100);
    assert.deepEqual(captured.aiCalls[0].body.wardrobe.map(item => item.item_id), captured.feedbackIds);
  });
}

test('첫 101벌 뒤의 부위와 분류가 있는 옷을 확보하고 AI와 대체 추천에 같은 후보를 쓴다', async () => {
  const closet = [...tops(101).map(row => ({ ...row, attributes: null })),
    { ...garments[1], id: requestId, user_id: recommendationId }, { ...garments[1], id: snapshotId, deleted_at: '2026-10-01' },
    ...garments];
  const { captured, invoke } = scenario({ closet, ai: () => response(422, {}) });
  const result = await invoke();
  assert.equal(result.statusCode, 201);
  assert.equal(captured.queries.length, 9);
  for (const q of captured.queries) {
    assert.equal(q.get('user_id'), `eq.${userId}`);
    assert.equal(q.get('deleted_at'), 'is.null');
    assert.equal(q.get('limit'), q.has('category') ? '1' : '101');
  }
  const wardrobe = captured.aiCalls[0].body.wardrobe;
  const ids = wardrobe.map(item => item.item_id);
  assert.equal(ids.length, 100);
  assert.equal(new Set(ids).size, 100);
  assert.ok(garments.every(g => ids.includes(g.id)));
  assert.ok(!ids.includes(requestId) && !ids.includes(snapshotId));
  assert.deepEqual(captured.feedbackIds, ids);
  assert.equal(captured.scoreQuery.get('garment_id'), `in.(${ids.join(',')})`);
  assert.equal(captured.scoreQuery.get('user_id'), `eq.${userId}`);
  assert.equal(wardrobe.find(item => item.item_id === topId).wear_count, 7);
  assert.equal(wardrobe.find(item => item.item_id === bottomId).wear_count, 2);
  assert.equal(wardrobe.find(item => item.item_id === bottomId).style_scores[0].score, 0.41);
  assert.deepEqual(result.body.missing_categories, []);
  assert.ok(result.body.outfits.some(o => o.garment_ids.includes(bottomId)));
  assert.ok(result.body.outfits.every(o => o.garment_ids.every(id => ids.includes(id))));
});

test('부위 조회가 실패하면 옷이 없다고 저장하지 않는다', async () => {
  const { captured, invoke } = scenario({ closet: tops(101), failCategory: 'bottom' });
  const result = await invoke();
  assert.equal(result.statusCode, 503);
  assert.equal(captured.store, undefined);
  assert.equal(captured.aiCalls.length, 0);
});

test('response validation is strict about sets, ids, duplicates and optional fields', () => {
  const ids = new Set([topId, bottomId, dressId]);
  const ok = validateRecommendResult({ sets: [{ item_ids: [topId, bottomId], score: 0.5, extra_future_field: 1 }], reasons: [] }, ids, 3);
  assert.deepEqual(ok, { sets: [{ item_ids: [topId, bottomId], score: 0.5 }], reasons: [] });
  assert.deepEqual(validateRecommendResult({ sets: [] }, ids, 3), { sets: [], reasons: [] });
  for (const bad of [null, [], { sets: 'x' }, { sets: [{ item_ids: [], score: 0.5 }] }, { sets: [{ item_ids: [topId, topId], score: 0.5 }] },
    { sets: [{ item_ids: [topId], score: 0.5 }, { item_ids: [topId], score: 0.4 }] }, { sets: [{ item_ids: [topId], score: '0.5' }] },
    { sets: [{ item_ids: [topId], score: 0.5, aesthetic_score: -0.1 }] }, { sets: [{ item_ids: [topId], score: 0.5, warmth: 'warm' }] },
    { sets: [{ item_ids: [topId, bottomId], score: 0.5, slots: { top: topId } }] },
    { sets: [{ item_ids: [topId, bottomId], score: 0.5, slots: { top: topId, bottom: dressId } }] },
    { sets: [{ item_ids: [topId], score: 0.5 }], reasons: [1] }, { sets: [{ item_ids: [42], score: 0.5 }] }]) {
    assert.equal(validateRecommendResult(bad, ids, 3), null, JSON.stringify(bad));
  }
  assert.equal(validateRecommendResult({ sets: [{ item_ids: [topId], score: 0.5 }, { item_ids: [dressId], score: 0.4 }] }, ids, 1).sets.length, 1);
});

test('style selection: chip first, remaining preferences as subs (main first), at most two, unmapped skipped', () => {
  const map = new Map([[mainAesthetic, 3], [subAesthetic, 5], [thirdAesthetic, 7]]);
  const preferences = [{ aesthetic_id: thirdAesthetic, role: 'sub' }, { aesthetic_id: subAesthetic, role: 'sub' }, { aesthetic_id: mainAesthetic, role: 'main' }];
  assert.deepEqual(styleSelection(preferences, mainAesthetic, map), { main_style_id: 3, sub_style_ids: [5, 7], order: [3, 5, 7] });
  assert.deepEqual(styleSelection(preferences, thirdAesthetic, map), { main_style_id: 7, sub_style_ids: [3, 5], order: [3, 5, 7] });
  assert.deepEqual(styleSelection(preferences, mainAesthetic, new Map([[mainAesthetic, 3], [thirdAesthetic, 7]])), { main_style_id: 3, sub_style_ids: [7], order: [3, 7] });
  assert.equal(styleSelection(preferences, mainAesthetic, new Map()), null);
  assert.equal(weatherInput({ temperature_c: 20, precipitation_type: 'unknown', humidity: 120 }).precipitation_type, null);
  assert.equal(weatherInput({ temperature_c: 20, precipitation_type: 'unknown', humidity: 120 }).humidity, null);
  assert.equal(aiServerUrl({ AI_SERVER_BASE_URL: 'http://localhost:8000', AI_SERVER_SECRET: 's' }).href, 'http://localhost:8000/v1/recommend/daily');
  assert.equal(aiServerUrl({ AI_SERVER_BASE_URL: 'https://user:pw@ai.example.test', AI_SERVER_SECRET: 's' }), null);
  // 추천 전용 서버 주소가 있으면 그쪽으로 보낸다. 비어 있으면 기존 주소
  assert.equal(aiServerUrl({ AI_SERVER_BASE_URL: 'https://gpu.example.test', AI_RECOMMEND_BASE_URL: 'https://cpu.example.test',
    AI_SERVER_SECRET: 's' }).href, 'https://cpu.example.test/v1/recommend/daily');
  assert.equal(aiServerUrl({ AI_SERVER_BASE_URL: 'https://gpu.example.test', AI_RECOMMEND_BASE_URL: ' ', AI_SERVER_SECRET: 's' }).href,
    'https://gpu.example.test/v1/recommend/daily');
});

test('deterministic fallback does not repeat the best-scoring garment in every set', () => {
  const id = n => `00000000-0000-4000-8000-00000000000${n}`;
  const rows = [1, 2, 3].map(n => ({ id: id(n), category: 'top' })).concat([4, 5, 6].map(n => ({ id: id(n), category: 'bottom' })));
  // 4번 하의 점수가 가장 높다. 점수순으로만 고르면 3세트 모두 4번이 들어간다
  const scores = new Map([[id(1), 0.6], [id(2), 0.5], [id(3), 0.4], [id(4), 0.9], [id(5), 0.3], [id(6), 0.2]]);
  const outfits = combinations(rows, { temperature_c: 22, precipitation_type: 'none' }, 3, scores);
  assert.equal(outfits.length, 3);
  const used = outfits.flatMap(outfit => outfit.garment_ids);
  assert.equal(new Set(used).size, used.length, 'no garment is shared between sets');
  assert.ok(outfits[0].garment_ids.includes(id(4)), 'the best set still comes first');
});

test('deterministic fallback builds outfits from a dress-only wardrobe and does not report top/bottom missing', () => {
  const rows = [{ id: dressId, category: 'dress' }, { id: shoesId, category: 'shoes' }];
  const warm = { temperature_c: 22, precipitation_type: 'none' };
  const outfits = combinations(rows, warm, 3, new Map());
  assert.equal(outfits.length, 1); assert.deepEqual(outfits[0].garment_ids, [dressId, shoesId]);
  assert.deepEqual(missingCategories(rows, warm), []);
  const twoDresses = combinations([{ id: dressId, category: 'dress' }, { id: coatId, category: 'dress' }], warm, 3, new Map());
  assert.equal(twoDresses.length, 0, 'a lone dress is not padded into a two-dress outfit');
  const mixed = combinations([{ id: topId, category: 'top' }, { id: bottomId, category: 'bottom' }, { id: dressId, category: 'dress' }, { id: shoesId, category: 'shoes' }],
    warm, 3, new Map());
  assert.equal(mixed.length, 2);
  assert.ok(mixed.some(outfit => outfit.garment_ids.includes(dressId) && !outfit.garment_ids.includes(topId)));
  assert.deepEqual(missingCategories([{ id: dressId, category: 'dress' }], { temperature_c: 5 }), ['shoes', 'outerwear']);
});

test('wardrobe items send back the colors and details stored by the AI v1 analysis callback', () => {
  const row = { id: 'AAAAAAAA-0000-4000-8000-000000000001', category: 'top', attributes: { subcategory: 'knit', fit: 'oversized',
    colors: [{ hex: '#F2EDE4', ratio: 0.83 }, { hex: 'red', ratio: 0.1 }, { hex: '#000000', ratio: 2 }], details: ['button', 'Bad Detail'],
    aesthetic_scores: [{ aesthetic_id: mainAesthetic, score: 0.5 }] } };
  const item = wardrobeItem(row, [{ style_id: 3, score: 0.82 }]);
  assert.deepEqual(item, { item_id: 'aaaaaaaa-0000-4000-8000-000000000001', category: 'top', subcategory: 'knit',
    style_scores: [{ style_id: 3, score: 0.82 }], fit: 'oversized', colors: [{ hex: '#F2EDE4', ratio: 0.83 }], details: ['button'] });
  assert.equal('colors' in wardrobeItem({ id: row.id, category: 'top', attributes: {} }, []), false);
});
