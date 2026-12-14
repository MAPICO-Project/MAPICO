// AI 서버 v1 분석 요청(2026-12-02 이슈 #3). AI 계약: My-fit-core-ai app/schemas.py AnalyzeRequest·AnalyzeAccepted.
// 설정이 모두 있을 때만 보낸다. 하나라도 없으면 아무것도 하지 않는다(기존 pull worker 방식 그대로).
// 보내기 실패는 사용자 오류(500)로 만들지 않는다. 그 회차를 재시도 가능한 실패 코드로 끝내고 작업을 돌려준다.
// 비밀값(AI 서버 키, Supabase 서버 키)과 signed URL은 응답·로그에 넣지 않는다.
import { aiServerEndpoint } from './ai-recommend.js';
import { createInternalClient } from './supabase-internal.js';

// 사용자 요청 안에서 AI 접수 응답을 오래 기다리지 않는다. 켜져 있는 Modal은 1초 안에 답한다.
// 꺼져 있던 Modal은 20초 넘게 걸린다(2026-12-14 운영 기록). 기다림을 끊어도 Modal은 요청을 받아 분석하고 결과를 보낸다.
// 그래서 시간 초과는 실패가 아니다(아래 dispatchAnalysisJob 참고). 앱은 바로 분석 중 화면으로 넘어간다.
export const ANALYZE_TIMEOUT_MS = 3000;
export const DISPATCH_LEASE_SECONDS = 900; // AI가 CPU에서 모델을 처음 불러오면 1~2분 걸린다(AI 02-specs §8).
export const SOURCE_URL_SECONDS = 900;
export const CALLBACK_PATH = '/api/internal/ai/analysis-result';
const SECRET_HEADER = 'X-AI-Server-Secret';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// AI 서버는 결과 서명 키를 AI_CALLBACK_HMAC_SECRET 한 이름으로 쓴다.
// 별도 키 AI_CALLBACK_V1_SECRET이 없으면 같은 이름의 값을 v1 경로에도 쓴다.
export function callbackV1Secret(env) {
  for (const value of [env?.AI_CALLBACK_V1_SECRET, env?.AI_CALLBACK_HMAC_SECRET]) {
    if (typeof value === 'string' && value.length >= 32) return value;
  }
  return null;
}

// PUBLIC_API_BASE_URL은 배포 주소의 origin이다(예: https://mafico.vercel.app). https만, 로컬 개발은 http://localhost 허용.
export function callbackUrl(env) {
  const value = env?.PUBLIC_API_BASE_URL;
  if (typeof value !== 'string' || !value.trim()) return null;
  let base; try { base = new URL(value.trim()); } catch { return null; }
  const local = base.protocol === 'http:' && LOCAL_HOSTS.has(base.hostname);
  if ((base.protocol !== 'https:' && !local) || base.username || base.password || base.search || base.hash ||
      (base.pathname !== '/' && base.pathname !== '')) return null;
  return String(new URL(CALLBACK_PATH, base));
}

export function analyzeDispatchConfig(env) {
  const analyzeUrl = aiServerEndpoint(env, 'v1/analyze'); const callback = callbackUrl(env);
  if (!analyzeUrl || !callback || !callbackV1Secret(env)) return null;
  return { analyzeUrl, callbackUrl: callback, secret: env.AI_SERVER_SECRET };
}

async function postAnalyze({ config, request, body, aiJobId, timeoutMs }) {
  const controller = new AbortController(); let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, timeoutMs); });
  try {
    const response = await Promise.race([request(config.analyzeUrl, { method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', [SECRET_HEADER]: config.secret },
      body: JSON.stringify(body) }), deadline]);
    if (!response || !Number.isInteger(response.status) || response.status < 200 || response.status > 299) return 'MODEL_UNAVAILABLE';
    const text = await Promise.race([typeof response.text === 'function' ? response.text() : response.json().then(JSON.stringify), deadline]);
    let parsed; try { parsed = JSON.parse(text); } catch { return 'MODEL_UNAVAILABLE'; }
    if (!parsed || parsed.job_id !== aiJobId || !['queued', 'running', 'done'].includes(parsed.job_status)) return 'MODEL_UNAVAILABLE';
    return null;
  } catch {
    return controller.signal.aborted ? 'WORKER_TIMEOUT' : 'MODEL_UNAVAILABLE';
  } finally { clearTimeout(timer); deadline.catch(() => {}); }
}

// 결과: null(보내지 않음, 호출자는 원래 작업 응답을 쓴다) 또는 { job } (보낸 뒤의 작업 상태, 사용자 DTO 원본 행).
export async function dispatchAnalysisJob({ env, request = fetch, requestId, jobId, timeoutMs = ANALYZE_TIMEOUT_MS }) {
  const config = analyzeDispatchConfig(env);
  if (!config || typeof jobId !== 'string' || !UUID.test(jobId)) return null;
  const client = createInternalClient({ env, request, requestId });
  if (client.error) return null;
  const begun = await client.beginAnalysisAiDispatch(jobId, DISPATCH_LEASE_SECONDS);
  // DB에 닿지 못하면 작업은 queued로 남는다. 상태를 바꿀 수 없으므로 원래 응답을 쓴다.
  if (begun.error || !begun.data?.job) return null;
  if (begun.data.dispatched !== true) return { job: begun.data.job };
  const aiJobId = begun.data.ai_job_id; const items = begun.data.items;
  if (!UUID.test(aiJobId ?? '') || !Array.isArray(items) || items.length < 1 || items.length > 6) {
    return finish(client, aiJobId, 'INTERNAL_ERROR', begun.data.job);
  }
  // 원본 서명과 누끼 업로드 주소는 서로 기다릴 필요가 없어 한꺼번에 만든다(2026-12-14 측정: 차례로 만들면 옷당 약 0.3초).
  const [source, ...uploads] = await Promise.all([client.signClosetObject(begun.data.source_object_key, SOURCE_URL_SECONDS),
    ...items.map(item => client.createClosetUploadUrl(item.object_key))]);
  if (source.error || uploads.some(upload => upload.error)) return finish(client, aiJobId, 'STORAGE_UNAVAILABLE', begun.data.job);
  const targets = items.map((item, i) => ({ client_item_key: item.client_item_key, upload_url: uploads[i].data.url, path: item.object_key }));
  // category(사용자가 직접 고른 대분류)는 보내지 않는다. 지금 배치에는 그 입력이 없다.
  const failed = await postAnalyze({ config, request, aiJobId, timeoutMs,
    body: { job_id: aiJobId, image_url: source.data.url, callback_url: config.callbackUrl, items: targets } });
  // 시간 초과는 AI가 요청을 받지 못했다는 뜻이 아니다. 받았다면 결과를 보내므로 실패로 바꾸지 않고 running으로 둔다.
  // 받지 못했다면 임대(DISPATCH_LEASE_SECONDS)가 끝난 뒤 작업 조회 때 expireStaleDispatch가 WORKER_TIMEOUT으로 바꾼다.
  if (failed && failed !== 'WORKER_TIMEOUT') return finish(client, aiJobId, failed, begun.data.job);
  const accepted = await client.finishAnalysisAiDispatch(aiJobId, true);
  return { job: accepted.data?.job ?? begun.data.job };
}

async function finish(client, aiJobId, code, fallbackJob) {
  if (!UUID.test(aiJobId ?? '')) return { job: fallbackJob };
  const result = await client.finishAnalysisAiDispatch(aiJobId, false, code);
  return { job: result.data?.job ?? fallbackJob };
}

// 작업 조회 때: v1 회차의 임대가 끝났는데 콜백이 없으면 재시도 가능한 실패로 바꾼다. 실패해도 조회는 그대로 둔다.
export async function expireStaleDispatch({ env, request = fetch, requestId, jobId }) {
  if (!analyzeDispatchConfig(env)) return null;
  const client = createInternalClient({ env, request, requestId });
  if (client.error) return null;
  const result = await client.expireAnalysisAiDispatch(jobId);
  return result.data?.expired === true && result.data.job ? { job: result.data.job } : null;
}
