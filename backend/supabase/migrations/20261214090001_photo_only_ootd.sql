-- 의류가 없으면 본인의 검증된 사진을 같은 트랜잭션에서 한 번만 연결한다.
-- 일반 코디와 추천 기록의 구성 검사는 기존 함수에 맡긴다.
create or replace function public.create_my_ootd_with_photo(
 p_worn_on date,p_garment_ids uuid[],p_saved_outfit_id uuid,p_outfit_id uuid,p_wear_status text,
 p_note text,p_rating integer,p_weather_snapshot_id uuid,p_idempotency_key text,p_photo_upload_id uuid,
 p_weather_tag text default null,p_aesthetic_id uuid default null
) returns jsonb language plpgsql security definer set search_path='' as $$
declare owner_id uuid:=auth.uid(); result jsonb; tz text; photo_key text; new_id uuid; status text:=coalesce(p_wear_status,'worn');
 stored public.idempotency_keys; request_fingerprint text; response jsonb;
begin
 if owner_id is null then raise exception 'authentication_required' using errcode='42501'; end if;
 if cardinality(p_garment_ids)=0 then
  if p_photo_upload_id is null or p_saved_outfit_id is not null or p_outfit_id is not null
  then raise exception 'invalid_ootd' using errcode='22023'; end if;
  if p_worn_on is null or status<>'worn' or length(p_note)>1000
  or (p_rating is not null and p_rating not between 1 and 5)
  or num_nonnulls(p_saved_outfit_id,p_outfit_id)>1
  or p_idempotency_key is null or length(p_idempotency_key) not between 8 and 128 or p_idempotency_key!~'^[A-Za-z0-9._:-]+$'
  then raise exception 'invalid_ootd' using errcode='22023'; end if;
  if p_weather_tag is not null and p_weather_tag not in ('hot','rain','cloudy','clear','cold','humid','snow')
  then raise exception 'invalid_ootd' using errcode='22023'; end if;
  if p_aesthetic_id is not null and not exists(select 1 from public.aesthetics where id=p_aesthetic_id and active)
  then raise exception 'inactive_or_unknown_aesthetic' using errcode='22023'; end if;
  select timezone into tz from public.profiles where id=owner_id;
  if p_worn_on>(now() at time zone tz)::date then raise exception 'future_worn_not_allowed' using errcode='22023'; end if;
  perform public.g6_validate_weather(owner_id,p_weather_snapshot_id,p_worn_on,null);
  request_fingerprint:=md5(jsonb_build_array('photo_only',p_photo_upload_id,p_worn_on,status,p_note,
   p_rating,p_weather_snapshot_id,p_weather_tag,p_aesthetic_id)::text);
  insert into public.idempotency_keys(user_id,scope,key,request_hash) values(owner_id,'ootd_create',p_idempotency_key,request_fingerprint) on conflict do nothing;
  select * into stored from public.idempotency_keys where user_id=owner_id and scope='ootd_create' and key=p_idempotency_key for update;
  if stored.expires_at<=now() then delete from public.idempotency_keys where user_id=owner_id and scope='ootd_create' and key=p_idempotency_key;
   insert into public.idempotency_keys(user_id,scope,key,request_hash) values(owner_id,'ootd_create',p_idempotency_key,request_fingerprint) returning * into stored; end if;
  if stored.request_hash<>request_fingerprint then raise exception 'idempotency_conflict' using errcode='P0001'; end if;
  if stored.response_body is not null then return jsonb_build_object('ootd_id',stored.response_body->>'ootd_id','replayed',true); end if;
  photo_key:=public.g9_take_media_upload(owner_id,p_photo_upload_id,'ootd_photo',null);
  insert into public.ootd_entries(user_id,outfit_id,saved_outfit_id,worn_on,wear_status,visibility,item_snapshot,photo_object_key,weather_snapshot_id,note,rating,version,weather_tag,aesthetic_id)
  values(owner_id,p_outfit_id,p_saved_outfit_id,p_worn_on,'worn','private','[]'::jsonb,photo_key,p_weather_snapshot_id,p_note,p_rating,1,p_weather_tag,p_aesthetic_id) returning id into new_id;
  response:=jsonb_build_object('ootd_id',new_id);
  update public.idempotency_keys set response_body=response,response_status=201 where user_id=owner_id and scope='ootd_create' and key=p_idempotency_key;
  return response||jsonb_build_object('replayed',false);
 end if;
 result:=public.create_my_ootd(p_worn_on,p_garment_ids,p_saved_outfit_id,p_outfit_id,p_wear_status,
  p_note,p_rating,p_weather_snapshot_id,p_idempotency_key,p_weather_tag,p_aesthetic_id);
 if p_photo_upload_id is not null and (result->>'replayed')::boolean is false then
  update public.ootd_entries set photo_object_key=public.g9_take_media_upload(owner_id,p_photo_upload_id,'ootd_photo',null)
  where id=(result->>'ootd_id')::uuid and user_id=owner_id;
 end if;
 return result;
end $$;

-- 사진만 있는 기록을 수정할 때 마지막 사진을 지우거나 빈 코디를 연결하지 못하게 한다.
create function public.guard_photo_only_ootd() returns trigger
language plpgsql set search_path='' as $$
begin
 if new.item_snapshot='[]'::jsonb and
    (new.photo_object_key is null or new.outfit_id is not null or new.saved_outfit_id is not null)
 then raise exception 'invalid_ootd' using errcode='22023'; end if;
 return new;
end $$;
revoke all on function public.guard_photo_only_ootd() from public,anon,authenticated;
create trigger guard_photo_only_ootd before update of photo_object_key,item_snapshot,outfit_id,saved_outfit_id
 on public.ootd_entries for each row when (old.item_snapshot='[]'::jsonb and old.photo_object_key is not null)
 execute function public.guard_photo_only_ootd();
