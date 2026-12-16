import { aiServerEndpoint, postAi } from './ai-recommend.js';
import { createInternalClient } from './supabase-internal.js';

const SIGLIP_DIM = 768;
export function validSiglip(vector) {
  return Array.isArray(vector) && vector.length === SIGLIP_DIM &&
    vector.every(n => Number.isFinite(n) && Math.abs(n) <= 1) && vector.some(n => n !== 0);
}

// AI에는 이번 요청에서만 쓰는 번호를 보낸다. 실제 옷 ID와 계정, 사진 주소는 보내지 않는다.
function encode(rows, prefix) {
  return rows.map(({ category, pattern, embedding }, i) =>
    ({ item_id: prefix + i, category, pattern, embedding }));
}

export async function followMatches(inputs, { env, aiRequest, request, aiTimeoutMs = 3000 }) {
  const url = aiServerEndpoint(env, 'v1/follow');
  const { post_items: src, wardrobe: closet } = inputs;
  if (!url || !Array.isArray(src) || !src.length || src.length > 10 ||
      !Array.isArray(closet) || !closet.length || closet.length > 200 ||
      ![...src, ...closet].every(row => row?.item_id && row.category && validSiglip(row.embedding))) return null;
  const payload = { post_items: encode(src, 'p'), wardrobe: encode(closet, 'w') };
  const { value } = await postAi({ env, request: aiRequest ?? request ?? fetch, url, payload, timeoutMs: aiTimeoutMs });
  if (!value || value.model_mismatch !== false || !Number.isFinite(value.rate) || value.rate < 0 || value.rate > 100 ||
      !Array.isArray(value.matches) || value.matches.length !== src.length) return null;

  const matches = new Map(value.matches.map(m => [m?.post_item_id, m]));
  const candidates = new Map(closet.map((row, i) => ['w' + i, row]));
  const used = new Set();
  const result = [];
  for (const [i, item] of src.entries()) {
    const match = matches.get('p' + i);
    if (!match || !Number.isFinite(match.similarity) || match.similarity < 0 || match.similarity > 1) return null;
    const chosen = candidates.get(match.wardrobe_item_id);
    if (match.wardrobe_item_id !== null) {
      if (!chosen || chosen.category !== item.category || used.has(chosen.item_id)) return null;
      used.add(chosen.item_id);
    } else if (match.similarity !== 0 || closet.some(c => c.category === item.category)) return null;
    // AI 계약상 전체 매칭률이 0이면 빈 결과다. 기존 응답은 원점수 대신 등급만 노출한다.
    const found = chosen && value.rate > 0;
    result.push({ post_item_id: item.item_id, garment_id: found ? chosen.item_id : null,
      similarity: found ? match.similarity : null });
  }
  return result;
}

export async function tryAiFollow(actor, args, dependencies) {
  if (!aiServerEndpoint(dependencies.env, 'v1/follow')) return null;
  const client = createInternalClient(dependencies);
  if (client.error) return null;
  const scope = { p_actor_id: actor, p_post_id: args.p_post_id };
  const { data } = await client.followInputs(scope);
  if (!data?.revision) return null;
  const matches = await followMatches(data, dependencies);
  if (!matches) return null;
  await client.storeFollowResult({ ...scope, ...args, p_revision: data.revision, p_matches: matches });
}
