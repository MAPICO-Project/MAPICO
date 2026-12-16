// AI 추천 서버 어댑터(2026-12-02 사용자 결정: 점수 계산은 AI 서버 My-fit-core-ai).
// 2026-12-16: POST /v1/recommend/daily로 바꿨다. 사용자의 추구미를 한 번에 보내 추구미끼리 겹치는 코디를 빼고,
// 2차 LLM 검수까지 거친 결과에서 고른 칩의 추구미 결과만 쓴다.
// 백엔드는 옷장·날씨·추구미를 모아 보내고, 응답을 엄격히 검사한 뒤 저장 형식으로 바꾼다.
// 실패(설정 없음·시간 초과·2xx 아님·응답 형식 오류)는 사용자 오류로 만들지 않는다. 호출자는 기존 규칙 엔진으로 대신한다.
// 비밀값(AI_SERVER_SECRET)은 서버 환경변수에서만 읽고 응답·로그에 넣지 않는다.
import { createHash } from 'node:crypto';
import { SUBCATEGORIES, WARMTH_LEVELS } from './taxonomy.js';

export const AI_ENGINE_VERSION = 'ai-server-daily-v1';
const REVIEW_STATES = new Set(['applied', 'skipped', 'failed', 'unreadable']);
export const AI_RULES_VERSION = 'my-fit-core-ai-api-v1';
// 추천은 AI의 4초 LLM 검수와 통신 시간을 허용한다. 빈틈 안내에는 LLM이 필요 없다.
export const AI_TIMEOUT_MS = 5500;
export const GAPS_TIMEOUT_MS = 2000;
const SECRET_HEADER = 'X-AI-Server-Secret';
const MAX_RESPONSE_BYTES = 262144;
const MAX_SUB_STYLES = 2;
const SET_ITEM_LIMIT = 10;
const SLOT_NAME = /^[a-z][a-z0-9_]{0,39}$/;
// AI reasons(recommend/scoring.py) → 저장하는 shortfall_reasons 코드. 개수·부족 부위는 백엔드가 직접 계산한다.
const REASON_CODES = Object.freeze({
  diversity_relaxed: 'diversity_relaxed',
  weather_unavailable: 'weather_unavailable',
  cold_rules_relaxed: 'cold_rules_relaxed',
  skipped_unknown_subcategory: 'garments_skipped_unknown_subcategory',
  off_shoulder_outer_for_warmth: 'off_shoulder_outer_for_warmth',
  // 옷장이 작아 다른 추구미와 같은 코디가 섞였다(AI /daily)
  repeated_across_styles: 'repeated_across_styles'
});
const PRECIPITATION = Object.freeze({ none: 'none', rain: 'rain', snow: 'snow', mixed: 'rain' });

function finite(value) { return typeof value === 'number' && Number.isFinite(value); }
function unitScore(value) { return finite(value) && value >= 0 && value <= 1; }
function round3(value) { return Math.round(value * 1000) / 1000; }

// 설정 확인: 두 값이 모두 있어야 AI를 부른다. 주소는 https만, 로컬 개발은 localhost http를 허용한다.
// 추천은 AI_RECOMMEND_BASE_URL(추천 전용 CPU 서버)이 있으면 그 주소로 보낸다. 없으면 AI_SERVER_BASE_URL.
export function aiServerUrl(env, path = 'v1/recommend/daily') {
  const base = typeof env?.AI_RECOMMEND_BASE_URL === 'string' && env.AI_RECOMMEND_BASE_URL.trim() ? env.AI_RECOMMEND_BASE_URL : env?.AI_SERVER_BASE_URL;
  return aiServerEndpoint({ ...env, AI_SERVER_BASE_URL: base }, path);
}
// 분석 요청(lib/analysis-dispatch.js)도 같은 설정·검사를 쓴다.
export function aiServerEndpoint(env, path) {
  const base = env?.AI_SERVER_BASE_URL; const secret = env?.AI_SERVER_SECRET;
  if (typeof base !== 'string' || !base.trim() || typeof secret !== 'string' || !secret) return null;
  let url;
  try { url = new URL(path, base.trim().endsWith('/') ? base.trim() : `${base.trim()}/`); } catch { return null; }
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !local) || url.username || url.password || url.search || url.hash) return null;
  return url;
}

// 저장된 날씨 스냅샷 → AI WeatherInput. 모르는 값은 null로 둔다(AI가 규칙을 끈다).
export function weatherInput(weather) {
  const humidity = finite(weather?.humidity) && weather.humidity >= 0 && weather.humidity <= 100 ? weather.humidity : null;
  const probability = finite(weather?.precipitation_probability) && weather.precipitation_probability >= 0 &&
    weather.precipitation_probability <= 100 ? weather.precipitation_probability : null;
  return { temperature: finite(weather?.temperature_c) ? weather.temperature_c : null,
    feels_like: finite(weather?.feels_like_c) ? weather.feels_like_c : null,
    precipitation_type: PRECIPITATION[weather?.precipitation_type] ?? null,
    humidity, wind_speed: null, precipitation_prob: probability };
}

// 옷 한 벌 → AI WardrobeItemInput. 숨은 속성은 값이 있을 때만 보낸다. 사용자 따뜻함은 attributes.user_warmth.
export function wardrobeItem(row, styleScores, feedback) {
  const attributes = row.attributes && typeof row.attributes === 'object' && !Array.isArray(row.attributes) ? row.attributes : {};
  const item = { item_id: row.id.toLowerCase(), category: row.category };
  // 착용 이력(get_my_recommendation_wear_feedback)도 값이 있을 때만 보낸다. 별점이 없는 옷은 AI가 별점을 반영하지 않는다.
  if (Number.isFinite(feedback?.rating) && feedback.rating >= 1 && feedback.rating <= 5) item.rating = feedback.rating;
  if (Number.isSafeInteger(feedback?.wear_count) && feedback.wear_count >= 0) item.wear_count = feedback.wear_count;
  const subcategory = attributes.subcategory;
  item.subcategory = typeof subcategory === 'string' && SUBCATEGORIES[row.category]?.includes(subcategory) ? subcategory : null;
  item.style_scores = styleScores ?? [];
  if (['short', 'long'].includes(attributes.sleeve)) item.sleeve = attributes.sleeve;
  if (['oversized', 'regular', 'slim'].includes(attributes.fit)) item.fit = attributes.fit;
  if (typeof attributes.off_shoulder === 'boolean') item.off_shoulder = attributes.off_shoulder;
  if (typeof attributes.material === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(attributes.material)) item.material = attributes.material;
  if (WARMTH_LEVELS.includes(attributes.user_warmth)) item.warmth = attributes.user_warmth;
  if (typeof attributes.pattern === 'string' && attributes.pattern.length <= 40) item.pattern = attributes.pattern;
  // AI v1 분석 콜백이 저장한 색·디테일(2026-12-02). 형식이 맞는 값만 다시 보낸다.
  if (Array.isArray(attributes.colors)) {
    const colors = attributes.colors.filter(color => color && typeof color.hex === 'string' && /^#[0-9A-Fa-f]{6}$/.test(color.hex) && unitScore(color.ratio))
      .slice(0, 5).map(color => ({ hex: color.hex, ratio: color.ratio }));
    if (colors.length) item.colors = colors;
  }
  if (Array.isArray(attributes.details)) {
    const details = attributes.details.filter(detail => typeof detail === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(detail)).slice(0, 20);
    if (details.length) item.details = details;
  }
  return item;
}

// 추구미: main_style_id = 고른 Chip(없으면 메인), sub_style_ids = 나머지 선호(메인 우선, 최대 2개).
// style_id가 없는 추구미는 빠진다. 메인 번호가 없으면 null(호출자가 규칙 엔진으로 대신).
export function styleSelection(preferences, selectedAestheticId, styleIdByAesthetic) {
  const main = selectedAestheticId ? styleIdByAesthetic.get(selectedAestheticId) : undefined;
  if (!Number.isInteger(main)) return null;
  const rest = preferences.filter(preference => preference.aesthetic_id !== selectedAestheticId)
    .sort((a, b) => (a.role === b.role ? a.aesthetic_id.localeCompare(b.aesthetic_id) : a.role === 'main' ? -1 : 1))
    .map(preference => styleIdByAesthetic.get(preference.aesthetic_id))
    .filter(styleId => Number.isInteger(styleId) && styleId !== main);
  const subs = [...new Set(rest)].slice(0, MAX_SUB_STYLES);
  // 칩과 상관없는 선호 순서(메인 먼저). /daily에 보낼 순서를 정한다
  const order = [...preferences].sort((a, b) => (a.role === b.role ? a.aesthetic_id.localeCompare(b.aesthetic_id) : a.role === 'main' ? -1 : 1))
    .map(preference => styleIdByAesthetic.get(preference.aesthetic_id)).filter(Number.isInteger);
  return { main_style_id: main, sub_style_ids: subs, order };
}

// /daily의 style_ids. 고른 칩과 상관없이 늘 같은 순서(메인 → 나머지, 최대 3개)로 보낸다.
// AI는 이 순서대로 앞 추구미가 쓴 코디를 뒤 추구미에서 빼므로, 칩마다 같은 순서여야 결과가 서로 겹치지 않는다.
export function dailyStyleIds(styles) {
  return [styles.main_style_id, ...styles.sub_style_ids].sort((a, b) => styles.order.indexOf(a) - styles.order.indexOf(b));
}

export function buildRecommendRequest({ weather, styles, wardrobe }) {
  return { weather: weatherInput(weather), style_ids: dailyStyleIds(styles), wardrobe };
}

// 응답 검사. 형식이 하나라도 틀리면 전체를 버린다. 반환한 옷 id는 모두 보낸 옷장 안이어야 한다.
// 선택 필드(aesthetic_score·weather_score·warmth·slots)는 있으면 검사해 쓰고, 없으면 무시한다. 모르는 키는 무시한다.
export function validateRecommendResult(value, wardrobeIds, requestedCount) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.sets)) return null;
  const reasons = value.reasons === undefined ? [] : value.reasons;
  if (!Array.isArray(reasons) || reasons.length > 20 || reasons.some(reason => typeof reason !== 'string' || reason.length < 1 || reason.length > 100)) return null;
  if (value.sets.length > 10) return null;
  const sets = []; const seen = new Set();
  for (const set of value.sets) {
    if (!set || typeof set !== 'object' || Array.isArray(set) || !Array.isArray(set.item_ids) ||
        set.item_ids.length < 1 || set.item_ids.length > SET_ITEM_LIMIT || !unitScore(set.score)) return null;
    const ids = set.item_ids.map(id => (typeof id === 'string' ? id.toLowerCase() : null));
    if (ids.some(id => id === null || !wardrobeIds.has(id)) || new Set(ids).size !== ids.length) return null;
    const key = [...ids].sort().join(',');
    if (seen.has(key)) return null; seen.add(key);
    const optional = {};
    for (const name of ['aesthetic_score', 'weather_score']) {
      if (set[name] === undefined || set[name] === null) continue;
      if (!unitScore(set[name])) return null; optional[name] = set[name];
    }
    if (set.warmth !== undefined && set.warmth !== null) {
      if (!finite(set.warmth) || set.warmth < -10 || set.warmth > 20) return null; optional.warmth = set.warmth;
    }
    const slotSource = set.slots ?? set.items;
    if (slotSource !== undefined && slotSource !== null) {
      if (typeof slotSource !== 'object' || Array.isArray(slotSource)) return null;
      const entries = Object.entries(slotSource);
      if (entries.length !== ids.length || entries.some(([slot, id]) => !SLOT_NAME.test(slot) || typeof id !== 'string' || !ids.includes(id.toLowerCase())) ||
          new Set(entries.map(([, id]) => id.toLowerCase())).size !== ids.length) return null;
      optional.slots = Object.fromEntries(entries.map(([slot, id]) => [slot, id.toLowerCase()]));
    }
    sets.push({ item_ids: ids, score: set.score, ...optional });
  }
  return { sets: sets.slice(0, requestedCount), reasons };
}

export function mapAiReasons(reasons) {
  return [...new Set(reasons.filter(reason => Object.hasOwn(REASON_CODES, reason)).map(reason => REASON_CODES[reason]))];
}

function cleanup(timer) { clearTimeout(timer); }

// 인증과 옷장 조회는 매번 수행한다. 같은 인스턴스에서 사용자와 AI 입력이 모두 같을 때만
// 진행 중인 호출과 검증한 결과를 공유한다. 추천 저장과 멱등 키는 요청마다 따로 처리한다.
const caches = new WeakMap();
const CACHE_LIMIT = 64;
const CACHE_MS = 30_000;
async function sharedResult({ request, userId, url, payload }, load) {
  if (!userId || !url) return load();
  let cache = caches.get(request);
  if (!cache) { cache = new Map(); caches.set(request, cache); }
  const key = createHash('sha256').update(JSON.stringify([userId, url, payload])).digest('hex');
  const now = Date.now();
  for (const [id, entry] of cache) if (entry.expires <= now) cache.delete(id);
  const hit = cache.get(key);
  if (hit) return hit.promise;
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
  const entry = { promise: load(), expires: Infinity };
  cache.set(key, entry);
  try {
    const result = await entry.promise;
    if (result.data) entry.expires = Date.now() + CACHE_MS;
    return result;
  } finally {
    if (entry.expires === Infinity && cache.get(key) === entry) cache.delete(key);
  }
}

// /daily 응답 { results[{style_id, sets, reasons}], review } → 고른 추구미의 { sets, reasons, review }.
// 그 추구미 결과가 없거나 세트가 0개면 null(호출자가 예비 추천으로 대신한다).
export function pickDailyResult(value, styleId) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.results)) return null;
  const found = value.results.find(result => result && result.style_id === styleId);
  if (!found || !Array.isArray(found.sets) || !found.sets.length) return null;
  return { sets: found.sets, reasons: found.reasons, review: REVIEW_STATES.has(value.review) ? value.review : 'failed' };
}

// AI 서버에 JSON POST. 결과: { value: <파싱한 응답> } 또는 { fallback: '<원인>' }. 예외를 밖으로 던지지 않는다.
export async function postAi({ env, request, url, payload, timeoutMs }) {
  if (!url) return { fallback: 'not_configured' };
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, timeoutMs); });
  let response; let text;
  try {
    response = await Promise.race([request(url, { method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', [SECRET_HEADER]: env.AI_SERVER_SECRET },
      body: JSON.stringify(payload) }), deadline]);
    if (!response || !Number.isInteger(response.status)) return { fallback: 'network' };
    if (response.status < 200 || response.status > 299) return { fallback: `http_${response.status}` };
    text = await Promise.race([typeof response.text === 'function' ? response.text() : response.json().then(JSON.stringify), deadline]);
  } catch {
    return { fallback: controller.signal.aborted ? 'timeout' : 'network' };
  } finally { cleanup(timer); deadline.catch(() => {}); }
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_RESPONSE_BYTES) return { fallback: 'invalid_response' };
  try { return { value: JSON.parse(text) }; } catch { return { fallback: 'invalid_response' }; }
}

// POST /v1/recommend/daily. 결과: { data: {sets, reasons, review} } 또는 { fallback: '<원인>' }. 예외를 밖으로 던지지 않는다.
export async function requestAiRecommendation({ env, request = fetch, userId, payload, styleId, wardrobeIds, requestedCount, timeoutMs = AI_TIMEOUT_MS }) {
  const url = aiServerUrl(env);
  const daily = await sharedResult({ request, userId, url, payload }, async () => {
    const posted = await postAi({ env, request, url, payload, timeoutMs });
    if (posted.fallback) return posted;
    // 한 번 받은 /daily에서 각 칩의 유효한 결과만 보관한다. 선택한 칩과 표시 개수는 호출자마다 다르다.
    const styles = new Map();
    for (const id of payload.style_ids) {
      const picked = pickDailyResult(posted.value, id);
      const result = picked && validateRecommendResult(picked, wardrobeIds, 3);
      if (result) styles.set(id, { ...result, review: picked.review });
    }
    return styles.size ? { data: styles } : { fallback: 'invalid_response' };
  });
  if (daily.fallback) return daily;
  const result = daily.data.get(styleId);
  return result ? { data: { ...result, sets: result.sets.slice(0, requestedCount) } } : { fallback: 'invalid_response' };
}

const BAND_LABELS = { cold: '추운', mild: '선선한', warm: '따뜻한' };
function percent(value) { return Math.round(value * 100); }

// AI 세트 → 저장 형식(combinations()와 같은 모양). 설명은 사실 값으로 만든 템플릿 문장이다.
export function outfitsFromAi(sets, rows, weather, review) {
  const categoryById = new Map(rows.map(row => [row.id.toLowerCase(), row.category]));
  const band = weather.temperature_c < 10 ? 'cold' : weather.temperature_c < 20 ? 'mild' : 'warm';
  const wet = ['rain', 'snow', 'mixed'].includes(weather.precipitation_type);
  return sets.map(set => {
    const ordered = set.slots ? [...new Set([...Object.values(set.slots), ...set.item_ids])] : set.item_ids;
    const aesthetic = round3(set.aesthetic_score ?? set.score); const weatherScore = round3(set.weather_score ?? set.score);
    const reason_facts = ['engine:ai', `ai_score:${set.score.toFixed(3)}`, `temperature_band:${band}`, `precipitation:${weather.precipitation_type}`,
      `aesthetic_score:${aesthetic.toFixed(3)}`, `categories:${ordered.map(id => categoryById.get(id)).join(',')}`];
    if (set.aesthetic_score !== undefined) reason_facts.push(`ai_aesthetic_score:${set.aesthetic_score.toFixed(3)}`);
    if (set.weather_score !== undefined) reason_facts.push(`ai_weather_score:${set.weather_score.toFixed(3)}`);
    if (set.warmth !== undefined) reason_facts.push(`ai_warmth:${round3(set.warmth)}`);
    let explanation = set.aesthetic_score !== undefined && set.weather_score !== undefined
      ? `추구미 적합도 ${percent(set.aesthetic_score)}점과 날씨 적합도 ${percent(set.weather_score)}점을 함께 반영해 고른 코디입니다.`
      : `선택한 추구미와 현재 ${BAND_LABELS[band]} 날씨를 함께 반영해 고른 코디입니다. 종합 점수는 ${percent(set.score)}점입니다.`;
    if (set.warmth !== undefined) explanation += ` 코디 따뜻함은 ${round3(set.warmth)}단계로 계산했습니다.`;
    if (wet) explanation += ' 비나 눈 예보를 반영했습니다.';
    // 2차 LLM 검수(AI /daily) 결과는 reason_facts에만 남긴다. 설명 문장은 바꾸지 않는다(2026-12-16 사용자)
    if (review) reason_facts.push(`llm_review:${review}`);
    return { garment_ids: ordered, scores: { weather: weatherScore, tpo: null, aesthetic, harmony: round3(set.score) },
      reason_facts, explanation, explanation_source: 'template' };
  });
}

// 옷장 빈틈(AI POST /v1/wardrobe/gaps, 2026-12-16). 무엇이 없어서 코디·추천이 막히는지. 화면은 message를 그대로 보여 준다.
const GAP_CODES = new Set(['no_base', 'few_items', 'no_heavy_outer', 'no_long_sleeve', 'style_category_empty']);
export function validateGaps(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.gaps) || value.gaps.length > 20) return null;
  const gaps = [];
  for (const gap of value.gaps) {
    if (!gap || typeof gap !== 'object' || !GAP_CODES.has(gap.code) || typeof gap.message !== 'string' ||
        gap.message.length < 1 || gap.message.length > 300) return null;
    gaps.push({ code: gap.code, message: gap.message, category: typeof gap.category === 'string' ? gap.category : null });
  }
  return gaps;
}

export async function requestAiGaps({ env, request = fetch, userId, payload, timeoutMs = GAPS_TIMEOUT_MS }) {
  const url = aiServerUrl(env, 'v1/wardrobe/gaps');
  return sharedResult({ request, userId, url, payload }, async () => {
    const posted = await postAi({ env, request, url, payload, timeoutMs });
    if (posted.fallback) return posted;
    const gaps = validateGaps(posted.value);
    return gaps ? { data: gaps } : { fallback: 'invalid_response' };
  });
}
