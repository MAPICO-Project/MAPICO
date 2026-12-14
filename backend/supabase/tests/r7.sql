-- Run only against a disposable migrated database. Every fixture rolls back.
begin;

insert into auth.users(id) values
 ('76000000-0000-4000-8000-000000000001'),('76000000-0000-4000-8000-000000000002');
insert into public.garment_batches(id,user_id,status) values
 ('76100000-0000-4000-8000-000000000001','76000000-0000-4000-8000-000000000001','confirmed'),
 ('76100000-0000-4000-8000-000000000002','76000000-0000-4000-8000-000000000002','confirmed');
insert into public.garment_assets(id,user_id,batch_id,kind,object_key,content_type,byte_size,verified_at) values
 ('76200000-0000-4000-8000-000000000001','76000000-0000-4000-8000-000000000001','76100000-0000-4000-8000-000000000001','cutout','76000000-0000-4000-8000-000000000001/a.png','image/png',10,now()),
 ('76200000-0000-4000-8000-000000000002','76000000-0000-4000-8000-000000000001','76100000-0000-4000-8000-000000000001','cutout','76000000-0000-4000-8000-000000000001/b.png','image/png',10,now()),
 ('76200000-0000-4000-8000-000000000003','76000000-0000-4000-8000-000000000001','76100000-0000-4000-8000-000000000001','cutout','76000000-0000-4000-8000-000000000001/c.png','image/png',10,now()),
 ('76200000-0000-4000-8000-000000000004','76000000-0000-4000-8000-000000000002','76100000-0000-4000-8000-000000000002','cutout','76000000-0000-4000-8000-000000000002/a.png','image/png',10,now());
insert into public.analysis_jobs(id,user_id,batch_id,status) values
 ('76300000-0000-4000-8000-000000000001','76000000-0000-4000-8000-000000000001','76100000-0000-4000-8000-000000000001','succeeded'),
 ('76300000-0000-4000-8000-000000000002','76000000-0000-4000-8000-000000000002','76100000-0000-4000-8000-000000000002','succeeded');
insert into public.garment_drafts(id,user_id,batch_id,job_id,item_index,asset_id,status,raw_prediction,model_version) values
 ('76400000-0000-4000-8000-000000000001','76000000-0000-4000-8000-000000000001','76100000-0000-4000-8000-000000000001','76300000-0000-4000-8000-000000000001',0,'76200000-0000-4000-8000-000000000001','confirmed','{"category":"top"}','v1'),
 ('76400000-0000-4000-8000-000000000002','76000000-0000-4000-8000-000000000001','76100000-0000-4000-8000-000000000001','76300000-0000-4000-8000-000000000001',1,'76200000-0000-4000-8000-000000000002','confirmed','{"category":"bottom"}','v1'),
 ('76400000-0000-4000-8000-000000000003','76000000-0000-4000-8000-000000000001','76100000-0000-4000-8000-000000000001','76300000-0000-4000-8000-000000000001',2,'76200000-0000-4000-8000-000000000003','confirmed','{"category":"shoes"}','v1'),
 ('76400000-0000-4000-8000-000000000004','76000000-0000-4000-8000-000000000002','76100000-0000-4000-8000-000000000002','76300000-0000-4000-8000-000000000002',0,'76200000-0000-4000-8000-000000000004','confirmed','{"category":"top"}','v1');
insert into public.garments(id,user_id,source_draft_id,asset_id,category) values
 ('76500000-0000-4000-8000-000000000001','76000000-0000-4000-8000-000000000001','76400000-0000-4000-8000-000000000001','76200000-0000-4000-8000-000000000001','top'),
 ('76500000-0000-4000-8000-000000000002','76000000-0000-4000-8000-000000000001','76400000-0000-4000-8000-000000000002','76200000-0000-4000-8000-000000000002','bottom'),
 ('76500000-0000-4000-8000-000000000003','76000000-0000-4000-8000-000000000001','76400000-0000-4000-8000-000000000003','76200000-0000-4000-8000-000000000003','shoes'),
 ('76500000-0000-4000-8000-000000000004','76000000-0000-4000-8000-000000000002','76400000-0000-4000-8000-000000000004','76200000-0000-4000-8000-000000000004','top');


insert into public.feed_posts(id,user_id,visibility) values
 ('77000000-0000-4000-8000-000000000001','76000000-0000-4000-8000-000000000002','public'),
 ('77000000-0000-4000-8000-000000000002','76000000-0000-4000-8000-000000000002','private');
insert into public.mimic_requests(id,user_id,post_id,status,completed_at,retention_expires_at) values
 ('77100000-0000-4000-8000-000000000001','76000000-0000-4000-8000-000000000001','77000000-0000-4000-8000-000000000001','succeeded',now(),now()+interval '7 days'),
 ('77100000-0000-4000-8000-000000000002','76000000-0000-4000-8000-000000000002','77000000-0000-4000-8000-000000000001','succeeded',now(),now()+interval '7 days');
set local role authenticated;
select set_config('request.jwt.claim.sub','76000000-0000-4000-8000-000000000001',true);
do $$ declare f uuid; f2 uuid; e jsonb; saved uuid; before_n integer; n jsonb; begin
 if exists(select 1 from public.outfit_folders) then raise exception '가입 시 폴더가 자동 생성됨'; end if;
 saved:=(public.create_my_saved_outfit('첫 코디',null,array['76500000-0000-4000-8000-000000000001'::uuid],null,'saved-no-folder','{}')->>'saved_outfit_id')::uuid;
 if not exists(select 1 from public.saved_outfits where id=saved) or exists(select 1 from public.outfit_folders)
 then raise exception '폴더 없이 코디 저장 실패'; end if;
 begin insert into public.outfit_folders(user_id,name,position) values(auth.uid(),'forged',0); raise exception 'direct write'; exception when insufficient_privilege then null; end;
 f:=(public.write_my_folder('create',null,null,'{"name":"New"}','folder-test-one')->>'folder_id')::uuid;
 if not exists(select 1 from public.outfit_folders where id=f and position=0)
 then raise exception '첫 폴더의 위치 오류'; end if;
 if (public.write_my_folder('create',null,null,'{"name":"New"}','folder-test-one')->>'folder_id')::uuid<>f then raise exception 'replay'; end if;
 begin perform public.write_my_folder('create',null,null,'{"name":" new "}','folder-test-two'); raise exception 'duplicate'; exception when raise_exception then if sqlerrm<>'folder_name_taken' then raise; end if; end;
 perform public.write_my_folder('patch',f,null,'{"name":"Renamed","position":8,"expected_version":1}');
 begin perform public.write_my_folder('patch',f,null,'{"name":"stale","expected_version":1}'); raise exception 'version'; exception when raise_exception then if sqlerrm<>'version_conflict' then raise; end if; end;
 f2:=(public.write_my_folder('create',null,null,'{"name":"두 번째"}','folder-test-second')->>'folder_id')::uuid;
 e:=public.write_my_folder('add',f,null,'{"post_id":"77000000-0000-4000-8000-000000000001"}');
 if e->>'created'<>'true' then raise exception 'new entry'; end if;
 if public.write_my_folder('add',f,null,'{"post_id":"77000000-0000-4000-8000-000000000001"}')->>'created'<>'false' then raise exception 'duplicate entry'; end if;
 perform public.write_my_folder('add',f2,null,'{"post_id":"77000000-0000-4000-8000-000000000001"}');
 if (select count(*) from public.feed_post_saves)<>1 or (select count(*) from public.post_likes)<>0 or (select count(*) from public.outfit_folder_entries)<>2 then raise exception 'save independence/many to many'; end if;
 perform public.set_my_post_save('77000000-0000-4000-8000-000000000001',false);
 if exists(select 1 from public.outfit_folder_entries) then raise exception 'unsave cascade'; end if;
 begin perform public.set_my_post_save('77000000-0000-4000-8000-000000000002',true); raise exception 'private save'; exception when no_data_found then null; end;
 perform public.write_my_folder('add',f,null,'{"post_id":"77000000-0000-4000-8000-000000000001"}');
 perform public.write_my_folder('delete',f,null,'{}');
 if (select count(*) from public.feed_post_saves)<>1 then raise exception 'folder delete unsaved post'; end if;
 -- 폴더 표지는 사용자가 선택한 순서를 유지한다.
 f:=(public.write_my_folder('create',null,null,'{"name":"표지 확인"}','folder-cover-check')->>'folder_id')::uuid;
 assert public.get_my_folder_cover(f) is null;
 saved:=(public.create_my_saved_outfit('표지',null,array['76500000-0000-4000-8000-000000000002'::uuid,
  '76500000-0000-4000-8000-000000000001'::uuid],null,'cover-outfit-check',array[f])->>'saved_outfit_id')::uuid;
 n:=public.get_my_folder_cover(f);
 assert n->>'source'='auto' and n->>'key'=n->'items'->0->>'key';
 assert jsonb_array_length(n->'items')=2 and n->'items'->0->>'category'='bottom' and n->'items'->1->>'category'='top';
 perform set_config('request.jwt.claim.sub','76000000-0000-4000-8000-000000000002',true);
 begin perform public.get_my_folder_cover(f); raise exception '다른 사용자 폴더 표지가 보임';
 exception when no_data_found then assert sqlerrm='folder_not_found'; end;
 perform set_config('request.jwt.claim.sub','76000000-0000-4000-8000-000000000001',true);
 perform public.write_my_folder('delete',f,null,'{}');
 -- Source and folder membership commit together; another owner's folder rolls back the outfit.
 select count(*) into before_n from public.saved_outfits;
 begin
 perform public.create_my_saved_outfit('rollback',null,array['76500000-0000-4000-8000-000000000001'::uuid],null,'saved-r7-bad',array['ffffffff-0000-4000-8000-000000000001'::uuid]);
 raise exception 'foreign folder accepted'; exception when no_data_found then null; end;
 if (select count(*) from public.saved_outfits)<>before_n then raise exception 'partial saved write'; end if;
 saved:=(public.create_my_saved_outfit('mimic',null,array['76500000-0000-4000-8000-000000000001'::uuid],null,'saved-r7-good',array[f2],'77100000-0000-4000-8000-000000000001')->>'saved_outfit_id')::uuid;
 if not exists(select 1 from public.saved_outfits where id=saved and source_kind='mimic' and source_post_id='77000000-0000-4000-8000-000000000001') then raise exception 'source not derived'; end if;
 if (select count(*) from public.saved_outfit_items where saved_outfit_id=saved)<>1 then raise exception 'saved items missing'; end if;
 if not exists(select 1 from public.outfit_folder_entries where saved_outfit_id=saved and folder_id=f2) then raise exception 'initial folder'; end if;
 begin perform public.create_my_saved_outfit('foreign mimic',null,array['76500000-0000-4000-8000-000000000001'::uuid],null,'saved-r7-foreign','{}','77100000-0000-4000-8000-000000000002');
 raise exception 'foreign mimic accepted'; exception when invalid_parameter_value then null; end;
 n:=public.my_notification_settings();
 if n<>'{"version":1,"outfit_reminder":{"enabled":false,"time":"08:30"}}'::jsonb then raise exception 'notification defaults'; end if;
 n:=public.my_notification_settings(true,'09:15',1);
 if n->>'version'<>'2' then raise exception 'notification update'; end if;
 begin perform public.my_notification_settings(false,'09:15',1); raise exception 'notification stale'; exception when raise_exception then if sqlerrm<>'version_conflict' then raise; end if; end;
 begin perform public.my_notification_settings(true,'09:16',2); raise exception 'minute accepted'; exception when invalid_parameter_value then null; end;
 n:=public.my_notification_settings(false,'09:15',2);
 if n->'outfit_reminder'->>'time'<>'09:15' then raise exception 'disabled time lost'; end if;
 perform public.update_my_profile_settings(false,null,false,null,false,null,false,false,null,'{"instagram":"https://instagram.com/person","blog":"https://example.com/a"}');
 perform public.update_my_profile_settings(false,null,false,null,false,null,false,false,null,'{"instagram":null}');
 if (select count(*) from public.profile_links)<>1 then raise exception 'SNS partial null'; end if;
 begin perform public.update_my_profile_settings(true,'should rollback',false,null,false,null,false,false,null,'{"youtube":"https://youtube.com.evil/a"}'); raise exception 'bad SNS'; exception when invalid_parameter_value then null; end;
 if exists(select 1 from public.profiles where id=auth.uid() and display_name='should rollback') then raise exception 'SNS not atomic'; end if;
 begin update public.notification_settings set version=100; raise exception 'direct setting write'; exception when insufficient_privilege then null; end;
end $$;
reset role;
update public.feed_posts set visibility='private' where id='77000000-0000-4000-8000-000000000001';
set local role authenticated;
do $$ declare states jsonb; begin
 states:=public.get_my_post_states(array['77000000-0000-4000-8000-000000000001'::uuid,'77000000-0000-4000-8000-000000000002'::uuid]);
 if states<>'[{"post_id":"77000000-0000-4000-8000-000000000001","status":"private"}]'::jsonb then raise exception 'private placeholder leakage'; end if;
 if jsonb_array_length(public.get_my_archive('saves',null,null,20))<>1 then raise exception 'private save absent'; end if;
end $$;
select set_config('request.jwt.claim.sub','76000000-0000-4000-8000-000000000002',true);
do $$ begin
 if exists(select 1 from public.outfit_folders) or exists(select 1 from public.profile_links) or exists(select 1 from public.notification_settings) or exists(select 1 from public.feed_post_saves) or exists(select 1 from public.outfit_folder_entries) then raise exception 'cross-owner leak'; end if;
end $$;
reset role;
update public.feed_posts set deleted_at=now() where id='77000000-0000-4000-8000-000000000001';
do $$ begin
 if exists(select 1 from public.feed_post_saves) then raise exception 'deleted saves remain'; end if;
 update public.garments set category='accessory',attributes='{"subcategory":"scarf"}' where id='76500000-0000-4000-8000-000000000001';
 begin update public.garments set attributes='{"subcategory":"invalid"}' where id='76500000-0000-4000-8000-000000000001'; raise exception 'invalid accessory'; exception when invalid_parameter_value then null; end;
 if exists(select 1 from public.aesthetics where code='grunge') or not exists(select 1 from public.aesthetics where code='vintage_layered') then raise exception 'catalog rename'; end if;
end $$;
delete from public.feed_posts where id='77000000-0000-4000-8000-000000000001';
do $$ begin
 if not exists(select 1 from public.saved_outfits where source_kind='mimic' and source_post_id is null and source_mimic_job_id is null) then raise exception 'deleted source kind lost'; end if;
end $$;

set local role authenticated;
select set_config('request.jwt.claim.sub','76000000-0000-4000-8000-000000000001',true);
select set_config('test.cover',(public.create_my_media_upload('folder_cover','image/png',12,'cover-test-new')->>'upload_id'),true);
do $$ declare f uuid; begin
 select id into f from public.outfit_folders limit 1;
 begin perform public.write_my_folder('patch',f,null,jsonb_build_object('cover_upload_id',current_setting('test.cover'),'expected_version',1)); raise exception 'unverified cover accepted';
 exception when raise_exception then if sqlerrm<>'media_upload_not_ready' then raise; end if; end;
end $$;
reset role;
update public.media_uploads set verified_at=now() where id=current_setting('test.cover')::uuid;
set local role authenticated;
do $$ declare f uuid; n integer; i integer; begin
 select id into f from public.outfit_folders limit 1;
 perform public.write_my_folder('patch',f,null,jsonb_build_object('cover_upload_id',current_setting('test.cover'),'expected_version',1));
 if public.get_my_folder_cover(f)->>'source'<>'upload' then raise exception 'uploaded cover'; end if;
 perform public.write_my_folder('patch',f,null,'{"cover_upload_id":null,"expected_version":2}');
 if exists(select 1 from public.outfit_folders where id=f and cover_upload_id is not null) then raise exception 'cover not cleared'; end if;
 select count(*) into n from public.outfit_folders;
 for i in n+1..50 loop perform public.write_my_folder('create',null,null,jsonb_build_object('name','limit-'||i),'limit-test-'||i); end loop;
 begin perform public.write_my_folder('create',null,null,'{"name":"too many"}','limit-test-over'); raise exception 'limit exceeded';
 exception when raise_exception then if sqlerrm<>'folder_limit' then raise; end if; end;
end $$;
reset role;
update public.outfit_folders set cover_upload_id=current_setting('test.cover')::uuid,cover_object_key=(select object_key from public.media_uploads where id=current_setting('test.cover')::uuid) where id=(select id from public.outfit_folders where user_id='76000000-0000-4000-8000-000000000001' limit 1);
-- Purge with attached cover must remove folder FKs before media_uploads.
select public.purge_account_data('76000000-0000-4000-8000-000000000001');
do $$ begin
 if exists(select 1 from public.outfit_folders where user_id='76000000-0000-4000-8000-000000000001') or exists(select 1 from public.profile_links) or exists(select 1 from public.notification_settings) then raise exception 'withdrawal cleanup'; end if;
end $$;
rollback;
