import { createHash } from 'node:crypto';
import { baseHeaders, failure } from './errors.js';
import { hasOnlyKeys, readJsonObject } from './json-body.js';
import { authenticatedUser } from './profile.js';
import { createInternalClient } from './supabase-internal.js';
import { readOotd } from './outfits.js';
import { GARMENT_CATEGORIES, SUBCATEGORIES } from './taxonomy.js';
import { currentWeatherSlot, regionCoordinates, resolveWeather, skyValue, weatherGrid } from './weather.js';
import { AI_ENGINE_VERSION, AI_RULES_VERSION, aiServerUrl, buildRecommendRequest, mapAiReasons, outfitsFromAi,
  requestAiGaps, requestAiRecommendation, styleSelection, wardrobeItem } from './ai-recommend.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ENGINE_VERSION = 'deterministic-g10-v1';
const RULES_VERSION = 'weather-category-aesthetic-g10-v1';
const CREATE_KEYS = new Set(['location', 'tpo', 'requested_count', 'aesthetic_id']);
const LOCATION_KEYS = new Set(['lat', 'lon']);
// 2026-10-10 결정(PM 협의): 옷장 충분 = 카테고리 무관 2벌 이상. 미만이면 추천 없이 사유만 돌려준다.
const MIN_GARMENTS = 2;
const CANDIDATE_LIMIT = 100;
// 부족 부위 안내 대상. 아우터는 추운 날(cold 구간)에만 부족으로 본다.
const CORE_CATEGORIES = ['top', 'bottom', 'shoes'];
const MISSING_PREFIX = 'missing_category:';
// 추구미 반영 비중: 홈에서 고른 Chip이 가장 크고, 나머지는 role(main > sub) 순.
const AESTHETIC_WEIGHTS = { selected: 0.6, main: 0.25, sub: 0.15 };
const ACCEPT_KEYS = new Set(['outfit_id', 'worn_on']);
const STATUSES = new Set(['ready', 'insufficient_wardrobe']);
function validDate(value) {
  if (typeof value !== 'string' || !DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function pathId(req, name) { const value = req.query?.[name]; return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null; }
function idempotencyKey(req) { const value = req.headers?.['idempotency-key'] ?? req.headers?.['Idempotency-Key'];
  return typeof value === 'string' && value.length >= 8 && value.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(value) ? value : null; }
function validateLocation(value) {
  if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1 && 'region_code' in value) {
    return regionCoordinates(value.region_code);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || !hasOnlyKeys(value, LOCATION_KEYS) ||
      !Number.isFinite(value.lat) || !Number.isFinite(value.lon) || value.lat < -90 || value.lat > 90 || value.lon < -180 || value.lon > 180) return null;
  return weatherGrid(value.lat, value.lon) ? { lat: value.lat, lon: value.lon } : null;
}
function createInput(req, requestId) {
  const parsed = readJsonObject(req); if (parsed.error) return { error: failure(400, parsed.error, requestId) };
  const value = parsed.data; const location = validateLocation(value.location); const count = value.requested_count ?? 3;
  if (!hasOnlyKeys(value, CREATE_KEYS) || !location || (value.tpo !== undefined && value.tpo !== null) ||
      !Number.isInteger(count) || count < 1 || count > 3 ||
      (value.aesthetic_id !== undefined && value.aesthetic_id !== null && !UUID.test(value.aesthetic_id))) {
    return { error: failure(422, 'VALIDATION_ERROR', requestId) };
  }
  return { data: { location, requested_count: count, tpo: null, aesthetic_id: value.aesthetic_id ? value.aesthetic_id.toLowerCase() : null } };
}
function stableHash(value) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

// 큰 옷장에서도 보유한 부위별로 최소 한 벌을 확보한다. AI와 대체 추천은 같은 후보를 쓴다.
async function recommendationGarments(auth, requestId) {
  async function load(category) {
    const filters = [['select', 'id,category,attributes'], ['user_id', `eq.${auth.user.id}`], ['deleted_at', 'is.null']];
    if (category) filters.push(['category', `eq.${category}`]);
    filters.push(['order', category ? 'attributes->>subcategory.asc.nullslast,id.asc' : 'id.asc'],
      ['limit', category ? '1' : String(CANDIDATE_LIMIT + 1)]);
    const result = await auth.client.select('garments', filters);
    if (result.error) return result;
    if (!Array.isArray(result.data) || result.data.some(row => !UUID.test(row?.id) || !GARMENT_CATEGORIES.includes(row.category) ||
        (category && row.category !== category) || (row.attributes != null && (typeof row.attributes !== 'object' || Array.isArray(row.attributes))))) {
      return { error: failure(500, 'INTERNAL_ERROR', requestId) };
    }
    return result;
  }
  const first = await load();
  if (first.error || first.data.length <= CANDIDATE_LIMIT) return first;

  // 상의·하의·원피스·아우터는 AI가 세부 분류 없는 옷을 제외하므로 분류가 있는 옷을 먼저 확보한다.
  const needsSubcategory = new Set(['top', 'bottom', 'dress', 'outerwear']);
  const representatives = new Map();
  for (const row of first.data) {
    if (needsSubcategory.has(row.category) && !SUBCATEGORIES[row.category].includes(row.attributes?.subcategory)) continue;
    if (!representatives.has(row.category)) representatives.set(row.category, row);
  }
  const missing = GARMENT_CATEGORIES.filter(category => !representatives.has(category));
  const extra = await Promise.all(missing.map(load));
  for (const result of extra) {
    if (result.error) return result;
    const row = result.data[0];
    if (row) representatives.set(row.category, row);
  }
  const selected = new Map([...representatives.values()].map(row => [row.id, row]));
  for (const row of first.data) {
    if (selected.size === CANDIDATE_LIMIT) break;
    if (!selected.has(row.id)) selected.set(row.id, row);
  }
  return { data: [...selected.values()].sort((a, b) => a.id.localeCompare(b.id)) };
}

function groupByCategory(rows) {
  const by = new Map(); for (const row of rows) { if (!by.has(row.category)) by.set(row.category, []); by.get(row.category).push(row.id); }
  for (const values of by.values()) values.sort();
  return by;
}
export function missingCategories(rows, weather) {
  // 2026-12-02: 원피스(dress)가 있으면 상의·하의 뼈대를 채운 것으로 본다.
  const by = groupByCategory(rows); const missing = CORE_CATEGORIES.filter(category => !by.has(category) &&
    !(by.has('dress') && ['top', 'bottom'].includes(category)));
  if (weather.temperature_c < 10 && !by.has('outerwear')) missing.push('outerwear');
  return missing;
}
// 2벌 이상이면 있는 옷으로 조합한다. 기준 축은 상의·하의 중 가진 것, 원피스는 한 벌로 따로 뼈대가 된다(2026-12-02).
// 셋 다 없으면 다른 첫 카테고리를 축으로 쓴다.
// 신발·(18도 미만) 아우터는 덧붙이고, 한 벌짜리 조합이 되면 가방·액세서리를 하나 더한다. 끝내 1개뿐인 조합은 버린다.
export function combinations(rows, weather, count, aestheticByGarment) {
  if (rows.length < MIN_GARMENTS) return [];
  const by = groupByCategory(rows);
  const axes = ['top', 'bottom'].filter(category => by.has(category));
  let bases = [];
  if (axes.length) {
    bases = [[]];
    for (const axis of axes) bases = bases.flatMap(base => by.get(axis).map(id => [...base, id]));
  }
  if (by.has('dress')) bases.push(...by.get('dress').map(id => [id]));
  if (!bases.length) {
    const axis = ['outerwear', 'shoes', 'bag', 'hat', 'accessory'].find(category => by.has(category));
    if (!axis) return [];
    axes.push(axis); bases = by.get(axis).map(id => [id]);
  }
  bases.sort((a, b) => a.join(':').localeCompare(b.join(':')));
  const extra = category => (axes.includes(category) ? [] : (by.get(category) ?? []));
  const shoes = extra('shoes'); const outerwear = weather.temperature_c < 18 ? extra('outerwear') : [];
  const fillers = [...extra('bag'), ...extra('hat'), ...extra('accessory')];
  const band = weather.temperature_c < 10 ? 'cold' : weather.temperature_c < 20 ? 'mild' : 'warm';
  const candidates = []; const seen = new Set();
  for (let index = 0; index < bases.length; index += 1) {
    const ids = [...bases[index]]; if (shoes.length) ids.push(shoes[index % shoes.length]);
    if (outerwear.length) ids.push(outerwear[index % outerwear.length]);
    if (ids.length < 2 && fillers.length) ids.push(fillers[index % fillers.length]);
    const garment_ids = [...new Set(ids)]; const key = [...garment_ids].sort().join(',');
    // 옷 1개짜리는 코디가 아니므로 추천하지 않는다(예: 같은 카테고리 2벌뿐). 0개면 부족 사유로 안내.
    if (garment_ids.length < 2 || seen.has(key)) continue; seen.add(key);
    const aesthetic = Math.round((garment_ids.reduce((sum, id) => sum + (aestheticByGarment.get(id) ?? 0.5), 0) / garment_ids.length) * 1000) / 1000;
    const reason_facts = [`temperature_band:${band}`, `precipitation:${weather.precipitation_type}`, `aesthetic_score:${aesthetic.toFixed(3)}`,
      `categories:${garment_ids.map(id => rows.find(row => row.id === id)?.category).join(',')}`];
    candidates.push({ garment_ids, scores: { weather: weather.temperature_c < 10 && !outerwear.length ? 0.55 : 0.8,
      tpo: null, aesthetic, harmony: garment_ids.length > 1 ? 0.8 : 0.6 }, reason_facts,
      explanation: '선택한 추구미와 현재 날씨 구간을 기준으로 내 옷장 아이템을 조합한 코디입니다.', explanation_source: 'template' });
  }
  const order = (a, b) => b.scores.aesthetic - a.scores.aesthetic || a.garment_ids.join(':').localeCompare(b.garment_ids.join(':'));
  candidates.sort(order);
  // 세트끼리 같은 옷이 겹치지 않는 조합부터 고른다. 못 채우면 겹치는 옷 수를 1개씩 늘린다(2026-12-16).
  // 점수순으로만 고르면 점수가 가장 높은 옷이 모든 세트에 들어간다.
  const picked = [];
  for (const maxShared of [0, 1, Infinity]) {
    for (const candidate of candidates) {
      if (picked.length >= count) break;
      if (picked.includes(candidate)) continue;
      const shared = Math.max(0, ...picked.map(set => set.garment_ids.filter(id => candidate.garment_ids.includes(id)).length));
      if (shared <= maxShared) picked.push(candidate);
    }
  }
  return picked.sort(order);
}
// 사유 코드: insufficient_wardrobe(2벌 미만이거나 2개 이상 옷으로 된 조합을 하나도 못 만듦, 추천 0개), missing_category:<카테고리>(부족 부위),
// requested_count_not_reached(요청 수 미만). missing_complete_base_outfit은 구 규칙의 저장 행에만 남는다.
export function shortfallReasons(outfitCount, requestedCount, missing) {
  const reasons = missing.map(category => `${MISSING_PREFIX}${category}`);
  if (outfitCount === 0) return ['insufficient_wardrobe', ...reasons];
  return outfitCount < requestedCount ? [...reasons, 'requested_count_not_reached'] : reasons;
}
// role 반영: Chip(선택) > 메인 > 보조. 저장된 weight는 쓰지 않는다(우선순위는 role이 정본).
export function aestheticWeights(preferences, selectedId) {
  return new Map(preferences.map(preference => [preference.aesthetic_id, preference.aesthetic_id === selectedId
    ? AESTHETIC_WEIGHTS.selected : AESTHETIC_WEIGHTS[preference.role]]));
}
function validWeather(value, forcedStale) {
  const payload = value?.payload ?? value;
  if (!value || !UUID.test(value.id) || typeof value.source !== 'string' || !Number.isInteger(value.grid_x) || !Number.isInteger(value.grid_y) ||
      !Number.isFinite(payload.temperature_c) || typeof payload.precipitation_type !== 'string') return null;
  return { id: value.id.toLowerCase(), source: value.source, issued_at: value.issued_at, valid_at: value.valid_at,
    fetched_at: value.fetched_at, grid_x: value.grid_x, grid_y: value.grid_y, temperature_c: payload.temperature_c,
    feels_like_c: payload.feels_like_c ?? null, precipitation_probability: payload.precipitation_probability ?? null,
    precipitation_type: payload.precipitation_type, humidity: payload.humidity ?? null, air_quality: payload.air_quality ?? null,
    sky: skyValue(payload.sky), is_stale: forcedStale };
}
async function readRecommendation(client, internal, userId, recommendationId, requestId) {
  const requestResult = await client.select('recommendation_requests', [['select',
    'id,weather_snapshot_id,tpo,target_date,requested_count,status,engine_version,rules_version,shortfall_reasons,created_at,expires_at,weather_was_stale,selected_aesthetic_id'],
    ['user_id', `eq.${userId}`], ['id', `eq.${recommendationId}`]]);
  if (requestResult.error) return requestResult;
  if (!Array.isArray(requestResult.data) || requestResult.data.length > 1) return { error: failure(500, 'INTERNAL_ERROR', requestId) };
  if (requestResult.data.length === 0) return { error: failure(404, 'RECOMMENDATION_NOT_FOUND', requestId) };
  const row = requestResult.data[0];
  const [outfitResult, weatherResult] = await Promise.all([
    client.select('outfit_recommendations', [['select', 'id,rank,scores,reason_facts,explanation,explanation_source'],
      ['user_id', `eq.${userId}`], ['request_id', `eq.${recommendationId}`], ['order', 'rank.asc']]),
    internal.getWeatherSnapshot(row.weather_snapshot_id)
  ]);
  if (outfitResult.error) return outfitResult;
  const outfits = outfitResult.data;
  if (!Array.isArray(outfits) || outfits.length > 3) return { error: failure(500, 'INTERNAL_ERROR', requestId) };
  const ids = outfits.map(item => item.id);
  let itemRows = [];
  if (ids.length) {
    const itemResult = await client.select('outfit_items', [['select', 'outfit_id,garment_id,slot'], ['user_id', `eq.${userId}`],
      ['outfit_id', `in.(${ids.join(',')})`], ['order', 'slot.asc,garment_id.asc']]);
    if (itemResult.error) return itemResult; if (!Array.isArray(itemResult.data)) return { error: failure(500, 'INTERNAL_ERROR', requestId) };
    itemRows = itemResult.data;
  }
  if (weatherResult.error || weatherResult.missing) return { error: weatherResult.error ?? failure(500, 'INTERNAL_ERROR', requestId) };
  const weather = validWeather(weatherResult.data, row.weather_was_stale);
  const selected = row.selected_aesthetic_id ?? null;
  if (!weather || !STATUSES.has(row.status) || !Number.isInteger(row.requested_count) || !Array.isArray(row.shortfall_reasons) ||
      row.shortfall_reasons.some(reason => typeof reason !== 'string') || (selected !== null && !UUID.test(selected))) {
    return { error: failure(500, 'INTERNAL_ERROR', requestId) };
  }
  const projected = outfits.map(outfit => ({ id: outfit.id, garment_ids: itemRows.filter(item => item.outfit_id === outfit.id).map(item => item.garment_id),
    scores: outfit.scores, reason_facts: outfit.reason_facts, explanation: outfit.explanation, explanation_source: outfit.explanation_source }));
  if ((row.status === 'ready' && projected.length < 1) || (row.status === 'insufficient_wardrobe' && (projected.length || row.shortfall_reasons.length < 1))) {
    return { error: failure(500, 'INTERNAL_ERROR', requestId) };
  }
  const missing = row.shortfall_reasons.filter(reason => reason.startsWith(MISSING_PREFIX)).map(reason => reason.slice(MISSING_PREFIX.length));
  return { data: { id: row.id, status: row.status, requested_count: row.requested_count, outfits: projected, tpo: row.tpo,
    selected_aesthetic_id: selected === null ? null : selected.toLowerCase(), missing_categories: missing,
    weather, engine_version: row.engine_version, rules_version: row.rules_version, shortfall_reasons: row.shortfall_reasons,
    created_at: row.created_at, expires_at: row.expires_at, target_date: row.target_date } };
}

// AI에 보낼 추구미(style_id)와 옷별 추구미 점수. 추천과 옷장 빈틈이 같이 쓴다. 결과는 { styles, styleScores } 또는 { fallback }.
async function aiStyleContext(auth, preferences, scores, selectedAestheticId) {
  if (!selectedAestheticId || !preferences.length) return { fallback: 'no_aesthetic' };
  const aestheticIds = [...new Set([...preferences.map(preference => preference.aesthetic_id),
    ...scores.map(score => score.aesthetic_id.toLowerCase())])];
  const catalog = await auth.client.select('aesthetics', [['select', 'id,style_id'], ['id', `in.(${aestheticIds.join(',')})`]]);
  if (catalog.error || !Array.isArray(catalog.data)) return { fallback: 'style_lookup_failed' };
  const styleIdByAesthetic = new Map(catalog.data.filter(row => UUID.test(row?.id) && Number.isInteger(row.style_id) && row.style_id >= 1 && row.style_id <= 7)
    .map(row => [row.id.toLowerCase(), row.style_id]));
  const styles = styleSelection(preferences, selectedAestheticId, styleIdByAesthetic);
  if (!styles) return { fallback: 'unmapped_style' };
  const styleScores = new Map();
  for (const score of scores) {
    const styleId = styleIdByAesthetic.get(score.aesthetic_id.toLowerCase()); if (styleId === undefined) continue;
    const id = score.garment_id.toLowerCase(); if (!styleScores.has(id)) styleScores.set(id, []);
    styleScores.get(id).push({ style_id: styleId, score: score.score });
  }
  return { styles, styleScores };
}

// AI 추천 준비·호출. 결과는 { data } 또는 { fallback: 원인 }이다. 이 함수의 실패는 사용자 오류가 되지 않는다.
// 원인: insufficient_wardrobe(2벌 미만, 호출 안 함), no_aesthetic, style_lookup_failed, unmapped_style,
//   no_classified_base, timeout, network, http_<상태>, invalid_response.
async function aiRecommendation({ auth, dependencies, rows, scores, preferences, selectedAestheticId, weather, requestedCount }) {
  const result = await (async () => {
    if (rows.length < MIN_GARMENTS) return { fallback: 'insufficient_wardrobe' };
    // AI recommend/scoring.py의 _known_items와 bases 규칙. 세부 분류가 없는 옷도 예비 추천에는 쓴다.
    const classified = new Set(rows.filter(row => SUBCATEGORIES[row.category]?.includes(row.attributes?.subcategory))
      .map(row => row.category));
    if (!classified.has('dress') && !(classified.has('top') && classified.has('bottom'))) {
      return { fallback: 'no_classified_base' };
    }
    if (!selectedAestheticId || !preferences.length) return { fallback: 'no_aesthetic' };
    const [context, feedback] = await Promise.all([
      aiStyleContext(auth, preferences, scores, selectedAestheticId),
      auth.client.rpc('get_my_recommendation_wear_feedback', { p_garment_ids: rows.map(row => row.id) })
    ]);
    if (context.fallback) return context;
    const { styles, styleScores } = context;
    if (feedback.error) {
      (dependencies.logger ?? console).warn(JSON.stringify({ event: 'recommendation_wear_feedback_unavailable', request_id: dependencies.requestId }));
    }
    const wardrobe = rows.map(row => {
      const id = row.id.toLowerCase();
      return wardrobeItem(row, styleScores.get(id), feedback.data?.[id]);
    });
    return requestAiRecommendation({ env: dependencies.env, request: dependencies.aiRequest ?? dependencies.request ?? fetch,
      payload: buildRecommendRequest({ weather, styles, wardrobe }), styleId: styles.main_style_id, wardrobeIds: new Set(wardrobe.map(item => item.item_id)),
      userId: auth.user.id, requestedCount, timeoutMs: dependencies.aiTimeoutMs });
  })();
  if (result.fallback) {
    // 원인 코드만 남긴다. 비밀값·응답 본문·옷 정보는 기록하지 않는다.
    (dependencies.logger ?? console).warn(JSON.stringify({ event: 'ai_recommend_fallback', cause: result.fallback, request_id: dependencies.requestId }));
  }
  return result;
}

export async function createRecommendation(req, dependencies) {
  const input = createInput(req, dependencies.requestId); if (input.error) return input.error;
  const key = idempotencyKey(req); if (!key) return failure(422, 'VALIDATION_ERROR', dependencies.requestId);
  const auth = await authenticatedUser(req, dependencies); if (auth.error) return auth.error;
  const preferencesResult = await auth.client.select('user_aesthetic_preferences', [['select', 'aesthetic_id,weight,role'],
    ['user_id', `eq.${auth.user.id}`], ['order', 'aesthetic_id.asc']]);
  if (preferencesResult.error) return preferencesResult.error;
  if (!Array.isArray(preferencesResult.data) || preferencesResult.data.some(preference => !UUID.test(preference.aesthetic_id) ||
      !Number.isFinite(preference.weight) || preference.weight <= 0 || preference.weight > 1 || !['main', 'sub'].includes(preference.role))) {
    return failure(500, 'INTERNAL_ERROR', dependencies.requestId);
  }
  const preferences = preferencesResult.data.map(preference => ({ ...preference, aesthetic_id: preference.aesthetic_id.toLowerCase() }));
  // Chip 미지정 = 메인. 지정값은 사용자의 메인·보조 중 하나여야 한다. 선호가 아예 없으면 null.
  const selectedAestheticId = input.data.aesthetic_id ?? preferences.find(preference => preference.role === 'main')?.aesthetic_id ?? null;
  if ((input.data.aesthetic_id && !preferences.some(preference => preference.aesthetic_id === input.data.aesthetic_id)) ||
      (!selectedAestheticId && preferences.length)) return failure(422, 'VALIDATION_ERROR', dependencies.requestId);
  const now = (dependencies.now ?? (() => new Date()))(); const slot = currentWeatherSlot(now);
  const grid = weatherGrid(input.data.location.lat, input.data.location.lon);
  const requestHash = stableHash({ grid, valid_at: slot, requested_count: input.data.requested_count, tpo: null,
    selected_aesthetic_id: selectedAestheticId, engine_version: ENGINE_VERSION, rules_version: RULES_VERSION });
  const reservation = await auth.client.rpc('begin_my_recommendation', { p_grid_x: grid.grid_x, p_grid_y: grid.grid_y,
    p_valid_at: slot, p_requested_count: input.data.requested_count, p_idempotency_key: key,
    p_request_hash: requestHash, p_engine_version: ENGINE_VERSION, p_rules_version: RULES_VERSION,
    p_selected_aesthetic_id: selectedAestheticId });
  if (reservation.error) return reservation.error;
  if (!reservation.data || !UUID.test(reservation.data.request_id)) return failure(500, 'INTERNAL_ERROR', dependencies.requestId);
  const internal = createInternalClient({ env: dependencies.env, request: dependencies.request ?? fetch, requestId: dependencies.requestId });
  if (internal.error) return internal.error;
  if (reservation.data.replayed === true && reservation.data.in_progress === true) {
    return failure(409, 'RECOMMENDATION_CONFLICT', dependencies.requestId, true);
  }
  if (reservation.data.replayed === true && UUID.test(reservation.data.recommendation_id ?? reservation.data.request_id)) {
    const replay = await readRecommendation(auth.client, internal, auth.user.id,
      (reservation.data.recommendation_id ?? reservation.data.request_id).toLowerCase(), dependencies.requestId);
    return replay.error ? replay.error : { status: 201, headers: baseHeaders(dependencies.requestId), body: replay.data };
  }
  if (!UUID.test(reservation.data.reservation_token)) return failure(500, 'INTERNAL_ERROR', dependencies.requestId);
  const [weatherResult, garmentsResult] = await Promise.all([
    resolveWeather(input.data.location.lat, input.data.location.lon, { ...dependencies,
      request: dependencies.request ?? fetch, now: () => now, env: dependencies.env, requestId: dependencies.requestId }),
    recommendationGarments(auth, dependencies.requestId)
  ]);
  if (weatherResult.error) return weatherResult.error;
  if (garmentsResult.error) return garmentsResult.error;
  const candidateIds = garmentsResult.data.map(row => row.id);
  const scoresResult = !candidateIds.length ? { data: [] } : await auth.client.select('garment_aesthetic_scores', [
    ['select', 'garment_id,aesthetic_id,score'], ['user_id', `eq.${auth.user.id}`],
    ['garment_id', `in.(${candidateIds.join(',')})`], ['order', 'garment_id.asc,aesthetic_id.asc']]);
  if (scoresResult.error) return scoresResult.error;
  if (!Array.isArray(scoresResult.data)) return failure(500, 'INTERNAL_ERROR', dependencies.requestId);
  const weights = aestheticWeights(preferences, selectedAestheticId);
  const weighted = new Map();
  for (const score of scoresResult.data) {
    if (!UUID.test(score.garment_id) || !UUID.test(score.aesthetic_id) || !Number.isFinite(score.score) || score.score < 0 || score.score > 1) {
      return failure(500, 'INTERNAL_ERROR', dependencies.requestId);
    }
    const weight = weights.get(score.aesthetic_id.toLowerCase()); if (weight === undefined) continue;
    const previous = weighted.get(score.garment_id) ?? { total: 0, weight: 0 };
    weighted.set(score.garment_id, { total: previous.total + score.score * weight, weight: previous.weight + weight });
  }
  const aestheticByGarment = new Map([...weighted].map(([id, value]) => [id, value.weight ? value.total / value.weight : 0.5]));
  // 2026-12-02: AI 서버 설정이 있으면 AI 점수로 고른다. 실패하면 아래 규칙 엔진으로 대신하고 그 사실을 버전 칸에 남긴다.
  const ai = aiServerUrl(dependencies.env) ? await aiRecommendation({ auth, dependencies, rows: garmentsResult.data, scores: scoresResult.data,
    preferences, selectedAestheticId, weather: weatherResult.data, requestedCount: input.data.requested_count }) : null;
  const baseOutfits = ai?.data ? outfitsFromAi(ai.data.sets, garmentsResult.data, weatherResult.data, ai.data.review)
    : combinations(garmentsResult.data, weatherResult.data, input.data.requested_count, aestheticByGarment);
  const outfits = baseOutfits
    .map(outfit => (selectedAestheticId ? { ...outfit, reason_facts: [...outfit.reason_facts, `selected_aesthetic:${selectedAestheticId}`] } : outfit));
  const missing = missingCategories(garmentsResult.data, weatherResult.data);
  if (ai?.data?.reasons.includes('no_outer_for_cold') && !missing.includes('outerwear')) missing.push('outerwear');
  // 저장한 사유를 생성·재시도·재조회에서 그대로 돌려준다. 422의 상세 원인은 추측하지 않는다.
  const shortfall = shortfallReasons(outfits.length, input.data.requested_count, missing);
  if (ai?.fallback) shortfall.push(`ai_fallback:${ai.fallback}`);
  if (ai?.data) shortfall.push(...mapAiReasons(ai.data.reasons));
  const engine = !ai ? {} : ai.data ? { p_engine_version: AI_ENGINE_VERSION, p_rules_version: `${AI_RULES_VERSION};review=${ai.data.review}` }
    : { p_engine_version: `${ENGINE_VERSION}:ai-fallback`, p_rules_version: `${RULES_VERSION};ai=${ai.fallback}` };
  const storedOutfits = outfits.map((outfit, index) => ({ rank: index + 1, scores: outfit.scores,
    reason_facts: outfit.reason_facts, explanation: outfit.explanation, explanation_source: outfit.explanation_source,
    items: outfit.garment_ids.map((garmentId, position) => ({ garment_id: garmentId, slot: String(position) })) }));
  const stored = await internal.storeRecommendation({ p_request_id: reservation.data.request_id,
    p_reservation_token: reservation.data.reservation_token, p_weather_snapshot_id: weatherResult.data.id,
    p_weather_was_stale: weatherResult.data.is_stale, p_outfits: storedOutfits, p_shortfall_reasons: shortfall, ...engine });
  if (stored.error) {
    (dependencies.logger ?? console).warn(JSON.stringify({ event: 'recommendation_store_failed',
      cause: stored.conflict ?? stored.error.body.error.code, request_id: dependencies.requestId }));
    return stored.error;
  }
  const recommendationId = stored.data.recommendation_id ?? reservation.data.request_id;
  if (!UUID.test(recommendationId)) return failure(500, 'INTERNAL_ERROR', dependencies.requestId);
  const result = await readRecommendation(auth.client, internal, auth.user.id, recommendationId.toLowerCase(), dependencies.requestId);
  return result.error ? result.error : { status: 201, headers: baseHeaders(dependencies.requestId), body: result.data };
}

export async function getRecommendation(req, dependencies) {
  const id = pathId(req, 'recommendationId'); if (!id) return failure(422, 'VALIDATION_ERROR', dependencies.requestId);
  const auth = await authenticatedUser(req, dependencies); if (auth.error) return auth.error;
  const internal = createInternalClient({ env: dependencies.env, request: dependencies.request ?? fetch, requestId: dependencies.requestId });
  if (internal.error) return internal.error;
  const result = await readRecommendation(auth.client, internal, auth.user.id, id, dependencies.requestId);
  return result.error ? result.error : { status: 200, headers: baseHeaders(dependencies.requestId), body: result.data };
}

export async function acceptRecommendation(req, dependencies) {
  const recommendationId = pathId(req, 'recommendationId'); const key = idempotencyKey(req);
  const parsed = readJsonObject(req); if (parsed.error) return failure(400, parsed.error, dependencies.requestId);
  if (!recommendationId || !key || !hasOnlyKeys(parsed.data, ACCEPT_KEYS) || !UUID.test(parsed.data.outfit_id) || !validDate(parsed.data.worn_on)) {
    return failure(422, 'VALIDATION_ERROR', dependencies.requestId);
  }
  const auth = await authenticatedUser(req, dependencies); if (auth.error) return auth.error;
  const result = await auth.client.rpc('accept_my_recommendation', { p_recommendation_id: recommendationId,
    p_outfit_id: parsed.data.outfit_id.toLowerCase(), p_worn_on: parsed.data.worn_on, p_idempotency_key: key });
  if (result.error) return result.error;
  const ootdId = result.data?.ootd_id; if (!UUID.test(ootdId)) return failure(500, 'INTERNAL_ERROR', dependencies.requestId);
  const rows = await readOotd(auth.client, auth.user.id, [['id', `eq.${ootdId}`]], dependencies);
  if (rows.error) return rows.error;
  const [entry] = rows.data;
  if (rows.data.length !== 1 || entry.wear_status !== 'worn' || entry.outfit_id !== parsed.data.outfit_id.toLowerCase()) {
    return failure(500, 'INTERNAL_ERROR', dependencies.requestId);
  }
  return { status: 201, headers: baseHeaders(dependencies.requestId), body: entry };
}

// GET /closet/gaps (2026-12-16): 옷장 빈틈. AI POST /v1/wardrobe/gaps에 옷장과 메인·보조 추구미를 보낸다.
// 화면의 보조 안내라서 AI 설정이 없거나 실패하면 오류 대신 빈 목록을 돌려준다(원인만 로그에 남긴다).
export async function closetGaps(req, dependencies) {
  const auth = await authenticatedUser(req, dependencies); if (auth.error) return auth.error;
  const done = gaps => ({ status: 200, headers: baseHeaders(dependencies.requestId), body: { gaps } });
  const skip = cause => {
    (dependencies.logger ?? console).warn(JSON.stringify({ event: 'ai_gaps_unavailable', cause, request_id: dependencies.requestId }));
    return done([]);
  };
  if (!aiServerUrl(dependencies.env, 'v1/wardrobe/gaps')) return done([]);
  const [preferencesResult, garmentsResult] = await Promise.all([
    auth.client.select('user_aesthetic_preferences', [['select', 'aesthetic_id,role'],
      ['user_id', `eq.${auth.user.id}`], ['order', 'aesthetic_id.asc']]),
    recommendationGarments(auth, dependencies.requestId)
  ]);
  if (preferencesResult.error) return preferencesResult.error;
  const preferences = (Array.isArray(preferencesResult.data) ? preferencesResult.data : [])
    .filter(preference => UUID.test(preference?.aesthetic_id) && ['main', 'sub'].includes(preference.role))
    .map(preference => ({ ...preference, aesthetic_id: preference.aesthetic_id.toLowerCase() }));
  if (garmentsResult.error) return garmentsResult.error;
  const rows = garmentsResult.data.slice(0, CANDIDATE_LIMIT);
  const scoresResult = !rows.length ? { data: [] } : await auth.client.select('garment_aesthetic_scores', [
    ['select', 'garment_id,aesthetic_id,score'], ['user_id', `eq.${auth.user.id}`],
    ['garment_id', `in.(${rows.map(row => row.id).join(',')})`], ['order', 'garment_id.asc,aesthetic_id.asc']]);
  if (scoresResult.error) return scoresResult.error;
  const scores = (Array.isArray(scoresResult.data) ? scoresResult.data : []).filter(score => UUID.test(score?.garment_id) &&
    UUID.test(score.aesthetic_id) && Number.isFinite(score.score) && score.score >= 0 && score.score <= 1);
  const main = preferences.find(preference => preference.role === 'main')?.aesthetic_id ?? null;
  const context = await aiStyleContext(auth, preferences, scores, main);
  if (context.fallback) return skip(context.fallback);
  const wardrobe = rows.map(row => wardrobeItem(row, context.styleScores.get(row.id.toLowerCase())));
  const result = await requestAiGaps({ env: dependencies.env, request: dependencies.aiRequest ?? dependencies.request ?? fetch,
    payload: { main_style_id: context.styles.main_style_id, sub_style_ids: context.styles.sub_style_ids, wardrobe },
    userId: auth.user.id, timeoutMs: dependencies.aiTimeoutMs });
  return result.fallback ? skip(result.fallback) : done(result.data);
}
