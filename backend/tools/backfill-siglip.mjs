// node tools/backfill-siglip.mjs [--apply] [--limit 100]
// 저장한 특징값이 없는 옷만 처리한다. 사진과 특징값은 메모리에서만 사용한다.
import { parseArgs } from 'node:util';
import { aiServerEndpoint } from '../lib/ai-recommend.js';
import { validSiglip } from '../lib/ai-follow.js';

const { values } = parseArgs({ options: { apply: { type: 'boolean' }, limit: { type: 'string', default: '100' } } });
const limit = Number(values.limit);
if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('처리 수는 1~500 사이의 정수여야 합니다.');
const env = process.env;
const url = new URL(env.SUPABASE_URL);
const embed = aiServerEndpoint(env, 'v1/embed');
if (!env.SUPABASE_SECRET_KEY || url.protocol !== 'https:' || (values.apply && !embed)) throw new Error('서버 설정을 확인하세요.');
const auth = { apikey: env.SUPABASE_SECRET_KEY, Authorization: 'Bearer ' + env.SUPABASE_SECRET_KEY };

async function send(target, options, timeout = 15000) {
  const res = await fetch(target, { ...options, redirect: 'error', signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res;
}
async function rpc(name, args) {
  const r = await send(new URL('/rest/v1/rpc/' + name, url),
    { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  return r.json();
}
async function fill(row) {
  const parts = row.object_key.split('/');
  if (parts.some(s => !s || s === '.' || s === '..') || !['image/png', 'image/jpeg'].includes(row.content_type)) {
    throw new Error('사진 형식 오류');
  }
  const path = '/storage/v1/object/authenticated/closet-private/' + parts.map(encodeURIComponent).join('/');
  const photo = await send(new URL(path, url), { headers: auth });
  const file = await photo.blob();
  if (!file.size || file.size > 20 * 1024 * 1024) throw new Error('사진 크기 오류');
  const form = new FormData();
  form.append('file', file, row.content_type === 'image/png' ? 'item.png' : 'item.jpg');
  const r = await send(embed, { method: 'POST', headers: { 'X-AI-Server-Secret': env.AI_SERVER_SECRET }, body: form }, 60000);
  const result = await r.json();
  if (result.model_version !== 'marqo-fashion-siglip' || !validSiglip(result.embedding)) throw new Error('특징값 오류');
  return rpc('insert_missing_siglip', { p_id: row.id, p_asset_id: row.asset_id, p_object_id: row.object_id,
    p_updated_at: row.updated_at, p_embedding: result.embedding });
}
const rows = await rpc('list_missing_siglip', { p_limit: limit });
console.log('대상', rows.length);
if (values.apply) {
  let saved = 0, skipped = 0, failed = 0;
  for (const row of rows) {
    try {
      if (await fill(row)) saved++;
      else skipped++;
    } catch (e) {
      failed++;
      console.error('실패', /^HTTP \d+$/.test(e.message) ? e.message : e.name);
      if (failed >= 3) break;
    }
    if ((saved + skipped + failed) % 10 === 0) console.log({ saved, skipped, failed });
  }
  console.log({ saved, skipped, failed });
  if (failed) process.exitCode = 1;
}
