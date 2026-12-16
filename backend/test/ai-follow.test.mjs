import test from 'node:test';
import assert from 'node:assert/strict';
import { followMatches, validSiglip } from '../lib/ai-follow.js';
import { createMimicJobResponse } from '../lib/mimic.js';

const id = n => 'bb000000-0000-4000-8000-' + String(n).padStart(12, '0');
const env = { AI_SERVER_BASE_URL: 'https://ai.example.test', AI_SERVER_SECRET: 'test-ai',
  SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'publishable-test',
  SUPABASE_SECRET_KEY: 'internal-test-key-for-supabase' };
const embedding = Array(768).fill(0.01);
const row = (n, category = 'top') => ({ item_id: id(n), category, embedding, pattern: 'stripe', asset_id: id(99) });
const data = { revision: 'rev', post_items: [row(1)], wardrobe: [row(2),row(3)] };
const match = { post_item_id: 'p0', wardrobe_item_id: 'w1', similarity: 0.82 };
const value = { rate: 80, model_mismatch: false, matches: [match] };
const ok = payload => ({ status: 200, json: async () => payload });
const args = { p_post_id: id(10), p_idempotency_key: 'follow-test' };
const req = { headers: { authorization: 'Bearer header.payload.signature', 'idempotency-key': args.p_idempotency_key,
  'content-type': 'application/json' }, body: { post_id: args.p_post_id } };
function result(model) {
  return { id: id(11), post_id: id(10), status: 'succeeded', model_version: model, coverage: 1, grade: 'high', error: null,
    matches: [{ source_item_key: 'item:' + id(1), post_item_id: id(1), category: 'top', garment_id: id(3), grade: 'high', reason: 'ok' }] };
}

test('따라입기는 사용자 확인 후 서버에서만 벡터를 읽고 요청별 번호로 바꾼다', async () => {
  const calls = [];
  const request = async (url, opts) => {
    calls.push({ url: String(url), opts });
    if (String(url).endsWith('/user')) return ok({ id: id(7) });
    if (String(url).endsWith('/follow_inputs')) return ok(data);
    if (String(url).endsWith('/v1/follow')) return ok(value);
    if (String(url).endsWith('/store_follow_result')) return ok({stored:true});
    return ok(result('ai-follow-siglip-v1'));
  };
  const r = await createMimicJobResponse(req, { request, env, requestId: id(9) });
  assert.equal(r.status, 202);
  assert.equal(r.body.model_version,'ai-follow-siglip-v1');
  assert.equal(calls.length,5);
  assert.match(calls[4].url,/create_my_mimic_job$/);
  assert.equal(calls[4].opts.headers.Authorization,req.headers.authorization);
  assert.deepEqual(JSON.parse(calls[1].opts.body), { p_actor_id: id(7), p_post_id: id(10) });
  const ai = calls[2];
  assert.equal(ai.url,'https://ai.example.test/v1/follow');
  assert.equal(ai.opts.redirect,'error');
  assert.equal(ai.opts.headers['X-AI-Server-Secret'],env.AI_SERVER_SECRET);
  assert.doesNotMatch(JSON.stringify(ai.opts.headers),/Bearer|supabase/i);
  assert.doesNotMatch(ai.opts.body,/bb000000|asset_id/);
  assert.equal(JSON.parse(ai.opts.body).post_items[0].pattern,'stripe');
  assert.deepEqual(JSON.parse(calls[3].opts.body),{ ...args, p_actor_id:id(7),p_revision:'rev',
    p_matches:[{ post_item_id:id(1),garment_id:id(3),similarity:0.82 }] });
  assert.doesNotMatch(JSON.stringify(r.body),/embedding|similarity|asset_id|revision/);
});

test('AI가 같은 옷을 두 번 선택하거나 다른 종류를 고르면 기존 매칭으로 처리한다',async () => {
  const run = (input, response) => followMatches(input,{ env,request:async()=>ok(response) });
  for (const v of [{...value,model_mismatch:true},{...value,matches:[]},{...value,rate:101},
    ...[{ similarity:1.2 },{wardrobe_item_id:'w4'},{post_item_id:'other'},{similarity:null}].map(change =>
      ({...value,matches:[{...match,...change}]}))]) assert.equal(await run(data,v),null);
  assert.equal(await run({...data,wardrobe:[row(2),row(3,'shoes')]},value),null);
  assert.equal(await run({...data,post_items:[row(1),row(4)]},
    {...value,matches:[match,{...match,post_item_id:'p1'}]}),null);
  assert.deepEqual(await run(data,{...value,rate:0,matches:[{...match,similarity:0.12}]}),
    [{post_item_id:id(1),garment_id:null,similarity:null}]);
  for (const v of [null,Array(768).fill(0),Array(512).fill(1),[NaN,...embedding.slice(1)]]) assert.equal(validSiglip(v),false);
});

test('벡터 누락, AI 오류, 시간 초과, 저장 응답 유실 때 같은 키로 기존 함수를 호출한다',async()=>{
  for (const mode of ['missing','network','timeout','lost','bad']) {
    let retry,aiCalls=0;
    const request=async(url,opts)=>{
      if (String(url).endsWith('/user')) return ok({id:id(7)});
      if (String(url).endsWith('/follow_inputs')) return ok(mode==='missing'?{}:data);
      if (String(url).endsWith('/v1/follow')) {
        aiCalls++;
        if(mode==='network') throw new Error('offline');
        if(mode==='timeout') return new Promise(resolve=>setTimeout(()=>resolve(ok(value)),60));
        return ok(mode==='bad'?{}:value);
      }
      if(String(url).endsWith('/store_follow_result')) throw new Error('lost');
      if(String(url).endsWith('/create_my_mimic_job')) retry=JSON.parse(opts.body);
      return ok(result('rule-v1'));
    };
    const r=await createMimicJobResponse(req,{request,env,requestId:id(9),aiTimeoutMs:10});
    assert.deepEqual(retry,args,mode);
    assert.equal(aiCalls,mode==='missing'?0:1);
    assert.equal(r.body.model_version,'rule-v1');
  }
});
