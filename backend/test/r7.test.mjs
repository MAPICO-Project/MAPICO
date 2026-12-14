import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler as folders } from '../api/v1/outfit-folders/index.js';
import { createHandler as folder } from '../api/v1/outfit-folders/[folderId]/index.js';
import { createHandler as entries } from '../api/v1/outfit-folders/[folderId]/entries/index.js';
import { createHandler as entry } from '../api/v1/outfit-folders/[folderId]/entries/[entryId].js';
import { createHandler as save } from '../api/v1/feed/[postId]/save.js';
import { createHandler as savedPosts } from '../api/v1/me/saved-posts.js';
import { createHandler as likes } from '../api/v1/me/likes.js';
import { createHandler as notifications } from '../api/v1/me/notification-settings.js';
import { createHandler as me } from '../api/v1/me.js';
import { createHandler as savedOutfits } from '../api/v1/saved-outfits/index.js';
import { validLinks } from '../lib/settings.js';

const id = n => `11111111-1111-4111-8111-${String(n).padStart(12,'0')}`;
const userId=id(1),folderId=id(2),postId=id(3),entryId=id(4),garmentId=id(5),jobId=id(6),savedId=id(7);
const time='2026-11-17T01:02:03.123456+00:00';
const env={SUPABASE_URL:'https://abcdefghijklmnopqrst.supabase.co',SUPABASE_PUBLISHABLE_KEY:'test-key',SUPABASE_SECRET_KEY:'service-role-test-secret-key'};
const response=(data,status=200)=>({status,headers:{get:()=>null},json:async()=>data});
const folderRow={id:folderId,name:'Travel',position:0,version:1,created_at:time};
const auth=url=>String(url).includes('/auth/v1/user')?response({id:userId}):null;
async function invoke(create,request,opts={}) {
 const out={}; const req={method:'GET',query:{},...opts,headers:{authorization:'Bearer header.payload.signature','content-type':'application/json','idempotency-key':'r7-test-key',...opts.headers}};
 const res={setHeader(){},status(s){out.statusCode=s;return this;},json(b){out.body=b;return out;},end(){return out;}};
 return create({env,request,createRequestId:()=>id(99)})(req,res);
}
test('가입 후 첫 폴더를 만들기 전에는 빈 목록을 반환한다', async () => {
  const list = await invoke(folders, async url => {
    if (auth(url)) return auth(url);
    assert.ok(new URL(url).pathname.endsWith('/outfit_folders'));
    return response([]);
  });
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.body.items, []);
});

test('folders CRUD and duplicate entries use owner-filtered reads, versioned RPC and flat private references',async()=>{
 const calls=[];let duplicate=false;
 const request=async(url,opts)=>{
  if(auth(url))return auth(url);const p=new URL(url).pathname;
  if(p.endsWith('/write_my_folder')){const b=JSON.parse(opts.body);calls.push(b);return response(b.p_action==='add'?{entry_id:entryId,created:!duplicate}:{folder_id:folderId});}
  if(p.endsWith('/outfit_folders')) {assert.equal(new URL(url).searchParams.get('user_id'),`eq.${userId}`);return response([folderRow]);}
  if(p.endsWith('/get_my_folder_count'))return response(1);
  if(p.endsWith('/get_my_folder_cover'))return response(null);
  if(p.endsWith('/outfit_folder_entries'))return response([{id:entryId,folder_id:folderId,post_id:postId,saved_outfit_id:null,added_at:time}]);
  if(p.endsWith('/get_my_post_states'))return response([{post_id:postId,status:'private'}]);
  assert.fail(p);
 };
 const list=await invoke(folders,request);assert.equal(list.statusCode,200);assert.equal(list.body.items[0].entry_count,1);
 const created=await invoke(folders,request,{method:'POST',body:{name:'Travel'}});assert.equal(created.statusCode,201);
 const updated=await invoke(folder,request,{method:'PATCH',query:{folderId},body:{expected_version:1,cover_upload_id:null}});assert.equal(updated.statusCode,200);assert.equal(calls.at(-1).p_body.cover_upload_id,null);
 const detail=await invoke(folder,request,{query:{folderId}});assert.equal(detail.body.id,folderId);
 for(const status of [201,200]){const added=await invoke(entries,request,{method:'POST',query:{folderId},body:{post_id:postId}});assert.equal(added.statusCode,status);assert.deepEqual(added.body.post,{post_id:postId,status:'private'});duplicate=true;}
 const page=await invoke(entries,request,{query:{folderId}});assert.equal(page.body.items[0].type,'post');assert.equal(page.body.next_cursor,null);
 for(const [create,query] of [[entry,{folderId,entryId}],[folder,{folderId}]])assert.equal((await invoke(create,request,{method:'DELETE',query})).statusCode,204);
});
test('invalid folders and entries stop before network; missing/version errors map correctly',async()=>{
 for(const [create,opts] of [[folders,{method:'POST',body:{name:' '}}],[folder,{method:'PATCH',query:{folderId},body:{name:'x'}}],
  [entries,{method:'POST',query:{folderId},body:{post_id:postId,saved_outfit_id:savedId}}],[entries,{query:{folderId,limit:'51'}}]]) {
  assert.equal((await invoke(create,()=>assert.fail('network'),opts)).statusCode,422);
 }
 const missing=await invoke(folder,async url=>auth(url)??response([]),{query:{folderId}});assert.equal(missing.statusCode,404);
 const stale=await invoke(folder,async url=>auth(url)??response({code:'P0001',message:'version_conflict'},400),{method:'PATCH',query:{folderId},body:{name:'x',expected_version:1}});assert.equal(stale.statusCode,409);
});
test('folder cover signs only an owned key and strips internal bucket/key fields',async()=>{
 const key=`${userId}/folder_cover/${id(20)}.png`;
 const request=async url=>{
  if(auth(url))return auth(url);const p=new URL(url).pathname;
  if(p.endsWith('/outfit_folders'))return response([folderRow]);
  if(p.endsWith('/get_my_folder_count'))return response(0);
  if(p.endsWith('/get_my_folder_cover'))return response({source:'upload',bucket:'profile-media',key});
  if(p.includes('/storage/v1/object/sign/'))return response([{path:key,signedURL:`/object/sign/profile-media/${key}?token=test`}]);
  assert.fail(p);
 };
 const r=await invoke(folder,request,{query:{folderId}});assert.equal(r.statusCode,200);assert.equal(r.body.cover.source,'upload');assert.ok(r.body.cover.expires_at);assert.equal('key' in r.body.cover,false);
 const foreign=await invoke(folder,async(url,opts)=>String(url).endsWith('/get_my_folder_cover')?response({source:'upload',bucket:'profile-media',key:'someone/cover.png'}):request(url,opts),{query:{folderId}});assert.equal(foreign.statusCode,500);
});
test('post saves are bodyless and archives retain private placeholders, omit deleted posts and bind cursor kind',async()=>{
 const request=async(url,opts)=>{
  if(auth(url))return auth(url);const p=new URL(url).pathname;
  if(p.endsWith('/set_my_post_save')){assert.equal(JSON.parse(opts.body).p_post_id,postId);return response(null,204);}
  if(p.endsWith('/get_my_archive'))return response([{post_id:postId,created_at:time},{post_id:id(8),created_at:time}]);
  if(p.endsWith('/get_my_post_states'))return response([{post_id:postId,status:'private'}]);
  assert.fail('private posts must not be projected/signed');
 };
 for(const method of ['PUT','DELETE']) {const r=await invoke(save,request,{method,query:{postId}});assert.equal(r.statusCode,204);assert.equal(r.body,undefined);}
 const saved=await invoke(savedPosts,request,{query:{limit:'1'}});assert.equal(saved.statusCode,200);assert.deepEqual(saved.body.items,[{post_id:postId,status:'private',saved_at:time}]);assert.ok(saved.body.next_cursor);
 const rebound=await invoke(likes,()=>assert.fail('network'),{query:{cursor:saved.body.next_cursor}});assert.equal(rebound.statusCode,422);
 const liked=await invoke(likes,request);assert.deepEqual(liked.body.items,[{post_id:postId,status:'private'}]);
});
test('notification settings preserve disabled time, validate quarter hours and require optimistic version',async()=>{
 const calls=[];const request=async(url,opts)=>auth(url)??(calls.push(JSON.parse(opts.body)),response({version:2,outfit_reminder:{enabled:false,time:'09:15'},secret:true}));
 const get=await invoke(notifications,request);assert.equal(get.statusCode,200);assert.deepEqual(calls[0],{});
 const put=await invoke(notifications,request,{method:'PUT',body:{expected_version:1,outfit_reminder:{enabled:false,time:'09:15'}}});
 assert.deepEqual(put.body,{version:2,outfit_reminder:{enabled:false,time:'09:15'}});assert.deepEqual(calls[1],{p_enabled:false,p_time:'09:15',p_version:1});
 for(const time of ['24:00','12:01','9:15','09:15:00'])assert.equal((await invoke(notifications,()=>assert.fail('network'),{method:'PUT',body:{expected_version:1,outfit_reminder:{enabled:true,time}}})).statusCode,422);
});
test('SNS URLs reject spoofed hosts and profile PATCH sends only supplied keys, then returns nullable services',async()=>{
 for(const links of [{instagram:'https://instagram.com.evil/x'},{youtube:'http://youtube.com/x'},{blog:'https://user:pass@example.com'},{youtube:'https://youtube.com\\@evil/x'},{unknown:null}])assert.equal(validLinks(links),false);
 assert.equal(validLinks({instagram:'https://www.instagram.com/x',youtube:'https://youtu.be/a',blog:'https://example.com/a'}),true);
 let args;
 const request=async(url,opts)=>auth(url)??(String(url).includes('/rpc/')?(args=JSON.parse(opts.body),response(null,204)):response([{id:userId,display_name:null,timezone:'Asia/Seoul',default_tpo:null,onboarding_completed:false,avatar_object_key:null,ai_notice_accepted_at:null,training_consent:false,preferences:[],links:[{service:'blog',url:'https://example.com/a'}]}]));
 const r=await invoke(me,request,{method:'PATCH',body:{sns_links:{instagram:null,blog:'https://example.com/a'}}});assert.equal(r.statusCode,200);assert.deepEqual(args.p_sns_links,{instagram:null,blog:'https://example.com/a'});assert.deepEqual(r.body.sns_links,{instagram:null,youtube:null,blog:'https://example.com/a'});
});
test('saved outfit create forwards atomic folder/mimic source; private or deleted source yields null post link',async()=>{
 let args;
 const request=async(url,opts)=>{
  if(auth(url))return auth(url);const p=new URL(url).pathname;
  if(p.endsWith('/create_my_saved_outfit')){args=JSON.parse(opts.body);return response({saved_outfit_id:savedId});}
  if(p.endsWith('/saved_outfits'))return response([{id:savedId,title:'Mimic',note:null,source_kind:'mimic',source_post_id:postId,source_mimic_job_id:jobId,source_recommendation_id:null,version:1,created_at:time}]);
  if(p.endsWith('/saved_outfit_items'))return response([{saved_outfit_id:savedId,garment_id:garmentId,position:0}]);
  if(p.endsWith('/garments')||p.endsWith('/feed_posts'))return response([]);
  assert.fail(p);
 };
 const opts={method:'POST',body:{title:'Mimic',garment_ids:[garmentId],folder_ids:[folderId],source_mimic_job_id:jobId}};
 const r=await invoke(savedOutfits,request,opts);assert.equal(r.statusCode,201);assert.deepEqual(r.body.source,{type:'mimic',post_id:null});assert.deepEqual(args.p_folder_ids,[folderId]);assert.equal(args.p_source_mimic_job_id,jobId);
 for(const extra of [{folder_ids:[folderId,folderId]},{source_recommendation_id:id(10)}])assert.equal((await invoke(savedOutfits,()=>assert.fail('network'),{...opts,body:{...opts.body,...extra}})).statusCode,422);
});

test('코디 표지는 순서대로 한 번에 서명하고 첫 번째 유효한 사진을 기존 표지로 쓴다', async () => {
 const items = [0,1,2].map(position => ({garment_id:id(30+position), position,
  key:userId+'/'+id(40+position)+'/cutouts/item-0.png', category:['top','bottom','shoes'][position]}));
 let signs = 0;
 const request = async (url,opts) => {
  if(auth(url))return auth(url);
  const path = new URL(url).pathname;
  if(path.endsWith('/outfit_folders'))return response([folderRow]);
  if(path.endsWith('/get_my_folder_count'))return response(1);
  if(path.endsWith('/get_my_folder_cover'))return response({source:'auto',bucket:'closet-private',key:items[0].key,items});
  if(path.endsWith('/sign/closet-private')) {
   signs++;
   assert.deepEqual(JSON.parse(opts.body).paths,items.map(i=>i.key));
   return response(items.slice(1).reverse().map(({key})=>({path:key,signedURL:'/object/sign/closet-private/'+key+'?token=test'})));
  }
  assert.fail(path);
 };
 const result=await invoke(folders,request);
 assert.equal(result.statusCode,200);
 const {cover}=result.body.items[0];
 assert.deepEqual(cover.items.map(i=>i.position),[1,2]);
 assert.equal(cover.items[0].category,'bottom');
 assert.equal(cover.items[0].garment_id,items[1].garment_id);
 assert.equal(cover.url,cover.items[0].image.url);
 assert.equal(cover.expires_at,cover.items[0].image.expires_at);
 assert.ok(cover.items.every(i=>!('key' in i)));
 items[2].key='foreign/other.jpg';
 assert.equal((await invoke(folder,request,{query:{folderId}})).statusCode,500);
 assert.equal(signs,1);
});
