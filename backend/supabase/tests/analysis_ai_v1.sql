-- 2026-12-02 이슈 #3: AI 서버 v1 분석 경로(migration 20261202090004). 모든 fixture는 rollback한다.
begin;
insert into auth.users(id) values ('b1300000-0000-4000-8000-000000000001'),('b1300000-0000-4000-8000-000000000002');
insert into public.garment_batches(id,user_id,status) values
 ('b1310000-0000-4000-8000-000000000001','b1300000-0000-4000-8000-000000000001','processing'),
 ('b1310000-0000-4000-8000-000000000002','b1300000-0000-4000-8000-000000000001','processing'),
 ('b1310000-0000-4000-8000-000000000003','b1300000-0000-4000-8000-000000000001','processing');
insert into public.garment_assets(user_id,batch_id,kind,object_key,content_type,byte_size,verified_at) values
 ('b1300000-0000-4000-8000-000000000001','b1310000-0000-4000-8000-000000000001','source','b1300000-0000-4000-8000-000000000001/b1310000-0000-4000-8000-000000000001/source.jpg','image/jpeg',100,now()),
 ('b1300000-0000-4000-8000-000000000001','b1310000-0000-4000-8000-000000000002','source','b1300000-0000-4000-8000-000000000001/b1310000-0000-4000-8000-000000000002/source.jpg','image/jpeg',100,now());
insert into public.analysis_jobs(id,user_id,batch_id,status) values
 ('b1320000-0000-4000-8000-000000000001','b1300000-0000-4000-8000-000000000001','b1310000-0000-4000-8000-000000000001','queued'),
 ('b1320000-0000-4000-8000-000000000002','b1300000-0000-4000-8000-000000000001','b1310000-0000-4000-8000-000000000002','queued'),
 ('b1320000-0000-4000-8000-000000000003','b1300000-0000-4000-8000-000000000001','b1310000-0000-4000-8000-000000000003','queued');
insert into storage.objects(bucket_id,name,owner_id,metadata) values
 ('closet-private','b1300000-0000-4000-8000-000000000001/b1310000-0000-4000-8000-000000000001/cutouts/item-0.png',null,'{"mimetype":"image/png","size":"321"}'),
 ('closet-private','b1300000-0000-4000-8000-000000000001/b1310000-0000-4000-8000-000000000001/cutouts/item-1.png',null,'{"mimetype":"image/png","size":"322"}');

-- 1. 사용자는 새 테이블과 RPC에 닿지 못한다.
set local role authenticated;
select set_config('request.jwt.claim.sub','b1300000-0000-4000-8000-000000000001',true);
do $$ begin
 begin perform 1 from public.analysis_ai_dispatches; raise exception 'FAIL dispatch table readable';
 exception when insufficient_privilege then null; end;
 begin perform 1 from public.garment_draft_embeddings; raise exception 'FAIL draft embeddings readable';
 exception when insufficient_privilege then null; end;
 begin perform public.begin_analysis_ai_dispatch('b1320000-0000-4000-8000-000000000001',900); raise exception 'FAIL begin exposed';
 exception when insufficient_privilege then null; end;
 begin perform public.apply_analysis_ai_result(gen_random_uuid(),repeat('a',64),'failed','{}','[]','[]',null,'{}');
  raise exception 'FAIL apply exposed'; exception when insufficient_privilege then null; end;
 begin perform public.get_analysis_ai_dispatch(gen_random_uuid()); raise exception 'FAIL get exposed';
 exception when insufficient_privilege then null; end;
 begin perform public.expire_analysis_ai_dispatch(gen_random_uuid()); raise exception 'FAIL expire exposed';
 exception when insufficient_privilege then null; end;
end $$;
reset role;

-- 2. 보내기 시작·실패·재시도·두 번째 회차
set local role service_role;
create temp table v1_ids(name text primary key,id uuid) on commit drop;
do $$ declare begun jsonb; again jsonb; finished jsonb; second jsonb; old_id uuid; begin
 begun:=public.begin_analysis_ai_dispatch('b1320000-0000-4000-8000-000000000001',900);
 if begun->>'dispatched'<>'true' or begun#>>'{job,status}'<>'running' or (begun#>>'{job,attempt}')::integer<>1
 or jsonb_array_length(begun->'items')<>6
 or begun#>>'{items,5,object_key}'<>'b1300000-0000-4000-8000-000000000001/b1310000-0000-4000-8000-000000000001/cutouts/item-5.png'
 or begun#>>'{items,0,client_item_key}'<>'item-0'
 or begun->>'source_object_key'<>'b1300000-0000-4000-8000-000000000001/b1310000-0000-4000-8000-000000000001/source.jpg'
 then raise exception 'FAIL begin %',begun; end if;
 insert into v1_ids values('main',(begun->>'ai_job_id')::uuid);
 again:=public.begin_analysis_ai_dispatch('b1320000-0000-4000-8000-000000000001',900);
 if again->>'dispatched'<>'false' or (again#>>'{job,attempt}')::integer<>1 then raise exception 'FAIL second begin %',again; end if;
 begin perform public.begin_analysis_ai_dispatch('b1320000-0000-4000-8000-000000000003',900); raise exception 'FAIL begin without source';
 exception when raise_exception then if sqlerrm<>'source_asset_not_ready' then raise; end if; end;
 if (select status from public.analysis_jobs where id='b1320000-0000-4000-8000-000000000003')<>'queued' then raise exception 'FAIL begin without source changed job'; end if;
 finished:=public.finish_analysis_ai_dispatch((begun->>'ai_job_id')::uuid,true,null);
 if finished#>>'{job,status}'<>'running' or (select status from public.analysis_ai_dispatches where ai_job_id=(begun->>'ai_job_id')::uuid)<>'accepted'
 then raise exception 'FAIL accepted %',finished; end if;
 begin perform public.finish_analysis_ai_dispatch((begun->>'ai_job_id')::uuid,false,'NO_GARMENT_DETECTED'); raise exception 'FAIL non-retryable dispatch code';
 exception when invalid_parameter_value then null; end;

 -- 실패한 보내기는 재시도 가능한 실패가 된다. 재시도 후 새 회차는 새 ai_job_id를 받는다. 옛 회차의 늦은 실패 기록은 무시한다.
 begun:=public.begin_analysis_ai_dispatch('b1320000-0000-4000-8000-000000000002',900); old_id:=(begun->>'ai_job_id')::uuid;
 finished:=public.finish_analysis_ai_dispatch(old_id,false,'WORKER_TIMEOUT');
 if finished#>>'{job,status}'<>'failed' or finished#>>'{job,error_code}'<>'WORKER_TIMEOUT'
 or (select status from public.garment_batches where id='b1310000-0000-4000-8000-000000000002')<>'failed'
 or (select lease_token from public.analysis_jobs where id='b1320000-0000-4000-8000-000000000002') is not null
 then raise exception 'FAIL dispatch failure %',finished; end if;
 update public.analysis_jobs set status='queued',error_code=null,completed_at=null where id='b1320000-0000-4000-8000-000000000002';
 update public.garment_batches set status='processing' where id='b1310000-0000-4000-8000-000000000002';
 second:=public.begin_analysis_ai_dispatch('b1320000-0000-4000-8000-000000000002',900);
 if (second#>>'{job,attempt}')::integer<>2 or (second->>'ai_job_id')::uuid=old_id then raise exception 'FAIL second attempt %',second; end if;
 finished:=public.finish_analysis_ai_dispatch(old_id,false,'MODEL_UNAVAILABLE');
 if finished#>>'{job,status}'<>'running' then raise exception 'FAIL stale dispatch failure changed the new attempt'; end if;
 -- 임대가 끝났는데 콜백이 없으면 조회 때 WORKER_TIMEOUT으로 끝낸다. 임대가 남아 있으면 바꾸지 않는다.
 if public.expire_analysis_ai_dispatch('b1320000-0000-4000-8000-000000000002')->>'expired'<>'false' then raise exception 'FAIL early expiry'; end if;
 update public.analysis_jobs set lease_expires_at=now()-interval '1 second' where id='b1320000-0000-4000-8000-000000000002';
 finished:=public.expire_analysis_ai_dispatch('b1320000-0000-4000-8000-000000000002');
 if finished->>'expired'<>'true' or finished#>>'{job,error_code}'<>'WORKER_TIMEOUT' or finished#>>'{job,status}'<>'failed'
 or (select status from public.analysis_ai_dispatches where ai_job_id=(second->>'ai_job_id')::uuid)<>'expired'
 then raise exception 'FAIL expiry %',finished; end if;
end $$;

-- 3. 결과 적용: style_id → aesthetic_id, 임베딩은 초안에만, 재전송은 한 번만, 다른 본문은 충돌
do $$ declare ai uuid:=(select id from v1_ids where name='main'); items jsonb; emb jsonb; applied jsonb; f0 jsonb; f1 jsonb;
 k0 text:='b1300000-0000-4000-8000-000000000001/b1310000-0000-4000-8000-000000000001/cutouts/item-0.png';
 k1 text:='b1300000-0000-4000-8000-000000000001/b1310000-0000-4000-8000-000000000001/cutouts/item-1.png';
 hash text:=repeat('b',64); begin
 f0:=public.get_analysis_cutout_fence('b1320000-0000-4000-8000-000000000001',k0);
 f1:=public.get_analysis_cutout_fence('b1320000-0000-4000-8000-000000000001',k1);
 items:=jsonb_build_array(
  jsonb_build_object('item_index',0,'client_item_key','item-0','mask_object_key',k0,'content_type','image/png','byte_size',321,
   'storage_object_id',f0->>'object_id','storage_updated_at',f0->>'object_updated_at','bbox',jsonb_build_array(0.1,0.1,0.5,0.6),'confidence',null,
   'attributes',jsonb_build_object('category','top','subcategory','knit','fit','oversized','sleeve','long','material','knit','off_shoulder',true,
    'category_candidates',jsonb_build_array(jsonb_build_object('category','top','subcategory','knit','score',0.7),
     jsonb_build_object('category','top','subcategory','sweatshirt','score',0.2)),
    'colors',jsonb_build_array(jsonb_build_object('hex','#F2EDE4','ratio',0.83)),'color_hex','#F2EDE4','pattern','solid',
    'style_scores',jsonb_build_array(jsonb_build_object('style_id',3,'score',0.82),jsonb_build_object('style_id',1,'score',0.31),
     jsonb_build_object('style_id',99,'score',0.9)))),
  jsonb_build_object('item_index',1,'client_item_key','item-1','mask_object_key',k1,'content_type','image/png','byte_size',322,
   'storage_object_id',f1->>'object_id','storage_updated_at',f1->>'object_updated_at','bbox',jsonb_build_array(0.2,0.2,0.7,0.9),'confidence',null,
   'attributes',jsonb_build_object('category','bottom','subcategory','jeans')));
 emb:=jsonb_build_object('0',(select jsonb_agg(0.04) from generate_series(1,768)),'1',(select jsonb_agg(-0.04) from generate_series(1,768)));
 begin perform public.apply_analysis_ai_result(ai,hash,'succeeded','{"model":"m1","embedding":"marqo-fashion-siglip"}',items,'[]',
  'marqo-fashion-siglip',jsonb_build_object('0',(select jsonb_agg(0.04) from generate_series(1,512))));
  raise exception 'FAIL short embedding accepted'; exception when invalid_parameter_value then null; end;
 begin perform public.apply_analysis_ai_result(ai,hash,'succeeded','{"model":"m1"}',items,'[]',null,emb);
  raise exception 'FAIL embedding without model accepted'; exception when invalid_parameter_value then null; end;
 begin perform public.apply_analysis_ai_result(ai,hash,'succeeded','{"embedding":"fashion-clip-vitb32"}',items,'[]','fashion-clip-vitb32',emb);
  raise exception 'FAIL wrong embedding model accepted'; exception when invalid_parameter_value then null; end;
 begin perform public.apply_analysis_ai_result(ai,hash,'succeeded','{"embedding":"marqo-fashion-siglip"}',items,'[]','marqo-fashion-siglip',
  jsonb_set(emb,'{0,767}','1.0005'));
  raise exception 'FAIL out-of-range component accepted'; exception when invalid_parameter_value then null; end;
 begin perform public.apply_analysis_ai_result(ai,hash,'succeeded','{"embedding":"other"}',items,'[]','marqo-fashion-siglip',emb);
  raise exception 'FAIL conflicting model ids accepted'; exception when invalid_parameter_value then null; end;
 begin perform public.apply_analysis_ai_result(gen_random_uuid(),hash,'succeeded','{"model":"m1"}',items,'[]',null,'{}');
  raise exception 'FAIL unknown ai job accepted'; exception when no_data_found then null; end;
 applied:=public.apply_analysis_ai_result(ai,hash,'succeeded','{"model":"m1","embedding":"marqo-fashion-siglip"}',items,'[]','marqo-fashion-siglip',emb);
 if applied->>'applied'<>'true' or (applied->>'ai_job_id')::uuid<>ai then raise exception 'FAIL apply %',applied; end if;
 if (select status from public.analysis_jobs where id='b1320000-0000-4000-8000-000000000001')<>'succeeded'
 or (select status from public.garment_batches where id='b1310000-0000-4000-8000-000000000001')<>'review'
 or (select status from public.analysis_ai_dispatches where ai_job_id=ai)<>'completed'
 or (select count(*) from public.garment_draft_embeddings e join public.garment_drafts d on d.id=e.draft_id
     where d.job_id='b1320000-0000-4000-8000-000000000001' and e.model_version='marqo-fashion-siglip' and cardinality(e.embedding)=768)<>2
 then raise exception 'FAIL applied state'; end if;
 if (select raw_prediction->'aesthetic_scores' from public.garment_drafts where job_id='b1320000-0000-4000-8000-000000000001' and item_index=0)
  <>jsonb_build_array(jsonb_build_object('aesthetic_id',(select id from public.aesthetics where style_id=1),'score',0.31),
   jsonb_build_object('aesthetic_id',(select id from public.aesthetics where style_id=3),'score',0.82))
 or (select raw_prediction?'style_scores' or raw_prediction?'embedding' from public.garment_drafts where job_id='b1320000-0000-4000-8000-000000000001' and item_index=0)
 or (select model_version from public.garment_drafts where job_id='b1320000-0000-4000-8000-000000000001' and item_index=0)<>'m1'
 then raise exception 'FAIL style score mapping'; end if;
 applied:=public.apply_analysis_ai_result(ai,hash,'succeeded','{"model":"m1","embedding":"marqo-fashion-siglip"}',items,'[]','marqo-fashion-siglip',emb);
 if applied->>'applied'<>'false' or (select count(*) from public.garment_draft_embeddings)<>2 then raise exception 'FAIL replay %',applied; end if;
 begin perform public.apply_analysis_ai_result(ai,repeat('c',64),'succeeded','{"model":"m1"}',items,'[]',null,'{}');
  raise exception 'FAIL different payload accepted'; exception when raise_exception then if sqlerrm<>'callback_conflict' then raise; end if; end;
end $$;
reset role;

-- 4. 확정: 고른 옷에만 벡터 하나, 제외한 초안의 벡터는 지운다. 사용자는 벡터를 읽지 못한다.
set local role authenticated;
select set_config('request.jwt.claim.sub','b1300000-0000-4000-8000-000000000001',true);
do $$ declare d0 public.garment_drafts; listed jsonb; confirmed jsonb; begin
 listed:=public.list_my_garment_drafts('b1310000-0000-4000-8000-000000000001');
 if listed::text like '%embedding%' or listed::text like '%aesthetic_scores%' or listed#>>'{items,0,current_attributes,subcategory}'<>'knit'
 then raise exception 'FAIL draft projection %',listed; end if;
 -- 검수 화면 AI 후보: 저장한 후보가 그대로 나오고, 후보가 없던 초안은 빈 배열
 if listed#>'{items,0,predicted_attributes,category_candidates}' is distinct from jsonb_build_array(
   jsonb_build_object('category','top','subcategory','knit','score',0.7),jsonb_build_object('category','top','subcategory','sweatshirt','score',0.2))
 or listed#>'{items,1,predicted_attributes,category_candidates}' is distinct from '[]'::jsonb
 then raise exception 'FAIL draft candidates %',listed; end if;
 if not public.g12_subcategory_allowed('bottom','midi_skirt') or not public.g12_subcategory_allowed('dress','midi_dress')
 or public.g12_subcategory_allowed('bottom','cargo_pants') then raise exception 'FAIL midi subcategories'; end if;
end $$;
reset role;
set local role service_role;
create temp table v1_draft(id uuid,version integer) on commit drop;
insert into v1_draft select id,version from public.garment_drafts where job_id='b1320000-0000-4000-8000-000000000001' and item_index=0;
reset role;
grant select on v1_draft to authenticated;
set local role authenticated;
select set_config('request.jwt.claim.sub','b1300000-0000-4000-8000-000000000001',true);
-- 같은 초안의 분류를 변경해도 조회·수정 응답에는 처음 저장한 후보가 남는다.
savepoint midi_review;
do $$ declare d record; original jsonb; patched jsonb; listed jsonb; target record; begin
 select * into d from v1_draft;
 original:=public.list_my_garment_drafts('b1310000-0000-4000-8000-000000000001')#>'{items,0,predicted_attributes}';
 for target in select * from (values ('bottom','midi_skirt'),('dress','midi_dress')) as t(cat,sub) loop
  patched:=public.update_my_garment_draft(d.id,d.version,true,target.cat,true,target.sub,false,null);
  listed:=public.list_my_garment_drafts('b1310000-0000-4000-8000-000000000001')#>'{items,0}';
  if patched->'predicted_attributes' is distinct from original or listed->'predicted_attributes' is distinct from original
   or patched#>>'{current_attributes,category}' is distinct from target.cat
   or patched#>>'{current_attributes,subcategory}' is distinct from target.sub
   or listed->'current_attributes' is distinct from patched->'current_attributes'
   then raise exception 'FAIL midi draft %',patched; end if;
  d.version:=(patched->>'version')::int;
 end loop;
end $$;
rollback to savepoint midi_review;
do $$ declare d record; confirmed jsonb; begin
 select * into d from v1_draft;
 confirmed:=public.confirm_my_garment_batch('b1310000-0000-4000-8000-000000000001',array[d.id],jsonb_build_object(d.id::text,d.version),'confirm-v1-one');
 if jsonb_array_length(confirmed->'garment_ids')<>1 then raise exception 'FAIL confirm %',confirmed; end if;
 begin perform 1 from public.garment_embeddings; raise exception 'FAIL garment embeddings readable';
 exception when insufficient_privilege then null; end;
end $$;
reset role;
do $$ declare g public.garments; begin
 select * into g from public.garments where source_draft_id=(select id from v1_draft);
 if g.attributes->>'subcategory'<>'knit' or g.attributes->>'fit'<>'oversized' or g.attributes?'embedding' or g.color_hex<>'#F2EDE4'
 then raise exception 'FAIL garment attributes %',g.attributes; end if;
 if (select count(*) from public.garment_embeddings)<>1
 or not exists(select 1 from public.garment_embeddings where garment_id=g.id and model_version='marqo-fashion-siglip' and cardinality(embedding)=768)
 then raise exception 'FAIL garment embedding link'; end if;
 if exists(select 1 from public.garment_draft_embeddings) then raise exception 'FAIL draft embeddings kept after confirm/reject'; end if;
 if (select count(*) from public.garment_aesthetic_scores where garment_id=g.id)<>2
 or (select score from public.garment_aesthetic_scores s join public.aesthetics a on a.id=s.aesthetic_id where s.garment_id=g.id and a.style_id=3)<>0.82
 then raise exception 'FAIL garment aesthetic scores'; end if;
end $$;
rollback;
