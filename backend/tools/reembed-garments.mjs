// FashionCLIP(512-dim) → SigLIP(768-dim) 가먼트 임베딩 마이그레이션.
//
// 배경: 2026-12-04 AI 서버가 SigLIP으로 전환된 이후 신규 분석 의류는 768-dim
//       임베딩을 갖지만, 그 이전에 등록된 의류는 512-dim FashionCLIP 임베딩을
//       갖고 있어 따라입기(mimic) 매칭 시 모델 버전 불일치로 후보에서 제외된다.
//
// 동작:
//   1. garment_embeddings 에서 model_version='fashion-clip-vitb32' 행 조회
//   2. 각 가먼트의 cutout 이미지를 Supabase Storage 에서 다운로드
//   3. AI 서버 POST /v1/embed 로 SigLIP 임베딩 요청
//   4. garment_embeddings 의 model_version·embedding 업데이트
//
// 사용:
//   SUPABASE_URL=https://xxx.supabase.co \
//   SUPABASE_SECRET_KEY=<service_role_key> \
//   AI_SERVER_BASE_URL=https://ai.example.com \
//   AI_SERVER_SECRET=<secret> \
//   node backend/tools/reembed-garments.mjs
//
//   --dry-run      실제 변경 없이 대상 수만 출력
//   --batch-size N 한 번에 처리할 수 (기본 20)
//   --offset N     실패 후 이어서 실행할 시작 위치

import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    'dry-run':    { type: 'boolean', default: false },
    'batch-size': { type: 'string',  default: '20' },
    'offset':     { type: 'string',  default: '0' },
  },
});

const SUPABASE_URL    = (process.env.SUPABASE_URL    ?? '').replace(/\/$/, '');
const SUPABASE_KEY    = process.env.SUPABASE_SECRET_KEY ?? '';
const AI_BASE_URL     = (process.env.AI_SERVER_BASE_URL ?? '').replace(/\/$/, '');
const AI_SECRET       = process.env.AI_SERVER_SECRET ?? '';
const OLD_MODEL       = 'fashion-clip-vitb32';
const batchSize       = Math.min(Math.max(parseInt(args['batch-size'], 10) || 20, 1), 500);
const offset          = Math.max(parseInt(args['offset'], 10) || 0, 0);

if (!SUPABASE_URL || !SUPABASE_KEY || !AI_BASE_URL || !AI_SECRET) {
  console.error('필요한 환경변수: SUPABASE_URL, SUPABASE_SECRET_KEY, AI_SERVER_BASE_URL, AI_SERVER_SECRET');
  process.exit(1);
}

const sbHeaders = { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` };

async function sbGet(path, params = {}) {
  const url = new URL(`${SUPABASE_URL}/rest/v1/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: sbHeaders });
  if (!res.ok) throw new Error(`Supabase GET ${path} → ${res.status}`);
  return res.json();
}

async function sbPatch(path, params = {}, body = {}) {
  const url = new URL(`${SUPABASE_URL}/rest/v1/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method: 'PATCH',
    headers: { ...sbHeaders, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify(body),
  });
  return res.ok;
}

async function downloadImage(bucket, objectKey) {
  const res = await fetch(`${SUPABASE_URL}/storage/v1/object/${bucket}/${objectKey}`, { headers: sbHeaders });
  if (!res.ok) return null;
  return res.arrayBuffer();
}

async function getEmbedding(imageBuffer, contentType) {
  const form = new FormData();
  form.append('file', new Blob([imageBuffer], { type: contentType }), 'garment.jpg');
  const res = await fetch(`${AI_BASE_URL}/v1/embed`, {
    method: 'POST',
    headers: { 'X-AI-Server-Secret': AI_SECRET },
    body: form,
  });
  if (!res.ok) return null;
  return res.json();
}

// 1. 재임베딩 대상 조회
const items = await sbGet('garment_embeddings', {
  model_version: `eq.${OLD_MODEL}`,
  select: 'garment_id,user_id',
  limit: String(batchSize),
  offset: String(offset),
});
console.log(`대상: ${items.length}개 (offset=${offset}, batch_size=${batchSize})`);

if (args['dry-run'] || items.length === 0) process.exit(0);

let success = 0, skip = 0, fail = 0;

for (const [i, item] of items.entries()) {
  const { garment_id } = item;
  const prefix = `[${i + 1}/${items.length}] ${garment_id}`;

  // 2. cutout 이미지 경로 조회 (소프트 삭제된 옷 제외)
  const garments = await sbGet('garments', {
    id: `eq.${garment_id}`,
    deleted_at: 'is.null',
    select: 'id,garment_assets(bucket_id,object_key,content_type)',
  }).catch(() => null);

  const asset = garments?.[0]?.garment_assets;
  if (!asset?.bucket_id || !asset?.object_key) {
    console.log(`${prefix}: skip (삭제된 가먼트 또는 asset 없음)`);
    skip++;
    continue;
  }

  // 3. Storage 에서 이미지 다운로드
  const imageBuffer = await downloadImage(asset.bucket_id, asset.object_key);
  if (!imageBuffer) {
    console.log(`${prefix}: fail (이미지 다운로드 실패)`);
    fail++;
    continue;
  }

  // 4. AI 서버에서 SigLIP 임베딩 요청
  const result = await getEmbedding(imageBuffer, asset.content_type ?? 'image/jpeg');
  if (!result?.embedding) {
    console.log(`${prefix}: fail (임베딩 요청 실패)`);
    fail++;
    continue;
  }

  // 5. garment_embeddings 업데이트
  const updated = await sbPatch(
    'garment_embeddings',
    { garment_id: `eq.${garment_id}` },
    { model_version: result.model_version, embedding: result.embedding },
  );
  if (!updated) {
    console.log(`${prefix}: fail (DB 업데이트 실패)`);
    fail++;
    continue;
  }

  console.log(`${prefix}: ok`);
  success++;
}

console.log(`\n완료: 성공 ${success} / 스킵 ${skip} / 실패 ${fail} (전체 ${items.length})`);
if (fail > 0) {
  console.log(`실패 항목은 --offset ${offset + success + skip} 으로 이어서 실행하세요.`);
  process.exit(1);
}
