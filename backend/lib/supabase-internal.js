import { failure } from './errors.js';
import { projectUrl, signedStorageUrl, storageObjectMissing } from './supabase-user.js';

function headers(env) {
  const secret = env.SUPABASE_SECRET_KEY;
  if (typeof secret !== 'string' || secret.length < 20 || /\s/.test(secret)) return null;
  return { apikey: secret, Authorization: `Bearer ${secret}`, Accept: 'application/json' };
}

export function callbackSecret(env) {
  const value = env.AI_CALLBACK_HMAC_SECRET;
  return typeof value === 'string' && value.length >= 32 ? value : null;
}

export function createInternalClient({ env, request = fetch, requestId }) {
  const base = projectUrl(env); const internalHeaders = headers(env);
  if (!base || !internalHeaders) return { error: failure(503, 'INTERNAL_INTEGRATION_NOT_CONFIGURED', requestId) };
  async function call(url, options) {
    try { return await request(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(5000) }); }
    catch { return null; }
  }
  async function internalRpc(name, args) {
    const allowed = new Set(['find_weather_snapshot', 'upsert_weather_snapshot', 'get_weather_snapshot', 'store_recommendation',
      'follow_inputs', 'store_follow_result']);
    if (!allowed.has(name)) return { error: failure(500, 'INTERNAL_ERROR', requestId) };
    const url = new URL(`/rest/v1/rpc/${name}`, base);
    const response = await call(url, { method: 'POST', headers: { ...internalHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
    if (!response) return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
    let payload; try { payload = await response.json(); } catch { payload = null; }
    if (response.status === 200 && payload === null && name === 'find_weather_snapshot') return { missing: true };
    if (response.status === 200 && payload && typeof payload === 'object') return { data: payload };
    const message = typeof payload?.message === 'string' ? payload.message : '';
      // AI를 기다리는 사이 탈퇴·만료 등으로 저장 전제가 사라질 수 있다. 조회용 missing을 저장 성공으로 넘기지 않는다.
      if (name === 'store_recommendation' && ['recommendation_not_found', 'weather_not_found', 'weather_snapshot_not_found',
          'stale_recommendation_reservation', 'recommendation_result_conflict'].includes(message)) {
        return { error: failure(409, 'RECOMMENDATION_CONFLICT', requestId), conflict: message };
      }
    if (['weather_snapshot_not_found', 'weather_not_found', 'recommendation_not_found'].includes(message)) return { missing: true };
    if (message === 'idempotency_conflict') return { error: failure(409, 'IDEMPOTENCY_CONFLICT', requestId) };
    if (['inactive_garment', 'garment_unavailable', 'invalid_weather_slot', 'weather_snapshot_not_eligible',
        'recommendation_conflict', 'recommendation_not_finalizable'].includes(message)) {
      return { error: failure(409, 'RECOMMENDATION_CONFLICT', requestId) };
    }
    if (message.startsWith('invalid_')) return { error: failure(422, 'VALIDATION_ERROR', requestId) };
    return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
  }
  // AI 서버 v1 분석 경로(2026-12-02, migration 20261202090004). 서버 전용 RPC만 부른다.
  async function analysisRpc(name, args) {
    const url = new URL(`/rest/v1/rpc/${name}`, base);
    const response = await call(url, { method: 'POST', headers: { ...internalHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
    if (!response) return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
    let payload; try { payload = await response.json(); } catch { payload = null; }
    if (response.status === 200) return payload && typeof payload === 'object' && !Array.isArray(payload) ? { data: payload }
      : { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
    const message = typeof payload?.message === 'string' ? payload.message : '';
    if (message === 'job_not_found') return { error: failure(404, 'ANALYSIS_JOB_NOT_FOUND', requestId) };
    if (['callback_conflict', 'callback_in_progress', 'stale_lease', 'terminal_job', 'invalid_job_state', 'source_asset_not_ready',
      'cutout_asset_not_verified'].includes(message)) return { error: failure(409, 'ANALYSIS_CONFLICT', requestId) };
    if (message.startsWith('invalid_') || message.startsWith('duplicate_') || message === 'missing_storage_fence') {
      return { error: failure(422, 'VALIDATION_ERROR', requestId) };
    }
    return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
  }
  // 기존 worker 콜백의 결과 적용 RPC(apply_analysis_result, apply_analysis_overlap_result).
  async function applyLegacyResult(name, args) {
    const url = new URL(`/rest/v1/rpc/${name}`, base);
    const response = await call(url, { method: 'POST', headers: { ...internalHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
    if (!response) return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
    let payload; try { payload = await response.json(); } catch { payload = null; }
    if (response.status === 200) return payload && typeof payload === 'object' ? { data: payload }
      : { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
    const message = typeof payload?.message === 'string' ? payload.message : '';
    if (message === 'job_not_found') return { error: failure(404, 'ANALYSIS_JOB_NOT_FOUND', requestId) };
    if (['callback_conflict', 'stale_lease', 'terminal_job', 'invalid_job_state'].includes(message)) {
      return { error: failure(409, 'ANALYSIS_CONFLICT', requestId) };
    }
    if (message.startsWith('invalid_')) return { error: failure(422, 'VALIDATION_ERROR', requestId) };
    return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
  }
  function storagePath(path) {
    return typeof path === 'string' && path.length >= 1 && path.length <= 1024 &&
      path.split('/').every(segment => segment && segment !== '.' && segment !== '..');
  }
  return {
    beginAnalysisAiDispatch(jobId, leaseSeconds) {
      return analysisRpc('begin_analysis_ai_dispatch', { p_job_id: jobId, p_lease_seconds: leaseSeconds });
    },
    finishAnalysisAiDispatch(aiJobId, accepted, errorCode = null) {
      return analysisRpc('finish_analysis_ai_dispatch', { p_ai_job_id: aiJobId, p_accepted: accepted, p_error_code: errorCode });
    },
    expireAnalysisAiDispatch(jobId) { return analysisRpc('expire_analysis_ai_dispatch', { p_job_id: jobId }); },
    getAnalysisAiDispatch(aiJobId) { return analysisRpc('get_analysis_ai_dispatch', { p_ai_job_id: aiJobId }); },
    applyAnalysisAiResult(args) { return analysisRpc('apply_analysis_ai_result', args); },
    // 원본 사진을 AI 서버가 내려받을 signed URL(closet-private만).
    async signClosetObject(path, expiresIn) {
      if (!storagePath(path) || !Number.isInteger(expiresIn) || expiresIn < 60 || expiresIn > 3600) {
        return { error: failure(500, 'INTERNAL_ERROR', requestId) };
      }
      const encoded = ['closet-private', ...path.split('/')].map(encodeURIComponent).join('/');
      const response = await call(new URL(`/storage/v1/object/sign/${encoded}`, base), { method: 'POST',
        headers: { ...internalHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn }) });
      if (!response || response.status !== 200) return { error: failure(503, 'STORAGE_UNAVAILABLE', requestId, true) };
      let payload; try { payload = await response.json(); } catch { payload = null; }
      const url = signedStorageUrl(payload?.signedURL ?? payload?.signedUrl, base, 'closet-private');
      return url && url.pathname === `/storage/v1/object/sign/${encoded}` ? { data: { url: String(url) } }
        : { error: failure(503, 'STORAGE_UNAVAILABLE', requestId, true) };
    },
    // 누끼 PNG를 AI 서버가 PUT할 signed upload URL. 이전 회차의 남은 파일을 덮어쓸 수 있게 x-upsert를 켠다.
    async createClosetUploadUrl(path) {
      if (!storagePath(path)) return { error: failure(500, 'INTERNAL_ERROR', requestId) };
      const encoded = ['closet-private', ...path.split('/')].map(encodeURIComponent).join('/');
      const expectedPath = `/storage/v1/object/upload/sign/${encoded}`;
      const response = await call(new URL(expectedPath, base), { method: 'POST',
        headers: { ...internalHeaders, 'Content-Type': 'application/json', 'x-upsert': 'true' }, body: '{}' });
      if (!response || response.status !== 200) return { error: failure(503, 'STORAGE_UNAVAILABLE', requestId, true) };
      let payload; try { payload = await response.json(); } catch { payload = null; }
      if (typeof payload?.url !== 'string') return { error: failure(503, 'STORAGE_UNAVAILABLE', requestId, true) };
      let signed;
      try { signed = payload.url.startsWith('/object/') ? new URL(`/storage/v1${payload.url}`, base) : new URL(payload.url, base); }
      catch { return { error: failure(503, 'STORAGE_UNAVAILABLE', requestId, true) }; }
      if (signed.protocol !== 'https:' || signed.hostname !== base.hostname || signed.port || signed.username || signed.password ||
          signed.hash || signed.pathname !== expectedPath || [...signed.searchParams.keys()].length !== 1 || !signed.searchParams.get('token')) {
        return { error: failure(503, 'STORAGE_UNAVAILABLE', requestId, true) };
      }
      return { data: { url: String(signed) } };
    },
    findWeatherSnapshot(args) { return internalRpc('find_weather_snapshot', args); },
    upsertWeatherSnapshot(args) { return internalRpc('upsert_weather_snapshot', args); },
    getWeatherSnapshot(snapshotId) { return internalRpc('get_weather_snapshot', { p_snapshot_id: snapshotId }); },
    storeRecommendation(args) { return internalRpc('store_recommendation', args); },
    followInputs(args) { return internalRpc('follow_inputs', args); },
    storeFollowResult(args) { return internalRpc('store_follow_result', args); },
    async projectFeedPosts(actorId, postIds) {
      if (typeof actorId !== 'string' || !Array.isArray(postIds) || postIds.length < 1 || postIds.length > 100) {
        return { error: failure(500, 'INTERNAL_ERROR', requestId) };
      }
      const url = new URL('/rest/v1/rpc/project_feed_posts', base);
      const response = await call(url, { method: 'POST', headers: { ...internalHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_actor_id: actorId, p_post_ids: postIds }) });
      if (!response) return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
      try {
        const rows = await response.json();
        return response.status === 200 && Array.isArray(rows) ? { data: rows }
          : { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
      } catch { return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) }; }
    },
    async getFeedMediaFence(actorId, postId, mediaId) {
      const url = new URL('/rest/v1/rpc/get_feed_media_fence', base);
      const response = await call(url, { method: 'POST', headers: { ...internalHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_actor_id: actorId, p_post_id: postId, p_media_id: mediaId }) });
      if (!response || response.status !== 200) return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
      try {
        const data = await response.json(); return data === null ? { missing: true }
          : data && typeof data === 'object' ? { data } : { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
      } catch { return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) }; }
    },
    async projectVisibleLikes(actorId, cursor, limit) {
      const url = new URL('/rest/v1/rpc/project_my_visible_likes', base);
      const response = await call(url, { method: 'POST', headers: { ...internalHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({
        p_actor_id: actorId, p_cursor_at: cursor?.at ?? null, p_cursor_post_id: cursor?.id ?? null, p_limit: limit
      }) });
      if (!response || response.status !== 200) return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
      try { const data = await response.json(); return Array.isArray(data) ? { data } : { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) }; }
      catch { return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) }; }
    },
    // 원본 파일은 앱이나 백엔드로 내려받지 않는다. DB에서 확인한 누끼만 별도 경로에 복사한다.
    async copyFeedCutout(owner, post, item, batch) {
      const source = item?.source;
      const extension = typeof source === 'string' && source.endsWith('.jpg') ? '.jpg' : '.png';
      const target = owner + '/' + post + '/items/' + item?.id + '/' + batch + extension;
      if (!storagePath(source) || !source.startsWith(owner + '/') ||
          !/^[a-f0-9-]{36}\/[a-f0-9-]{36}\/cutouts\/[a-zA-Z0-9_./-]+\.(?:png|jpg)$/.test(source) ||
          item.destination !== target || !storagePath(target)) return false;
      const response = await call(new URL('/storage/v1/object/copy', base), {
        method: 'POST', headers: { ...internalHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ bucketId: 'closet-private', sourceKey: source, destinationBucket: 'feed-private',
          destinationKey: target, copyMetadata: false, metadata: {} })
      });
      return response?.status === 200;
    },
    async signFeedStorage(paths, expiresIn = 300) {
      if (!Array.isArray(paths) || paths.length < 1 || paths.length > 100 ||
          paths.some(path => typeof path !== 'string' || !path || path.length > 1024)) {
        return { error: failure(500, 'INTERNAL_ERROR', requestId) };
      }
      const url = new URL('/storage/v1/object/sign/feed-private', base);
      const response = await call(url, { method: 'POST', headers: { ...internalHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expiresIn, paths }) });
      if (!response || response.status !== 200) return { error: failure(503, 'STORAGE_UNAVAILABLE', requestId, true) };
      try {
        const data = await response.json();
        return Array.isArray(data) ? { data } : { error: failure(503, 'STORAGE_UNAVAILABLE', requestId, true) };
      } catch { return { error: failure(503, 'STORAGE_UNAVAILABLE', requestId, true) }; }
    },
    async inspectAnalysisCallback(args) {
      const url = new URL('/rest/v1/rpc/inspect_analysis_callback', base);
      const response = await call(url, { method: 'POST', headers: { ...internalHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
      if (!response) return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
      let payload; try { payload = await response.json(); } catch { payload = null; }
      if (response.status === 200 && payload && typeof payload === 'object') return { data: payload };
      const message = typeof payload?.message === 'string' ? payload.message : '';
      if (message === 'job_not_found') return { error: failure(404, 'ANALYSIS_JOB_NOT_FOUND', requestId) };
      if (['callback_conflict', 'callback_in_progress', 'stale_lease', 'terminal_job', 'invalid_job_state'].includes(message)) {
        return { error: failure(409, 'ANALYSIS_CONFLICT', requestId) };
      }
      if (message.startsWith('invalid_')) return { error: failure(422, 'VALIDATION_ERROR', requestId) };
      return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
    },
    async inspectMimicCallback(args) {
      const url = new URL('/rest/v1/rpc/inspect_mimic_callback', base);
      const response = await call(url, { method: 'POST', headers: { ...internalHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
      if (!response) return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
      let payload; try { payload = await response.json(); } catch { payload = null; }
      if (response.status === 200 && payload && typeof payload === 'object') return { data: payload };
      const message = typeof payload?.message === 'string' ? payload.message : '';
      if (message === 'mimic_job_not_found') return { error: failure(404, 'MIMIC_JOB_NOT_FOUND', requestId) };
      if (['callback_conflict', 'callback_in_progress', 'stale_lease'].includes(message)) {
        return { error: failure(409, 'MIMIC_CONFLICT', requestId) };
      }
      if (message.startsWith('invalid_')) return { error: failure(422, 'VALIDATION_ERROR', requestId) };
      return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
    },
    async getAnalysisCutoutFence(jobId, objectKey) {
      const url = new URL('/rest/v1/rpc/get_analysis_cutout_fence', base);
      const response = await call(url, { method: 'POST', headers: { ...internalHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_job_id: jobId, p_object_key: objectKey }) });
      if (!response) return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
      let payload; try { payload = await response.json(); } catch { payload = null; }
      if (response.status === 200 && payload && typeof payload === 'object') return { data: payload };
      const message = typeof payload?.message === 'string' ? payload.message : '';
      if (message === 'job_not_found') return { error: failure(404, 'ANALYSIS_JOB_NOT_FOUND', requestId) };
      if (['cutout_not_found', 'cutout_asset_not_verified'].includes(message)) return { missing: true };
      if (message.startsWith('invalid_')) return { error: failure(422, 'VALIDATION_ERROR', requestId) };
      return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
    },
    async getAnalysisJob(jobId) {
      const url = new URL('/rest/v1/analysis_jobs', base);
      url.searchParams.set('select', 'id,user_id,batch_id,status,attempt,lease_token,lease_expires_at');
      url.searchParams.set('id', `eq.${jobId}`);
      const response = await call(url, { headers: internalHeaders });
      if (!response) return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
      if (response.status !== 200) return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
      try {
        const rows = await response.json();
        if (!Array.isArray(rows)) throw Error('shape');
        if (rows.length === 0) return { error: failure(404, 'ANALYSIS_JOB_NOT_FOUND', requestId) };
        return rows.length === 1 ? { data: rows[0] } : { error: failure(500, 'INTERNAL_ERROR', requestId) };
      } catch { return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) }; }
    },
    async readStoragePrefix(path, maxBytes = 65536) {
      if (typeof path !== 'string' || path.length < 1 || path.length > 1024 ||
          path.split('/').some(segment => !segment || segment === '.' || segment === '..')) {
        return { error: failure(500, 'INTERNAL_ERROR', requestId) };
      }
      const encoded = ['closet-private', ...path.split('/')].map(encodeURIComponent).join('/');
      const url = new URL(`/storage/v1/object/authenticated/${encoded}`, base);
      const response = await call(url, { method: 'GET', headers: { ...internalHeaders, Range: `bytes=0-${maxBytes - 1}` } });
      if (!response) return { error: failure(503, 'STORAGE_UNAVAILABLE', requestId, true) };
      if (await storageObjectMissing(response)) return { missing: true };
      if (![200, 206].includes(response.status)) return { error: failure(503, 'STORAGE_UNAVAILABLE', requestId, true) };
      const chunks = []; let length = 0;
      try {
        if (response.body?.getReader) {
          const reader = response.body.getReader();
          while (length < maxBytes) {
            const { done, value } = await reader.read(); if (done) break;
            const take = value.subarray(0, maxBytes - length); chunks.push(take); length += take.length;
            if (take.length < value.length || length === maxBytes) { await reader.cancel(); break; }
          }
        } else {
          const value = new Uint8Array(await response.arrayBuffer()); chunks.push(value.subarray(0, maxBytes)); length = Math.min(value.length, maxBytes);
        }
      } catch { return { error: failure(503, 'STORAGE_UNAVAILABLE', requestId, true) }; }
      const bytes = new Uint8Array(length); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      return { data: { bytes, status: response.status, contentType: response.headers?.get?.('content-type') ?? null,
        contentRange: response.headers?.get?.('content-range') ?? null,
        contentLength: response.headers?.get?.('content-length') ?? null } };
    },
    applyAnalysisResult(args) { return applyLegacyResult('apply_analysis_result', args); },
    // 겹침 반려(2026-12-02 이슈 #11, migration 20261202090005). 오류 매핑은 apply_analysis_result와 같다.
    applyAnalysisOverlapResult(args) { return applyLegacyResult('apply_analysis_overlap_result', args); },
    applyAnalysisAiOverlapResult(args) { return analysisRpc('apply_analysis_ai_overlap_result', args); },
    async applyMimicResult(args) {
      const url = new URL('/rest/v1/rpc/apply_mimic_result', base);
      const response = await call(url, { method: 'POST', headers: { ...internalHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
      if (!response) return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
      let payload; try { payload = await response.json(); } catch { payload = null; }
      if (response.status === 200) return payload && typeof payload === 'object' ? { data: payload }
        : { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
      const message = typeof payload?.message === 'string' ? payload.message : '';
      if (message === 'mimic_job_not_found') return { error: failure(404, 'MIMIC_JOB_NOT_FOUND', requestId) };
      if (['callback_conflict', 'callback_in_progress', 'stale_lease', 'candidate_fence_changed'].includes(message)) {
        return { error: failure(409, 'MIMIC_CONFLICT', requestId) };
      }
      if (message.startsWith('invalid_')) return { error: failure(422, 'VALIDATION_ERROR', requestId) };
      return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
    },
    // DELETE /me (track B, 2026-10-10): purge every public row + queue Storage objects. Idempotent.
    async purgeAccountData(userId) {
      const url = new URL('/rest/v1/rpc/purge_account_data', base);
      const response = await call(url, { method: 'POST', headers: { ...internalHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_user_id: userId }) });
      if (!response) return { error: failure(503, 'SUPABASE_UNAVAILABLE', requestId, true) };
      let payload; try { payload = await response.json(); } catch { payload = null; }
      if (response.status === 200 && payload && typeof payload === 'object' && payload.user_id === userId &&
          typeof payload.profile_deleted === 'boolean' && Number.isInteger(payload.storage_objects_enqueued)) return { data: payload };
      return { error: failure(503, 'ACCOUNT_DELETION_INCOMPLETE', requestId, true) };
    },
    // Supabase Auth Admin API. 404 = already deleted by an earlier attempt.
    async deleteAuthUser(userId) {
      const url = new URL(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, base);
      const response = await call(url, { method: 'DELETE', headers: internalHeaders });
      if (!response) return { error: failure(503, 'AUTH_UNAVAILABLE', requestId, true) };
      if ([200, 204, 404].includes(response.status)) return { data: { deleted: response.status !== 404 } };
      return { error: failure(503, 'ACCOUNT_DELETION_INCOMPLETE', requestId, true) };
    }
  };
}
