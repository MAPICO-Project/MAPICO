// AI 서버 v1 분석 콜백(2026-12-02 이슈 #3). AI 계약: My-fit-core-ai app/schemas.py AnalyzeResult, app/callback.py.
// 인증: X-AI-Timestamp(유닉스 초, ±300초) + X-AI-Signature: sha256=<hex HMAC-SHA256(키, timestamp + "." + 원본 바이트)>.
// 키는 AI_CALLBACK_V1_SECRET이다. 값이 없으면 AI 서버와 같은 이름인 AI_CALLBACK_HMAC_SECRET을 쓴다.
// 내부 값(event_id·attempt·lease_token)은 AI가 보내지 않는다. 백엔드가 보낼 때 저장한 dispatch 행에서 꺼낸다.
// 저장은 기존 apply_analysis_result를 감싼 apply_analysis_ai_result 하나로 한다(작업·초안·자산·배치·임베딩이 한 트랜잭션).
// Modal은 항목을 items[].attributes에 담는다. 원문 서명을 확인한 뒤 v1 형식으로 변환해 검증한다.
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { baseHeaders, failure } from './errors.js';
import { imageMetadata, rawBody } from './analysis-callback.js';
import { callbackV1Secret } from './analysis-dispatch.js';
import { createInternalClient } from './supabase-internal.js';
import { categorySet, productPrediction, subcategoryAllowed } from './taxonomy.js';
import { isOverlapRejection, parseOverlaps } from './analysis-overlaps.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CATEGORIES = categorySet();
const STATUSES = new Set(['succeeded', 'partial_failed', 'failed']);
const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const EMBEDDING_MODEL = 'marqo-fashion-siglip';
export const EMBEDDING_DIMENSIONS = 768;
export const MAX_V1_BODY = 262144;

function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function unit(value) { return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1; }
function label(value) { return typeof value === 'string' && [...value].length >= 1 && [...value].length <= 40 && !/[\u0000-\u001f\u007f]/.test(value); }
function optionalKey(value) { return typeof value === 'string' && KEY.test(value) ? value : null; }
// 오류 메시지에 업로드 URL(토큰 포함)이 섞일 수 있다(AI analyze.py: "누끼 업로드 실패: {e}"). URL을 지우고 줄인다.
function safeMessage(value) { return typeof value === 'string' ? value.replace(/https?:\/\/\S+/g, '<url>').slice(0, 500) : ''; }

// 선택 필드는 형식이 틀리면 버린다(null = 모름). 필수 구조(job_id·상태·항목 키·경로·bbox·category·embedding)가 틀리면 전체 거절.
function itemAttributes(item) {
  const attributes = CATEGORIES.has(item.category)
    ? productPrediction(item.category, item.subcategory)
    : { category: null, subcategory: null, ai_category: item.category };
  if (Array.isArray(item.category_candidates)) {
    const candidates = item.category_candidates.filter(c => object(c) && CATEGORIES.has(c.category) && typeof c.subcategory === 'string' &&
      subcategoryAllowed(c.category, c.subcategory) && unit(c.score)).slice(0, 5)
      .map(c => ({ category: c.category, subcategory: c.subcategory, score: c.score }));
    if (candidates.length) attributes.category_candidates = candidates;
  }
  if (Array.isArray(item.colors)) {
    const colors = item.colors.filter(c => object(c) && typeof c.hex === 'string' && /^#[0-9A-Fa-f]{6}$/.test(c.hex) && unit(c.ratio))
      .slice(0, 5).map(c => ({ hex: c.hex.toUpperCase(), ratio: c.ratio }));
    if (colors.length) { attributes.colors = colors; attributes.color_hex = colors[0].hex; }
  }
  const pattern = optionalKey(item.pattern); if (pattern) attributes.pattern = pattern;
  if (Array.isArray(item.style_scores)) {
    const best = new Map();
    for (const s of item.style_scores) {
      if (object(s) && Number.isInteger(s.style_id) && s.style_id >= 1 && s.style_id <= 999 && unit(s.score)) {
        best.set(s.style_id, Math.max(best.get(s.style_id) ?? 0, s.score));
      }
    }
    // SQL(apply_analysis_ai_result)이 aesthetics.style_id로 aesthetic_scores로 바꾼다.
    attributes.style_scores = [...best].sort(([a], [b]) => a - b).map(([style_id, score]) => ({ style_id, score }));
  }
  if (['oversized', 'regular', 'slim'].includes(item.fit)) attributes.fit = item.fit;
  if (['short', 'long'].includes(item.sleeve)) attributes.sleeve = item.sleeve;
  if (typeof item.off_shoulder === 'boolean') attributes.off_shoulder = item.off_shoulder;
  const material = optionalKey(item.material); if (material) attributes.material = material;
  if (Array.isArray(item.details)) {
    const details = [...new Set(item.details.filter(d => typeof d === 'string' && KEY.test(d)))].slice(0, 20);
    if (details.length) attributes.details = details;
  }
  return attributes;
}

function validEmbedding(value) {
  return Array.isArray(value) && value.length === EMBEDDING_DIMENSIONS &&
    value.every(n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1);
}

// Modal 90e46f6은 status를 result_status로 바꿨지만 model_versions와 중첩 항목은 유지했다.
export function workerPayload(value) {
  if (!object(value) || value.model_version !== undefined || !object(value.model_versions)) return value;
  if (value.result_status !== undefined && value.status !== undefined && value.result_status !== value.status) return null;
  const status = value.result_status === undefined ? value.status : value.result_status;
  const items = Array.isArray(value.items) ? value.items.map(item => {
    if (!object(item) || !object(item.attributes)) return item;
    const { aesthetic_scores: styleScores, color_hex: _hex, formality: _f, activity: _a, warmth: _w, ...attributes } = item.attributes;
    return { ...attributes, style_scores: styleScores, client_item_key: item.client_item_key, cutout_path: item.mask_object_key };
  }) : value.items;
  return { job_id: value.job_id, result_status: status, model_version: value.model_versions.analysis,
    embedding_model: value.embedding_model, items, errors: value.errors, overlaps: value.overlaps };
}

// 결과: { body } 또는 null(422). 항목 키·경로는 보낸 업로드 대상과 정확히 맞아야 한다.
export function parseV1Payload(value) {
  if (!object(value) || typeof value.job_id !== 'string' || !UUID.test(value.job_id) || !STATUSES.has(value.result_status) ||
      typeof value.model_version !== 'string' || value.model_version.length < 1 || value.model_version.length > 100 ||
      /[\u0000-\u001f\u007f]/.test(value.model_version) ||
      (value.embedding_model !== undefined && value.embedding_model !== null && value.embedding_model !== EMBEDDING_MODEL)) return null;
  const items = value.items ?? []; const errors = value.errors ?? [];
  if (!Array.isArray(items) || items.length > 6 || !Array.isArray(errors) || errors.length > 12) return null;
  const status = value.result_status;
  if ((status === 'succeeded' && (items.length < 1 || errors.length !== 0)) ||
      (status === 'partial_failed' && (items.length < 1 || errors.length < 1)) ||
      (status === 'failed' && (items.length !== 0 || errors.length < 1))) return null;
  const parsedItems = []; const keys = new Set();
  for (const item of items) {
    if (!object(item) || typeof item.client_item_key !== 'string' || item.client_item_key.length < 1 || item.client_item_key.length > 80 ||
        keys.has(item.client_item_key) || typeof item.cutout_path !== 'string' || item.cutout_path.length < 1 || item.cutout_path.length > 1024 ||
        !Array.isArray(item.bbox) || item.bbox.length !== 4 || !item.bbox.every(unit) ||
        item.bbox[0] >= item.bbox[2] || item.bbox[1] >= item.bbox[3] || !label(item.category)) return null;
    if (item.embedding !== undefined && item.embedding !== null && (!validEmbedding(item.embedding) || typeof value.embedding_model !== 'string')) return null;
    keys.add(item.client_item_key);
    parsedItems.push({ client_item_key: item.client_item_key, cutout_path: item.cutout_path, bbox: item.bbox,
      attributes: itemAttributes(item), embedding: item.embedding ?? null });
  }
  const parsedErrors = [];
  for (const error of errors) {
    if (!object(error) || typeof error.code !== 'string' || !/^[A-Z][A-Z0-9_]{0,99}$/.test(error.code) ||
        (error.client_item_key !== undefined && error.client_item_key !== null &&
          (typeof error.client_item_key !== 'string' || error.client_item_key.length > 80))) return null;
    parsedErrors.push({ code: error.code, message: safeMessage(error.message), client_item_key: error.client_item_key ?? null });
  }
  // 겹침 반려(2026-12-02 이슈 #11): overlaps는 선택 필드다. 있으면 엄격히 검사한다(틀리면 422).
  // 반려 결과(failed + errors[0].code=GARMENTS_OVERLAP)가 아니면 검사만 하고 저장하지 않는다.
  const overlaps = parseOverlaps(value.overlaps);
  if (!overlaps) return null;
  return { job_id: value.job_id.toLowerCase(), status, model_version: value.model_version,
    embedding_model: value.embedding_model ?? null, items: parsedItems, errors: parsedErrors, overlaps };
}

function signatureValid(secret, timestamp, raw, header) {
  const expected = createHmac('sha256', secret).update(timestamp).update('.').update(raw).digest();
  const supplied = Buffer.from(header.slice(7), 'hex');
  return supplied.length === expected.length && timingSafeEqual(expected, supplied);
}
function dispatchRow(value, aiJobId) {
  return object(value) && value.ai_job_id?.toLowerCase() === aiJobId && UUID.test(value.job_id) && UUID.test(value.user_id) &&
    UUID.test(value.batch_id) && UUID.test(value.event_id) && UUID.test(value.lease_token) && Number.isInteger(value.attempt) &&
    Array.isArray(value.items) ? value : null;
}
function validation(requestId) { return failure(422, 'VALIDATION_ERROR', requestId); }

async function applyV1(body, raw, { env, request, requestId, now }) {
  const client = createInternalClient({ env, request, requestId });
  if (client.error) return client.error;
  const found = await client.getAnalysisAiDispatch(body.job_id);
  if (found.error) return found.error;
  const dispatch = dispatchRow(found.data, body.job_id);
  if (!dispatch) return failure(500, 'INTERNAL_ERROR', requestId);
  const payloadHash = createHash('sha256').update(raw).digest('hex');
  // 같은 결과의 재전송은 작업·Storage 상태를 보기 전에 applied=false로 끝낸다.
  const inspection = await client.inspectAnalysisCallback({ p_event_id: dispatch.event_id, p_job_id: dispatch.job_id,
    p_attempt: dispatch.attempt, p_payload_hash: payloadHash });
  if (inspection.error) return inspection.error;
  if (inspection.data?.replayed === true) return { status: 200, headers: baseHeaders(requestId), body: { job_id: body.job_id, applied: false } };
  const job = inspection.data?.job;
  if (!object(job) || job.status !== 'running' || job.attempt !== dispatch.attempt ||
      String(job.lease_token ?? '').toLowerCase() !== dispatch.lease_token.toLowerCase() ||
      !(Date.parse(job.lease_expires_at) > now.getTime())) return failure(409, 'ANALYSIS_CONFLICT', requestId);
  const targets = new Map(dispatch.items.filter(object).map(item => [item.client_item_key, item]));
  const items = []; const embeddings = {};
  // 보낸 업로드 대상 밖의 키, 다른 경로(cutout_path ≠ 보낸 path)는 바깥 호출 전에 거절한다.
  for (const item of body.items) {
    const target = targets.get(item.client_item_key);
    if (!target || !Number.isInteger(target.item_index) || target.object_key !== item.cutout_path ||
        !item.cutout_path.startsWith(`${dispatch.user_id}/${dispatch.batch_id}/cutouts/`)) return validation(requestId);
  }
  // 누끼마다 Storage 등록 확인(fence)과 파일 앞부분 읽기는 서로 기다릴 필요가 없어 한꺼번에 한다.
  // 2026-12-14 측정: 차례로 하면 결과 저장이 2.7초, 그중 Storage가 1.5초였다. 판정 순서는 항목 순서 그대로다.
  const checks = await Promise.all(body.items.map(item => Promise.all([
    client.getAnalysisCutoutFence(dispatch.job_id, item.cutout_path), client.readStoragePrefix(item.cutout_path)])));
  for (const [index, item] of body.items.entries()) {
    const target = targets.get(item.client_item_key);
    const [fence, read] = checks[index];
    if (fence.error) return fence.error;
    if (fence.missing || !UUID.test(fence.data?.object_id ?? '') || typeof fence.data?.object_updated_at !== 'string' ||
        !Number.isFinite(Date.parse(fence.data.object_updated_at))) return validation(requestId);
    if (read.error) return read.error;
    const metadata = read.missing ? null : imageMetadata(read.data);
    if (!metadata) return validation(requestId);
    items.push({ mask_object_key: item.cutout_path, storage_object_id: fence.data.object_id.toLowerCase(),
      storage_updated_at: fence.data.object_updated_at, ...metadata, item_index: target.item_index,
      client_item_key: item.client_item_key, bbox: item.bbox, attributes: item.attributes, confidence: null,
      model_version: body.model_version });
    if (item.embedding) embeddings[String(target.item_index)] = item.embedding;
  }
  const modelVersions = { model: body.model_version, ...(body.embedding_model ? { embedding: body.embedding_model } : {}) };
  // 겹친 영역이 있는 반려 결과는 영역을 같은 트랜잭션에서 저장하는 RPC로 보낸다(누끼·임베딩 없음).
  const applied = isOverlapRejection(body.status, body.errors) && body.overlaps.length
    ? await client.applyAnalysisAiOverlapResult({ p_ai_job_id: body.job_id, p_payload_hash: payloadHash,
      p_model_versions: modelVersions, p_errors: body.errors, p_overlaps: body.overlaps })
    : await client.applyAnalysisAiResult({ p_ai_job_id: body.job_id, p_payload_hash: payloadHash, p_status: body.status,
    p_model_versions: modelVersions, p_items: items, p_errors: body.errors,
    p_embedding_model: Object.keys(embeddings).length ? body.embedding_model : null, p_embeddings: embeddings });
  if (applied.error) return applied.error;
  if (typeof applied.data?.applied !== 'boolean') return failure(500, 'INTERNAL_ERROR', requestId);
  return { status: 200, headers: baseHeaders(requestId), body: { job_id: body.job_id, applied: applied.data.applied } };
}

export function createAnalysisCallbackV1Handler(dependencies = {}) {
  return async function handler(req, res) {
    const requestId = (dependencies.createRequestId ?? randomUUID)(); const env = dependencies.env ?? process.env;
    let result;
    try {
      if (req.method !== 'POST') result = failure(405, 'METHOD_NOT_ALLOWED', requestId, false, { Allow: 'POST' });
      else {
        const secret = callbackV1Secret(env); const now = (dependencies.now ?? (() => new Date()))();
        const worker = req.headers?.['x-ai-signature'] === undefined;
        const timestamp = req.headers?.[worker ? 'x-worker-timestamp' : 'x-ai-timestamp'];
        const signature = req.headers?.[worker ? 'x-worker-signature' : 'x-ai-signature'];
        if (!secret) result = failure(503, 'INTERNAL_INTEGRATION_NOT_CONFIGURED', requestId);
        else if (typeof timestamp !== 'string' || !/^[1-9][0-9]{0,12}$/.test(timestamp) ||
            Math.abs(Math.floor(now.getTime() / 1000) - Number(timestamp)) > 300 ||
            typeof signature !== 'string' || !/^sha256=[0-9a-fA-F]{64}$/.test(signature)) result = failure(401, 'INVALID_WORKER_SIGNATURE', requestId);
        else {
          const raw = await rawBody(req, dependencies.rawBody, MAX_V1_BODY);
          if (!raw || raw.length < 2 || raw.length > MAX_V1_BODY) result = failure(400, 'INVALID_REQUEST_BODY', requestId);
          else if (!signatureValid(secret, timestamp, raw, signature)) result = failure(401, 'INVALID_WORKER_SIGNATURE', requestId);
          else {
            let parsed; try { parsed = JSON.parse(raw.toString('utf8')); } catch { parsed = null; }
            const body = parseV1Payload(workerPayload(parsed));
            result = body ? await applyV1(body, raw, { env, request: dependencies.request, requestId, now }) : validation(requestId);
          }
        }
      }
    } catch { result = failure(500, 'INTERNAL_ERROR', requestId); }
    for (const [name, value] of Object.entries(result.headers ?? {})) res.setHeader(name, value);
    return res.status(result.status).json(result.body);
  };
}
