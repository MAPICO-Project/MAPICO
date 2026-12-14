-- 프론트 #116. 오늘입기 기록의 메모, 평점, 태그와 사진만 수정한다.
create or replace function public.update_my_ootd(
 p_ootd_id uuid,p_expected_version integer,p_has_worn_on boolean,p_worn_on date,
 p_has_garment_ids boolean,p_garment_ids uuid[],p_has_saved_outfit_id boolean,p_saved_outfit_id uuid,
 p_has_outfit_id boolean,p_outfit_id uuid,p_has_wear_status boolean,p_wear_status text,
 p_has_note boolean,p_note text,p_has_rating boolean,p_rating integer,
 p_has_weather_snapshot_id boolean,p_weather_snapshot_id uuid,
 p_has_weather_tag boolean default false,p_weather_tag text default null,p_has_aesthetic_id boolean default false,p_aesthetic_id uuid default null
) returns jsonb language plpgsql security definer set search_path='' as $$
declare owner_id uuid:=auth.uid(); current_row public.ootd_entries; final_date date; final_saved uuid; final_outfit uuid;
 final_status text; final_note text; final_rating integer; final_weather uuid; final_snapshot jsonb; final_ids uuid[]; tz text;
begin
 if owner_id is null then raise exception 'authentication_required' using errcode='42501'; end if;
 if p_ootd_id is null or p_expected_version is null or p_expected_version<1
 or p_has_worn_on is null or p_has_garment_ids is null or p_has_saved_outfit_id is null or p_has_outfit_id is null
 or p_has_wear_status is null or p_has_note is null or p_has_rating is null or p_has_weather_snapshot_id is null
 or p_has_weather_tag is null or p_has_aesthetic_id is null
 or not(p_has_weather_tag or p_has_aesthetic_id or p_has_worn_on or p_has_garment_ids or p_has_saved_outfit_id or p_has_outfit_id or p_has_wear_status or p_has_note or p_has_rating or p_has_weather_snapshot_id)
 then raise exception 'invalid_ootd_patch' using errcode='22023'; end if;
 if p_weather_tag is not null and p_weather_tag not in ('hot','rain','cloudy','clear','cold','humid','snow')
 then raise exception 'invalid_ootd' using errcode='22023'; end if;
 if p_aesthetic_id is not null and not exists(select 1 from public.aesthetics where id=p_aesthetic_id and active)
 then raise exception 'inactive_or_unknown_aesthetic' using errcode='22023'; end if;
 select * into current_row from public.ootd_entries where id=p_ootd_id and user_id=owner_id for update;
 if not found then raise exception 'ootd_not_found' using errcode='P0002'; end if;
 if current_row.version<>p_expected_version then raise exception 'version_conflict' using errcode='P0001'; end if;
 if exists(select 1 from public.idempotency_keys where user_id=owner_id and scope='recommendation_accept'
  and response_body->>'ootd_id'=current_row.id::text)
 then
  -- 수락 당시의 의류와 날씨는 다시 검증하거나 덮어쓰지 않는다.
  if p_has_worn_on or p_has_garment_ids or p_has_saved_outfit_id or p_has_outfit_id
   or p_has_wear_status or p_has_weather_snapshot_id
  then raise exception 'accepted_ootd_immutable' using errcode='P0001'; end if;
  if (p_has_note and length(p_note)>1000) or (p_has_rating and p_rating not between 1 and 5)
  then raise exception 'invalid_ootd' using errcode='22023'; end if;
  update public.ootd_entries set
   note=case when p_has_note then p_note else note end,
   rating=case when p_has_rating then p_rating else rating end,
   weather_tag=case when p_has_weather_tag then p_weather_tag else weather_tag end,
   aesthetic_id=case when p_has_aesthetic_id then p_aesthetic_id else aesthetic_id end,
   version=version+1 where id=current_row.id;
  return jsonb_build_object('ootd_id',current_row.id,'version',current_row.version+1);
 end if;
 final_date:=case when p_has_worn_on then p_worn_on else current_row.worn_on end;
 final_saved:=case when p_has_saved_outfit_id then p_saved_outfit_id else current_row.saved_outfit_id end;
 final_outfit:=case when p_has_outfit_id then p_outfit_id else current_row.outfit_id end;
 final_status:=case when p_has_wear_status then p_wear_status else current_row.wear_status end;
 final_note:=case when p_has_note then p_note else current_row.note end;
 final_rating:=case when p_has_rating then p_rating else current_row.rating end;
 final_weather:=case when p_has_weather_snapshot_id then p_weather_snapshot_id else current_row.weather_snapshot_id end;
 if final_date is null or (p_has_wear_status and p_wear_status is distinct from 'worn') or length(final_note)>1000
 or (final_rating is not null and final_rating not between 1 and 5) or (final_status='planned' and final_rating is not null)
 or num_nonnulls(final_saved,final_outfit)>1 then raise exception 'invalid_ootd' using errcode='22023'; end if;
 select timezone into tz from public.profiles where id=owner_id;
 if final_status='worn' and final_date>(now() at time zone tz)::date then raise exception 'future_worn_not_allowed' using errcode='22023'; end if;
 if p_has_garment_ids then final_snapshot:=public.g6_build_snapshot(owner_id,p_garment_ids); final_ids:=p_garment_ids;
 else final_snapshot:=current_row.item_snapshot;
  select array_agg((x->>'garment_id')::uuid order by ord) into final_ids from jsonb_array_elements(current_row.item_snapshot) with ordinality a(x,ord);
 end if;
 perform public.g6_assert_source(owner_id,final_saved,final_outfit,final_ids);
 perform public.g6_validate_weather(owner_id,final_weather,final_date,final_outfit);
 update public.ootd_entries set worn_on=final_date,saved_outfit_id=final_saved,outfit_id=final_outfit,
  wear_status=final_status,note=final_note,rating=final_rating,weather_snapshot_id=final_weather,
  item_snapshot=final_snapshot,weather_tag=case when p_has_weather_tag then p_weather_tag else weather_tag end,
  aesthetic_id=case when p_has_aesthetic_id then p_aesthetic_id else aesthetic_id end,version=version+1 where id=current_row.id;
 return jsonb_build_object('ootd_id',current_row.id,'version',current_row.version+1);
end $$;


revoke all on function public.update_my_ootd(uuid,integer,boolean,date,boolean,uuid[],boolean,uuid,boolean,uuid,boolean,text,boolean,text,boolean,integer,boolean,uuid,boolean,text,boolean,uuid) from public,anon,authenticated;
grant execute on function public.update_my_ootd(uuid,integer,boolean,date,boolean,uuid[],boolean,uuid,boolean,uuid,boolean,text,boolean,text,boolean,integer,boolean,uuid,boolean,text,boolean,uuid) to authenticated;

create or replace function public.update_my_ootd_with_photo(
 p_ootd_id uuid,p_expected_version integer,p_has_worn_on boolean,p_worn_on date,
 p_has_garment_ids boolean,p_garment_ids uuid[],p_has_saved_outfit_id boolean,p_saved_outfit_id uuid,
 p_has_outfit_id boolean,p_outfit_id uuid,p_has_wear_status boolean,p_wear_status text,
 p_has_note boolean,p_note text,p_has_rating boolean,p_rating integer,
 p_has_weather_snapshot_id boolean,p_weather_snapshot_id uuid,
 p_has_photo_upload_id boolean,p_photo_upload_id uuid,
 p_has_weather_tag boolean default false,p_weather_tag text default null,p_has_aesthetic_id boolean default false,p_aesthetic_id uuid default null
) returns jsonb language plpgsql security definer set search_path='' as $$
declare owner_id uuid:=auth.uid(); result jsonb; current_row public.ootd_entries;
begin
 if owner_id is null then raise exception 'authentication_required' using errcode='42501'; end if;
 if p_has_photo_upload_id is null or p_has_weather_tag is null or p_has_aesthetic_id is null then raise exception 'invalid_ootd_patch' using errcode='22023'; end if;
 if p_has_weather_tag or p_has_aesthetic_id or not p_has_photo_upload_id or coalesce(p_has_worn_on or p_has_garment_ids or p_has_saved_outfit_id or p_has_outfit_id
  or p_has_wear_status or p_has_note or p_has_rating or p_has_weather_snapshot_id,true) then
  result:=public.update_my_ootd(p_ootd_id,p_expected_version,p_has_worn_on,p_worn_on,p_has_garment_ids,p_garment_ids,
   p_has_saved_outfit_id,p_saved_outfit_id,p_has_outfit_id,p_outfit_id,p_has_wear_status,p_wear_status,
   p_has_note,p_note,p_has_rating,p_rating,p_has_weather_snapshot_id,p_weather_snapshot_id,
   p_has_weather_tag,p_weather_tag,p_has_aesthetic_id,p_aesthetic_id);
 else
  if p_ootd_id is null or p_expected_version is null or p_expected_version<1
  then raise exception 'invalid_ootd_patch' using errcode='22023'; end if;
  select * into current_row from public.ootd_entries where id=p_ootd_id and user_id=owner_id for update;
  if not found then raise exception 'ootd_not_found' using errcode='P0002'; end if;
  if current_row.version<>p_expected_version then raise exception 'version_conflict' using errcode='P0001'; end if;
  update public.ootd_entries set version=version+1 where id=current_row.id;
  result:=jsonb_build_object('ootd_id',current_row.id,'version',current_row.version+1);
 end if;
 if p_has_photo_upload_id then
  select * into current_row from public.ootd_entries where id=p_ootd_id and user_id=owner_id for update;
  update public.ootd_entries set photo_object_key=case when p_photo_upload_id is null then null
   else public.g9_take_media_upload(owner_id,p_photo_upload_id,'ootd_photo',current_row.photo_object_key) end
  where id=current_row.id;
 end if;
 return result;
end $$;


revoke all on function public.update_my_ootd_with_photo(uuid,integer,boolean,date,boolean,uuid[],boolean,uuid,boolean,uuid,boolean,text,boolean,text,boolean,integer,boolean,uuid,boolean,uuid,boolean,text,boolean,uuid) from public,anon,authenticated;
grant execute on function public.update_my_ootd_with_photo(uuid,integer,boolean,date,boolean,uuid[],boolean,uuid,boolean,uuid,boolean,text,boolean,text,boolean,integer,boolean,uuid,boolean,uuid,boolean,text,boolean,uuid) to authenticated;
