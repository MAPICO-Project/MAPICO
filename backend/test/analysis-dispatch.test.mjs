import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler as createJobHandler } from '../api/v1/garment-batches/[batchId]/analysis-jobs.js';
import { createHandler as retryJobHandler } from '../api/v1/analysis-jobs/[jobId]/retry.js';
import { createHandler as getJobHandler } from '../api/v1/analysis-jobs/[jobId].js';
import { analyzeDispatchConfig, callbackUrl, callbackV1Secret, dispatchAnalysisJob, ANALYZE_TIMEOUT_MS } from '../lib/analysis-dispatch.js';

const requestId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const batchId = '33333333-3333-4333-8333-333333333333';
const jobId = '44444444-4444-4444-8444-444444444444';
const aiJobId = '88888888-8888-4888-8888-888888888888';
const aiSecret = 'fixture-ai-server-secret';
const service = 'fixture-server-secret-key-long-enough';
const callbackSecret = 'fixture-ai-callback-v1-secret-at-least-32-bytes';
const base = 'https://abcdefghijklmnopqrst.supabase.co';
const userEnv = { SUPABASE_URL: base, SUPABASE_PUBLISHABLE_KEY: 'publishable-test' };
const env = { ...userEnv, SUPABASE_SECRET_KEY: service, AI_SERVER_BASE_URL: 'https://ai.example/', AI_SERVER_SECRET: aiSecret,
  PUBLIC_API_BASE_URL: 'https://api.example', AI_CALLBACK_V1_SECRET: callbackSecret };
const createdAt = '2026-10-01T01:02:03.123456+00:00';
const items = [0, 1, 2, 3, 4, 5].map(n => ({ client_item_key: `item-${n}`, item_index: n, object_key: `${userId}/${batchId}/cutouts/item-${n}.png` }));

function job(status, overrides = {}) { return { id: jobId, batch_id: batchId, status, attempt: status === 'queued' ? 0 : 1, max_attempts: 3,
  stage: null, progress: 0, error_code: null, created_at: createdAt, updated_at: createdAt, completed_at: null, ...overrides }; }
function response(status, body) { return { status, headers: { get: () => null }, async json() { return body; }, async text() { return JSON.stringify(body); } }; }
function invoke(createHandler, { query, request, method = 'POST', useEnv = env }) {
  const result = { headers: {}, statusCode: 200 };
  const req = { method, headers: { authorization: 'Bearer header.payload.signature', 'idempotency-key': 'dispatch-key-1' }, query };
  const res = { setHeader(k, v) { result.headers[k] = v; }, status(v) { result.statusCode = v; return this; }, json(v) { result.body = v; return result; }, end() { return result; } };
  return createHandler({ env: useEnv, request, createRequestId: () => requestId, now: () => new Date('2026-10-01T03:00:00.000Z') })(req, res);
}
// ai: 'ok' | 'http' | 'hang' | 'mismatch'; storage: 'ok' | 'fail'
function stub(calls, { ai = 'ok', storage = 'ok', rpcJob = job('queued') } = {}) {
  return async (url, options = {}) => {
    const value = String(url); calls.push({ url: value, options });
    if (value.endsWith('/auth/v1/user')) return response(200, { id: userId });
    if (/\/rpc\/(create|retry)_my_analysis_job$/.test(value)) return response(200, rpcJob);
    if (value.endsWith('/rpc/begin_analysis_ai_dispatch')) return response(200, { dispatched: true, ai_job_id: aiJobId,
      job: job('running'), source_object_key: `${userId}/${batchId}/source.jpg`, items });
    if (value.includes('/storage/v1/object/sign/closet-private/')) return storage === 'ok'
      ? response(200, { signedURL: `/object/sign/closet-private/${userId}/${batchId}/source.jpg?token=src` }) : response(500, {});
    if (value.includes('/storage/v1/object/upload/sign/closet-private/')) {
      const path = value.split('/upload/sign/closet-private/')[1];
      return response(200, { url: `/object/upload/sign/closet-private/${path}?token=up-${path.slice(-5)}` });
    }
    if (value === 'https://ai.example/v1/analyze') {
      if (ai === 'hang') return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      if (ai === 'http') return response(503, { detail: 'down' });
      return response(200, { job_id: ai === 'mismatch' ? jobId : aiJobId, job_status: 'queued' });
    }
    if (value.endsWith('/rpc/finish_analysis_ai_dispatch')) {
      const args = JSON.parse(options.body);
      return response(200, { job: args.p_accepted ? job('running') : job('failed', { error_code: args.p_error_code, completed_at: createdAt }) });
    }
    if (value.endsWith('/rpc/expire_analysis_ai_dispatch')) return response(200, { expired: true, job: job('failed', { error_code: 'WORKER_TIMEOUT' }) });
    if (value.includes('/rest/v1/analysis_jobs')) return response(200, [job('running')]);
    assert.fail(`unexpected ${value}`);
  };
}

test('AI v1 dispatch: create leases the job, mints source and six upload URLs and sends the analyze request', async () => {
  const calls = [];
  const result = await invoke(createJobHandler, { query: { batchId }, request: stub(calls) });
  assert.equal(result.statusCode, 202); assert.equal(result.body.status, 'running'); assert.equal(result.body.attempt, 1);
  const ai = calls.find(call => call.url === 'https://ai.example/v1/analyze');
  assert.equal(ai.options.headers['X-AI-Server-Secret'], aiSecret);
  const body = JSON.parse(ai.options.body);
  assert.equal(body.job_id, aiJobId);
  assert.equal(body.image_url, `${base}/storage/v1/object/sign/closet-private/${userId}/${batchId}/source.jpg?token=src`);
  assert.equal(body.callback_url, 'https://api.example/api/internal/ai/analysis-result');
  assert.equal(body.items.length, 6); assert.equal('category' in body, false);
  assert.deepEqual(body.items[2], { client_item_key: 'item-2', path: `${userId}/${batchId}/cutouts/item-2.png`,
    upload_url: `${base}/storage/v1/object/upload/sign/closet-private/${userId}/${batchId}/cutouts/item-2.png?token=up-2.png` });
  const uploads = calls.filter(call => call.url.includes('/upload/sign/'));
  assert.equal(uploads.length, 6); assert.ok(uploads.every(call => call.options.headers['x-upsert'] === 'true' && call.options.headers.apikey === service));
  const begin = calls.find(call => call.url.endsWith('/rpc/begin_analysis_ai_dispatch'));
  assert.deepEqual(JSON.parse(begin.options.body), { p_job_id: jobId, p_lease_seconds: 900 });
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), { p_ai_job_id: aiJobId, p_accepted: true, p_error_code: null });
  const text = JSON.stringify(result.body);
  for (const secret of [aiSecret, service, callbackSecret, 'token=']) assert.equal(text.includes(secret), false);
});

test('AI v1 dispatch failures end the attempt with a retryable code and still answer 202', async () => {
  for (const [options, code] of [[{ ai: 'http' }, 'MODEL_UNAVAILABLE'], [{ ai: 'mismatch' }, 'MODEL_UNAVAILABLE'],
    [{ storage: 'fail' }, 'STORAGE_UNAVAILABLE']]) {
    const calls = [];
    const result = await invoke(retryJobHandler, { query: { jobId }, request: stub(calls, options) });
    assert.equal(result.statusCode, 202); assert.equal(result.body.status, 'failed'); assert.equal(result.body.retryable, true);
    assert.equal(result.body.error.code, 'ANALYSIS_FAILED');
    assert.equal(JSON.parse(calls.at(-1).options.body).p_error_code, code);
  }
});

test('AI v1 dispatch timeout aborts the wait but keeps the job running so a late AI result is still accepted', async () => {
  const calls = []; const started = Date.now();
  const result = await dispatchAnalysisJob({ env, request: stub(calls, { ai: 'hang' }), requestId, jobId, timeoutMs: 30 });
  assert.ok(Date.now() - started < 2000);
  assert.equal(result.job.status, 'running');
  const finish = JSON.parse(calls.at(-1).options.body);
  assert.equal(finish.p_accepted, true); assert.equal(finish.p_error_code ?? null, null);
});

test('AI v1 dispatch returns to the app quickly even while Modal is starting', () => {
  assert.ok(ANALYZE_TIMEOUT_MS <= 3000);
});

test('without the full AI v1 configuration create keeps the old queued behaviour and calls nothing extra', async () => {
  for (const useEnv of [userEnv, { ...env, AI_SERVER_BASE_URL: '' }, { ...env, AI_CALLBACK_V1_SECRET: 'short' },
    { ...env, PUBLIC_API_BASE_URL: 'http://api.example' }, { ...env, SUPABASE_SECRET_KEY: '' }]) {
    const calls = [];
    const result = await invoke(createJobHandler, { query: { batchId }, request: stub(calls), useEnv });
    assert.equal(result.statusCode, 202); assert.equal(result.body.status, 'queued');
    assert.deepEqual(calls.map(call => new URL(call.url).pathname), ['/auth/v1/user', '/rest/v1/rpc/create_my_analysis_job']);
  }
});

test('a replayed create of a job that is no longer queued does not dispatch again', async () => {
  const calls = [];
  const result = await invoke(createJobHandler, { query: { batchId }, request: stub(calls, { rpcJob: job('running') }) });
  assert.equal(result.body.status, 'running'); assert.equal(calls.some(call => call.url.includes('begin_analysis_ai_dispatch')), false);
});

test('job GET turns an expired AI v1 lease into a retryable WORKER_TIMEOUT failure', async () => {
  const calls = [];
  const result = await invoke(getJobHandler, { method: 'GET', query: { jobId }, request: stub(calls) });
  assert.equal(result.statusCode, 200); assert.equal(result.body.status, 'failed'); assert.equal(result.body.retryable, true);
  const withoutAi = await invoke(getJobHandler, { method: 'GET', query: { jobId }, request: stub([]), useEnv: userEnv });
  assert.equal(withoutAi.body.status, 'running');
});

test('callback URL accepts https origins and localhost http only', () => {
  assert.equal(callbackUrl({ PUBLIC_API_BASE_URL: 'http://localhost:3000' }), 'http://localhost:3000/api/internal/ai/analysis-result');
  for (const value of ['http://api.example', 'https://api.example/base', 'https://user:pw@api.example', 'https://api.example/?x=1', 'nope']) {
    assert.equal(callbackUrl({ PUBLIC_API_BASE_URL: value }), null, value);
  }
  assert.equal(analyzeDispatchConfig({ ...env, AI_SERVER_SECRET: '' }), null);
  assert.equal(String(analyzeDispatchConfig(env).analyzeUrl), 'https://ai.example/v1/analyze');
});

test('the v1 callback key falls back to the AI team name AI_CALLBACK_HMAC_SECRET', () => {
  const { AI_CALLBACK_V1_SECRET, ...withoutV1 } = env;
  const shared = 'fixture-shared-hmac-secret-at-least-32-bytes';
  assert.equal(callbackV1Secret({ ...withoutV1, AI_CALLBACK_HMAC_SECRET: shared }), shared);
  assert.ok(analyzeDispatchConfig({ ...withoutV1, AI_CALLBACK_HMAC_SECRET: shared }));
  assert.equal(callbackV1Secret({ ...env, AI_CALLBACK_HMAC_SECRET: shared }), callbackSecret);
  assert.equal(callbackV1Secret({ ...withoutV1, AI_CALLBACK_HMAC_SECRET: 'short' }), null);
  assert.equal(analyzeDispatchConfig(withoutV1), null);
});

test('AI v1 dispatch signs the source and creates every cutout upload URL at the same time', async () => {
  const calls = []; const base = stub(calls); let inFlight = 0; let peak = 0;
  const request = async (url, options) => {
    if (!String(url).includes('/storage/v1/object/')) return base(url, options);
    inFlight += 1; peak = Math.max(peak, inFlight);
    await new Promise(resolve => setTimeout(resolve, 10));
    inFlight -= 1; return base(url, options);
  };
  const result = await dispatchAnalysisJob({ env, request, requestId, jobId, timeoutMs: 1000 });
  assert.equal(result.job.status, 'running');
  assert.ok(peak >= 2, `storage calls ran one by one (peak ${peak})`);
  const sent = JSON.parse(calls.find(call => call.url === 'https://ai.example/v1/analyze').options.body);
  assert.deepEqual(sent.items.map(item => item.path), items.map(item => item.object_key));
});
