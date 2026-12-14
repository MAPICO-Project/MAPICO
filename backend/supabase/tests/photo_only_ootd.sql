-- 사진만 있는 기록과 업로드의 소유권, 재시도를 검사한다.
begin;
insert into auth.users(id) values ('86000000-0000-4000-8000-000000000001'),('86000000-0000-4000-8000-000000000002');
insert into public.media_uploads(id,user_id,purpose,bucket_id,object_key,content_type,byte_size,verified_at)
select id,id,'ootd_photo','ootd-private',id::text||'/ootd_photo/'||id::text||'.jpg','image/jpeg',10,now()
from auth.users where id::text like '86000000-%';
set local role authenticated;
select set_config('request.jwt.claim.sub','86000000-0000-4000-8000-000000000001',true);
do $$
declare u uuid:=auth.uid(); other_id uuid:='86000000-0000-4000-8000-000000000002'; x jsonb; y jsonb;
begin
 begin
  perform public.create_my_ootd_with_photo(current_date-1,'{}',null,null,'worn',null,null,null,'test-foreign',other_id);
  raise exception '다른 계정의 사진을 사용했다';
 exception when sqlstate 'P0002' then assert sqlerrm='media_upload_not_found'; end;
 begin
  perform public.create_my_ootd_with_photo(current_date-1,'{}',null,null,'worn',null,null,null,'test-empty',null);
  raise exception '빈 기록을 저장했다';
 exception when sqlstate '22023' then assert sqlerrm='invalid_ootd'; end;
 x:=public.create_my_ootd_with_photo(current_date-1,'{}',null,null,'worn','메모',4,null,'test-photo',u);
 y:=public.create_my_ootd_with_photo(current_date-1,'{}',null,null,'worn','메모',4,null,'test-photo',u);
 assert x->>'ootd_id'=y->>'ootd_id' and y->>'replayed'='true';
 assert exists(select from public.ootd_entries where id=(x->>'ootd_id')::uuid and item_snapshot='[]' and photo_object_key is not null);
 begin
  perform public.create_my_ootd_with_photo(current_date-1,'{}',null,null,'worn',null,null,null,'test-photo2',u);
  raise exception '업로드를 중복 사용했다';
 exception when sqlstate 'P0001' then assert sqlerrm='media_upload_not_ready'; end;
 begin
  perform public.update_my_ootd_with_photo((x->>'ootd_id')::uuid,1,false,null,false,null,false,null,false,null,
    false,null,false,null,false,null,false,null,true,null);
  raise exception '마지막 사진을 삭제했다';
 exception when sqlstate '22023' then assert sqlerrm='invalid_ootd'; end;
 perform public.update_my_ootd_with_photo((x->>'ootd_id')::uuid,1,false,null,false,null,false,null,false,null,
    false,null,true,'수정',false,null,false,null,false,null);
 assert exists(select from public.ootd_entries where id=(x->>'ootd_id')::uuid and note='수정' and version=2);
 assert public.get_my_ootd_calendar(current_date-1,current_date-1)->0->>'has_photo'='true';
 begin
  perform public.update_my_ootd_with_photo((x->>'ootd_id')::uuid,1,false,null,false,null,false,null,false,null,
    false,null,true,'충돌',false,null,false,null,false,null);
  raise exception '이전 버전으로 수정됐다';
 exception when sqlstate 'P0001' then assert sqlerrm='version_conflict'; end;
 perform public.delete_my_ootd((x->>'ootd_id')::uuid,'delete-photo');
 assert public.get_my_ootd_calendar(current_date-1,current_date-1)='[]'::jsonb;
end $$;
rollback;
