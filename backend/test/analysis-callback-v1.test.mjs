import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createHandler } from '../api/internal/ai/analysis-result.js';

const requestId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const batchId = '33333333-3333-4333-8333-333333333333';
const jobId = '44444444-4444-4444-8444-444444444444';
const eventId = '55555555-5555-4555-8555-555555555555';
const lease = '66666666-6666-4666-8666-666666666666';
const aiJobId = '88888888-8888-4888-8888-888888888888';
const secret = 'fixture-ai-callback-v1-secret-at-least-32-bytes';
const service = 'fixture-server-secret-key-long-enough';
const timestamp = '1790823600';
const env = { SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'publishable-test',
  SUPABASE_SECRET_KEY: service, AI_CALLBACK_V1_SECRET: secret, AI_CALLBACK_HMAC_SECRET: 'old-worker-secret-that-is-at-least-32-bytes' };
const cutout = n => `${userId}/${batchId}/cutouts/item-${n}.png`;
const embedding = Array.from({ length: 768 }, (_, i) => (i % 2 ? -1 : 1) / Math.sqrt(768));

// AI app/schemas.py AnalyzedItem을 model_dump_json한 모양(모든 키가 있다).
function item(overrides = {}) {
  return { client_item_key: 'item-0', cutout_path: cutout(0), bbox: [0.08, 0.12, 0.52, 0.61], category: 'top', subcategory: 'knit',
    category_candidates: [{ category: 'top', subcategory: 'knit', score: 0.71 }, { category: 'outerwear', subcategory: 'cardigan', score: 0.06 },
      { category: 'top', subcategory: 'not_a_subcategory', score: 0.05 }],
    colors: [{ hex: '#f2ede4', ratio: 0.83 }, { hex: '#C9BFB1', ratio: 0.17 }], pattern: 'solid',
    style_scores: [{ style_id: 3, score: 0.82 }, { style_id: 1, score: 0.31 }, { style_id: 3, score: 0.5 }],
    fit: 'oversized', off_shoulder: true, sleeve: 'long', material: 'knit', details: ['button', 'Bad Detail'], embedding, ...overrides };
}
function payload(overrides = {}) {
  return { job_id: aiJobId, result_status: 'succeeded', model_version: 'marqo-fashion-siglip+deepfashion2-yolov8s-seg',
    embedding_model: 'marqo-fashion-siglip', items: [item()], errors: [], ...overrides };
}
function response(status, body, headers = {}) { const bytes = body instanceof Uint8Array ? body : null; return { status,
  headers: { get: name => headers[name.toLowerCase()] ?? null }, async json() { if (bytes) throw Error('no json'); return body; },
  async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); } }; }
function sign(raw, ts = timestamp, key = secret) { return `sha256=${createHmac('sha256', key).update(`${ts}.`).update(raw).digest('hex')}`; }
function invoke({ value = payload(), raw, signature, request, headers = {}, useEnv = env } = {}) {
  const rawBody = raw ?? Buffer.from(JSON.stringify(value));
  const result = { headers: {}, statusCode: 200 };
  const req = { method: 'POST', query: {}, headers: { 'x-ai-timestamp': timestamp, 'x-ai-signature': signature ?? sign(rawBody), ...headers } };
  const res = { setHeader(k, v) { result.headers[k] = v; }, status(v) { result.statusCode = v; return this; }, json(v) { result.body = v; return result; } };
  return createHandler({ env: useEnv, request, rawBody, createRequestId: () => requestId, now: () => new Date(Number(timestamp) * 1000) })(req, res);
}
const dispatchRow = { ai_job_id: aiJobId, job_id: jobId, user_id: userId, batch_id: batchId, attempt: 1, lease_token: lease, event_id: eventId,
  status: 'accepted', items: [0, 1, 2, 3, 4, 5].map(n => ({ client_item_key: `item-${n}`, item_index: n, object_key: cutout(n) })) };
function stub(calls, { dispatch = dispatchRow, inspect, job = {} } = {}) {
  return async (url, options) => {
    const value = String(url); calls.push({ url: value, options });
    if (value.endsWith('/rpc/get_analysis_ai_dispatch')) return dispatch ? response(200, dispatch) : response(400, { message: 'job_not_found' });
    if (value.endsWith('/rpc/inspect_analysis_callback')) return response(200, inspect ?? { replayed: false, job: { id: jobId, user_id: userId,
      batch_id: batchId, status: 'running', attempt: 1, lease_token: lease, lease_expires_at: '2026-10-01T03:10:00.000Z', ...job } });
    if (value.endsWith('/rpc/get_analysis_cutout_fence')) return response(200, { object_id: '77777777-7777-4777-8777-777777777777',
      object_updated_at: '2026-10-01T03:01:00.000Z' });
    if (value.includes('/storage/v1/object/authenticated/')) return response(206, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      { 'content-type': 'image/png', 'content-range': 'bytes 0-7/321' });
    if (value.endsWith('/rpc/apply_analysis_ai_result')) return response(200, { job_id: jobId, event_id: eventId, applied: true, ai_job_id: aiJobId });
    assert.fail(`unexpected ${value}`);
  };
}
const noNetwork = async url => assert.fail(`network ${url}`);
const rpcArgs = (calls, name) => JSON.parse(calls.find(call => call.url.endsWith(`/rpc/${name}`)).options.body);

test('AI의 모자 판정은 세부 종류를 비운 모자 초안으로 저장한다', async () => {
  const calls = [];
  const value = payload({ items: [item({ category: 'accessory', subcategory: 'hat', category_candidates: [] })] });
  const result = await invoke({ value, request: stub(calls) });
  assert.equal(result.statusCode, 200);
  const { attributes } = rpcArgs(calls, 'apply_analysis_ai_result').p_items[0];
  assert.equal(attributes.category, 'hat');
  assert.equal(attributes.subcategory, null);
});

test('AI v1 callback: valid signed result is mapped server-side and applied through the service-only RPC', async () => {
  const calls = []; const result = await invoke({ request: stub(calls) });
  assert.equal(result.statusCode, 200); assert.deepEqual(result.body, { job_id: aiJobId, applied: true });
  assert.deepEqual(rpcArgs(calls, 'inspect_analysis_callback').p_event_id, eventId);
  assert.equal(rpcArgs(calls, 'inspect_analysis_callback').p_attempt, 1);
  const args = rpcArgs(calls, 'apply_analysis_ai_result');
  assert.equal(args.p_ai_job_id, aiJobId); assert.equal(args.p_status, 'succeeded'); assert.match(args.p_payload_hash, /^[0-9a-f]{64}$/);
  assert.deepEqual(args.p_model_versions, { model: 'marqo-fashion-siglip+deepfashion2-yolov8s-seg', embedding: 'marqo-fashion-siglip' });
  assert.equal(args.p_embedding_model, 'marqo-fashion-siglip'); assert.deepEqual(Object.keys(args.p_embeddings), ['0']);
  assert.equal(args.p_embeddings['0'].length, 768);
  const stored = args.p_items[0];
  assert.equal(stored.mask_object_key, cutout(0)); assert.equal(stored.item_index, 0); assert.equal(stored.content_type, 'image/png');
  assert.equal(stored.byte_size, 321); assert.equal(stored.confidence, null); assert.equal('embedding' in stored, false);
  assert.deepEqual(stored.attributes, { category: 'top', subcategory: 'knit',
    category_candidates: [{ category: 'top', subcategory: 'knit', score: 0.71 }, { category: 'outerwear', subcategory: 'cardigan', score: 0.06 }],
    colors: [{ hex: '#F2EDE4', ratio: 0.83 }, { hex: '#C9BFB1', ratio: 0.17 }], color_hex: '#F2EDE4', pattern: 'solid',
    style_scores: [{ style_id: 1, score: 0.31 }, { style_id: 3, score: 0.82 }], fit: 'oversized', sleeve: 'long', off_shoulder: true,
    material: 'knit', details: ['button'] });
  for (const call of calls) assert.equal(call.options.headers.apikey, service);
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test('AI v1 callback: bad signature, stale timestamp, missing prefix and old-secret signature stop before network', async () => {
  const raw = Buffer.from(JSON.stringify(payload()));
  assert.equal((await invoke({ raw: Buffer.from(JSON.stringify(payload({ result_status: 'failed' }))), signature: sign(raw), request: noNetwork })).statusCode, 401);
  assert.equal((await invoke({ headers: { 'x-ai-timestamp': String(Number(timestamp) - 301) }, request: noNetwork })).statusCode, 401);
  assert.equal((await invoke({ signature: sign(raw).slice(7), raw, request: noNetwork })).statusCode, 401);
  assert.equal((await invoke({ signature: sign(raw, timestamp, env.AI_CALLBACK_HMAC_SECRET), raw, request: noNetwork })).statusCode, 401);
  const unconfigured = await invoke({ request: noNetwork, useEnv: { ...env, AI_CALLBACK_V1_SECRET: '', AI_CALLBACK_HMAC_SECRET: '' } });
  assert.equal(unconfigured.statusCode, 503); assert.equal(unconfigured.body.error.code, 'INTERNAL_INTEGRATION_NOT_CONFIGURED');
});

test('AI v1 callback: an identical replay returns applied=false before job and Storage checks', async () => {
  const calls = [];
  const result = await invoke({ request: stub(calls, { inspect: { replayed: true, response: { applied: true } } }) });
  assert.equal(result.statusCode, 200); assert.deepEqual(result.body, { job_id: aiJobId, applied: false });
  assert.deepEqual(calls.map(call => new URL(call.url).pathname.split('/').pop()), ['get_analysis_ai_dispatch', 'inspect_analysis_callback']);
});

test('AI v1 callback: unknown job is 404 and an ended lease is 409 without applying', async () => {
  const unknown = await invoke({ request: stub([], { dispatch: null }) });
  assert.equal(unknown.statusCode, 404); assert.equal(unknown.body.error.code, 'ANALYSIS_JOB_NOT_FOUND');
  for (const job of [{ status: 'failed' }, { attempt: 2 }, { lease_token: '99999999-9999-4999-8999-999999999999' },
    { lease_expires_at: '2026-10-01T02:59:00.000Z' }]) {
    const calls = []; const result = await invoke({ request: stub(calls, { job }) });
    assert.equal(result.statusCode, 409); assert.equal(calls.some(call => call.url.endsWith('apply_analysis_ai_result')), false);
  }
});

test('AI v1 callback: item keys and cutout paths must match the dispatched upload targets', async () => {
  for (const bad of [item({ client_item_key: 'item-9' }), item({ cutout_path: cutout(1) }),
    item({ cutout_path: `${userId}/other-batch/cutouts/item-0.png` })]) {
    const calls = []; const result = await invoke({ value: payload({ items: [bad] }), request: stub(calls) });
    assert.equal(result.statusCode, 422); assert.equal(calls.some(call => call.url.endsWith('apply_analysis_ai_result')), false);
  }
  const duplicate = await invoke({ value: payload({ items: [item(), item()] }), request: noNetwork });
  assert.equal(duplicate.statusCode, 422);
});

test('AI v1 callback: out-of-list subcategory and hidden values become null, labels outside the seven move to ai_category', async () => {
  const calls = [];
  const value = payload({ items: [item({ subcategory: 'tshirt_maybe', fit: 'baggy', sleeve: 'three_quarter', material: 'Wool!' }),
    item({ client_item_key: 'item-1', cutout_path: cutout(1), category: 'swimwear', subcategory: 'bikini', embedding: null })] });
  const result = await invoke({ value, request: stub(calls) });
  assert.equal(result.statusCode, 200);
  const [first, second] = rpcArgs(calls, 'apply_analysis_ai_result').p_items;
  assert.equal(first.attributes.subcategory, null);
  for (const key of ['fit', 'sleeve', 'material']) assert.equal(key in first.attributes, false);
  assert.equal(second.attributes.category, null); assert.equal(second.attributes.ai_category, 'swimwear');
  assert.equal(second.attributes.subcategory, null); assert.equal(second.item_index, 1);
  assert.deepEqual(Object.keys(rpcArgs(calls, 'apply_analysis_ai_result').p_embeddings), ['0']);
});

test('AI v1 callback: a wrong embedding length, non-finite values or a missing model id reject the whole result', async () => {
  for (const value of [payload({ items: [item({ embedding: embedding.slice(1) })] }),
    payload({ items: [item({ embedding: [...embedding.slice(1), 2] })] }),
    payload({ items: [item({ embedding: [...embedding.slice(1), 'x'] })] }),
    payload({ items: [item({ embedding: embedding.slice(0, 512) })] }),
    payload({ items: [item({ embedding: [...embedding.slice(1), 1.0005] })] }),
    payload({ embedding_model: 'fashion-clip-vitb32' }),
    payload({ embedding_model: null })]) {
    const result = await invoke({ value, request: noNetwork });
    assert.equal(result.statusCode, 422);
  }
});

test('AI v1 callback: result_status counts follow the old contract and error messages lose URLs', async () => {
  assert.equal((await invoke({ value: payload({ result_status: 'failed' }), request: noNetwork })).statusCode, 422);
  assert.equal((await invoke({ value: payload({ errors: [{ code: 'STORAGE_UNAVAILABLE', message: 'x', client_item_key: 'item-1' }] }), request: noNetwork })).statusCode, 422);
  const calls = [];
  const failed = payload({ result_status: 'failed', items: [], embedding_model: null,
    errors: [{ code: 'STORAGE_UNAVAILABLE', message: '사진 다운로드 실패: https://x.supabase.co/storage/v1/object/sign/a?token=secret-token', client_item_key: null }] });
  const result = await invoke({ value: failed, request: stub(calls) });
  assert.equal(result.statusCode, 200);
  const args = rpcArgs(calls, 'apply_analysis_ai_result');
  assert.deepEqual(args.p_errors, [{ code: 'STORAGE_UNAVAILABLE', message: '사진 다운로드 실패: <url>', client_item_key: null }]);
  assert.deepEqual(args.p_items, []); assert.equal(args.p_embedding_model, null);
});

// Modal의 두 배포본은 모두 app/callback.py의 _to_be_payload로 항목을 감싼다.
function workerFormat(value = payload()) {
  return { job_id: value.job_id, event_id: null, attempt: null, lease_token: null, status: value.result_status,
    model_versions: { analysis: value.model_version }, embedding_model: value.embedding_model,
    items: value.items.map(({ client_item_key, cutout_path, style_scores, ...rest }, idx) => ({ client_item_key, mask_object_key: cutout_path,
      item_index: idx, attributes: { ...rest, color_hex: rest.colors[0]?.hex ?? null, formality: null, activity: null, warmth: null,
        aesthetic_scores: style_scores } })), errors: value.errors };
}
function invokeWorker({ value = workerFormat(), key = env.AI_CALLBACK_HMAC_SECRET, useEnv = env, request }) {
  const raw = Buffer.from(JSON.stringify(value)); const result = { headers: {}, statusCode: 200 };
  const req = { method: 'POST', query: {}, headers: { 'x-worker-timestamp': timestamp, 'x-worker-signature': sign(raw, timestamp, key) } };
  const res = { setHeader(k, v) { result.headers[k] = v; }, status(v) { result.statusCode = v; return this; }, json(v) { result.body = v; return result; } };
  return createHandler({ env: useEnv, request, rawBody: raw, createRequestId: () => requestId, now: () => new Date(Number(timestamp) * 1000) })(req, res);
}

function modalFormat(value) {
  const { status, ...body } = workerFormat(value);
  return { ...body, result_status: status };
}

function assertSameStorageArgs(calls, v1Calls) {
  const actual = rpcArgs(calls, 'apply_analysis_ai_result');
  const expected = rpcArgs(v1Calls, 'apply_analysis_ai_result');
  // 서명한 원문이 다르므로 저장 인자 중 원문 해시만 다르다.
  assert.notEqual(actual.p_payload_hash, expected.p_payload_hash);
  assert.deepEqual({ ...actual, p_payload_hash: expected.p_payload_hash }, expected);
  assert.deepEqual(actual.p_embeddings['0'], embedding);
}

test('Modal 90e46f6의 x-ai 서명과 중첩 항목을 받아 v1과 같은 저장 인자를 만든다', async () => {
  const calls = []; const v1Calls = [];
  const value = modalFormat();
  const result = await invoke({ value, request: stub(calls) });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.body, { job_id: aiJobId, applied: true });
  await invoke({ request: stub(v1Calls) });
  assertSameStorageArgs(calls, v1Calls);
  const retryCalls = [];
  const retry = await invoke({ value, request: stub(retryCalls, { inspect: { replayed: true } }) });
  assert.deepEqual(retry.body, { job_id: aiJobId, applied: false });
  assert.equal(retryCalls.some(call => call.url.endsWith('/rpc/apply_analysis_ai_result')), false);
});

test('Modal의 항목 없는 실패 결과도 저장한다', async () => {
  const calls = [];
  const value = modalFormat(payload({ result_status: 'failed', items: [], errors: [{ code: 'STORAGE_UNAVAILABLE' }] }));
  const result = await invoke({ value, request: stub(calls) });
  assert.equal(result.statusCode, 200);
  assert.equal(rpcArgs(calls, 'apply_analysis_ai_result').p_status, 'failed');
});

test('Modal의 잘못된 서명과 모순된 상태, 잘못된 특징값을 DB 조회 전에 거절한다', async () => {
  const value = modalFormat();
  assert.equal((await invoke({ value, signature: sign(Buffer.from('other')), request: noNetwork })).statusCode, 401);
  assert.equal((await invoke({ value: { ...value, status: 'failed' }, request: noNetwork })).statusCode, 422);
  value.items[0].attributes.embedding = [0];
  assert.equal((await invoke({ value, request: noNetwork })).statusCode, 422);
});

test('AI v1 callback: 예전 Modal 형식(x-worker 서명, status, attributes)도 v1과 같게 저장한다', async () => {
  const workerEnv = { ...env, AI_CALLBACK_V1_SECRET: '' };
  const v1Calls = []; await invoke({ request: stub(v1Calls), useEnv: { ...workerEnv, AI_CALLBACK_V1_SECRET: env.AI_CALLBACK_HMAC_SECRET },
    signature: sign(Buffer.from(JSON.stringify(payload())), timestamp, env.AI_CALLBACK_HMAC_SECRET) });
  const calls = []; const result = await invokeWorker({ request: stub(calls), useEnv: workerEnv });
  assert.equal(result.statusCode, 200); assert.deepEqual(result.body, { job_id: aiJobId, applied: true });
  assertSameStorageArgs(calls, v1Calls);
});

test('AI v1 callback: 예전 형식도 서명이 틀리면 네트워크 전에 거절하고, 필수 구조가 틀리면 422로 거절한다', async () => {
  assert.equal((await invokeWorker({ key: 'wrong-secret-that-is-at-least-32-bytes-long', useEnv: { ...env, AI_CALLBACK_V1_SECRET: '' },
    request: noNetwork })).statusCode, 401);
  const broken = workerFormat(); delete broken.items[0].attributes.bbox;
  const calls = [];
  assert.equal((await invokeWorker({ value: broken, useEnv: { ...env, AI_CALLBACK_V1_SECRET: '' }, request: stub(calls) })).statusCode, 422);
  assert.equal(calls.length, 0);
});

test('AI v1 callback: 누끼 여러 벌의 Storage 확인을 한꺼번에 하고 저장 순서는 항목 순서를 지킨다', async () => {
  const calls = []; const base = stub(calls); let inFlight = 0; let peak = 0;
  const request = async (url, options) => {
    const value = String(url);
    if (!value.endsWith('/rpc/get_analysis_cutout_fence') && !value.includes('/storage/v1/object/authenticated/')) return base(url, options);
    inFlight += 1; peak = Math.max(peak, inFlight);
    await new Promise(resolve => setTimeout(resolve, 10));
    inFlight -= 1; return base(url, options);
  };
  const value = payload({ items: [item(), item({ client_item_key: 'item-1', cutout_path: cutout(1) })] });
  const result = await invoke({ value, request });
  assert.equal(result.statusCode, 200);
  assert.ok(peak >= 3, `storage checks ran one by one (peak ${peak})`);
  assert.deepEqual(rpcArgs(calls, 'apply_analysis_ai_result').p_items.map(stored => stored.item_index), [0, 1]);
});
