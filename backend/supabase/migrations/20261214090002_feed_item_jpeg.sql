-- 기존 JPEG 옷 사진도 PNG와 같은 절차로 준비하고 공개한다. 기존 게시물은 변경하지 않는다.
create or replace function public.prepare_my_feed_images(p_post_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare owner_id uuid:=auth.uid(); batch uuid:=gen_random_uuid(); items jsonb; n integer; vis text;
begin
 if owner_id is null then raise exception 'authentication_required' using errcode='42501'; end if;
 select visibility into vis from public.feed_posts where id=p_post_id and user_id=owner_id and deleted_at is null for update;
 if not found then raise exception 'feed_post_not_found' using errcode='P0002'; end if;
 select count(*) into n from public.feed_post_items where post_id=p_post_id;
 if n not between 1 and 10 then raise exception 'invalid_feed_state' using errcode='P0001'; end if;
 if vis='public' and not exists(select from public.feed_post_items where post_id=p_post_id and not image_ready)
 then return jsonb_build_object('published',true); end if;
 if vis<>'private' or not exists(select from public.feed_media where post_id=p_post_id and verified_at is not null and deleted_at is null)
 then raise exception 'feed_media_required' using errcode='P0001'; end if;
 -- 검증한 옷 사진의 형식을 유지한다. 원본은 대상으로 선택하지 않는다.
 with prepared as (
  update public.feed_post_items i set image_ready=false,
   image_key=owner_id::text||'/'||p_post_id::text||'/items/'||i.id::text||'/'||batch::text||
    case a.content_type when 'image/jpeg' then '.jpg' else '.png' end
  from public.garments g join public.garment_assets a on a.id=g.asset_id and a.user_id=g.user_id
  where i.post_id=p_post_id and i.user_id=owner_id and g.id=i.garment_id and g.user_id=i.user_id
   and g.deleted_at is null and a.kind='cutout' and a.bucket_id='closet-private'
   and a.content_type in ('image/png','image/jpeg') and a.verified_at is not null and a.deleted_at is null
  returning i.id,i.position,i.image_key,a.object_key
 )
 select jsonb_agg(jsonb_build_object('id',id,'source',object_key,'destination',image_key) order by position)
 into items from prepared;
 if coalesce(jsonb_array_length(items),0)<>n then raise exception 'invalid_feed_state' using errcode='P0001'; end if;
 return jsonb_build_object('batch',batch,'items',items);
end $$;

create or replace function public.finish_my_feed_images(p_post_id uuid,p_batch uuid,p_publish boolean) returns jsonb
language plpgsql security definer set search_path='' as $$
declare owner_id uuid:=auth.uid(); n integer; confirmed integer; result jsonb;
begin
 if owner_id is null then raise exception 'authentication_required' using errcode='42501'; end if;
 perform id from public.feed_posts where id=p_post_id and user_id=owner_id and deleted_at is null and visibility='private' for update;
 if not found or p_batch is null or p_publish is null then raise exception 'invalid_feed_state' using errcode='P0001'; end if;
 if not p_publish then
  update public.feed_post_items set image_key=null where post_id=p_post_id and not image_ready
   and image_key=any(array[
    owner_id::text||'/'||p_post_id::text||'/items/'||id::text||'/'||p_batch::text||'.png',
    owner_id::text||'/'||p_post_id::text||'/items/'||id::text||'/'||p_batch::text||'.jpg']);
  return jsonb_build_object('published',false);
 end if;
 select count(*) into n from public.feed_post_items where post_id=p_post_id;
 update public.feed_post_items i set image_ready=true
 where i.post_id=p_post_id and i.user_id=owner_id and not i.image_ready
  and i.image_key=any(array[
    owner_id::text||'/'||p_post_id::text||'/items/'||i.id::text||'/'||p_batch::text||'.png',
    owner_id::text||'/'||p_post_id::text||'/items/'||i.id::text||'/'||p_batch::text||'.jpg'])
  and exists(select from storage.objects s where s.bucket_id='feed-private' and s.name=i.image_key)
  and exists(select from public.garments g where g.id=i.garment_id and g.user_id=owner_id and g.deleted_at is null);
 get diagnostics confirmed=row_count;
 if n=0 or confirmed<>n then raise exception 'invalid_feed_state' using errcode='P0001'; end if;
 result:=public.update_my_feed_post(p_post_id,false,null,false,null,true,'public',false,null,false,null);
 return result;
end $$;
