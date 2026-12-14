-- 직접 올린 표지와 게시물 표지는 유지한다. 코디 표지에만 사진 목록을 추가한다.
create or replace function public.get_my_folder_cover(p_folder_id uuid) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare owner_id uuid:=auth.uid(); f public.outfit_folders; e record; items jsonb;
begin
 if owner_id is null then raise exception 'authentication_required' using errcode='42501'; end if;
 select * into f from public.outfit_folders where id=p_folder_id and user_id=owner_id;
 if not found then raise exception 'folder_not_found' using errcode='P0002'; end if;
 if f.cover_object_key is not null then return jsonb_build_object('bucket','profile-media','key',f.cover_object_key,'source','upload'); end if;
 for e in select * from public.outfit_folder_entries where folder_id=f.id order by added_at desc,id desc loop
  if e.post_id is not null then
   if exists(select 1 from public.feed_posts p join public.feed_media m on m.post_id=p.id where p.id=e.post_id and p.deleted_at is null
    and (p.visibility='public' or p.user_id=owner_id) and m.verified_at is not null and m.deleted_at is null)
   then return jsonb_build_object('post_id',e.post_id,'source','auto'); end if;
  else
   select jsonb_agg(jsonb_build_object('garment_id',g.id,'category',g.category,
             'position',i.position,'key',a.object_key) order by i.position)
   into items
   from public.saved_outfit_items i
   join public.garments g on g.id=i.garment_id and g.user_id=owner_id and g.deleted_at is null
   join public.garment_assets a on a.id=g.asset_id and a.user_id=owner_id and a.kind='cutout'
    and a.bucket_id='closet-private' and a.deleted_at is null and a.verified_at is not null
   where i.saved_outfit_id=e.saved_outfit_id and i.user_id=owner_id;
   if items is not null then
    return jsonb_build_object('bucket','closet-private','key',items->0->>'key','source','auto','items',items);
   end if;
  end if;
 end loop;
 return null;
end $$;

-- 초안의 최종 입력과 복사 대상은 같은 잠금 안에서 결정한다.
-- 기존 공개 요청이 성공한 뒤 응답만 유실된 경우에는 같은 내용일 때만 재사용한다.
create schema feed_internal;
revoke all on schema feed_internal from public,anon,authenticated;
grant usage on schema feed_internal to authenticated;

create function feed_internal.edit_and_prepare_my_feed_images(p_post_id uuid,p_changes jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 owner_id uuid:=auth.uid();
 post public.feed_posts;
 ids uuid[];
 previous_ids uuid[];
begin
 if owner_id is null then raise exception 'authentication_required' using errcode='42501'; end if;
 if p_changes is null or jsonb_typeof(p_changes)<>'object' or p_changes='{}'::jsonb
    or p_changes - array['caption','aesthetic_id','weather_tag','garment_ids'] <> '{}'::jsonb
    or (p_changes ? 'garment_ids' and jsonb_typeof(p_changes->'garment_ids')<>'array')
 then raise exception 'invalid_feed_patch' using errcode='22023'; end if;

 select * into post from public.feed_posts
 where id=p_post_id and user_id=owner_id and deleted_at is null for update;
 if not found then raise exception 'feed_post_not_found' using errcode='P0002'; end if;

 if p_changes ? 'garment_ids' then
  ids:=array(select jsonb_array_elements_text(p_changes->'garment_ids')::uuid);
  select array_agg(garment_id order by position) into previous_ids from public.feed_post_items
    where post_id=p_post_id and user_id=owner_id;
 end if;
 if post.visibility='public' then
  if (p_changes ? 'caption' and post.caption is distinct from p_changes->>'caption')
    or (p_changes ? 'aesthetic_id' and post.aesthetic_id is distinct from (p_changes->>'aesthetic_id')::uuid)
    or (p_changes ? 'weather_tag' and post.weather_tag is distinct from p_changes->>'weather_tag')
    or ids is distinct from previous_ids
  then raise exception 'invalid_feed_state' using errcode='P0001'; end if;
 else
  perform public.update_my_feed_post(p_post_id,
   p_changes ? 'caption',p_changes->>'caption',
   p_changes ? 'aesthetic_id',(p_changes->>'aesthetic_id')::uuid,
   false,null,p_changes ? 'garment_ids',ids,
   p_changes ? 'weather_tag',p_changes->>'weather_tag');
 end if;
 return public.prepare_my_feed_images(p_post_id);
end $$;

create function public.edit_and_prepare_my_feed_images(p_post_id uuid,p_changes jsonb)
returns jsonb language sql security invoker set search_path='' as $$
 select feed_internal.edit_and_prepare_my_feed_images(p_post_id,p_changes)
$$;
revoke all on function feed_internal.edit_and_prepare_my_feed_images(uuid,jsonb),
 public.edit_and_prepare_my_feed_images(uuid,jsonb) from public,anon,authenticated;
grant execute on function feed_internal.edit_and_prepare_my_feed_images(uuid,jsonb),
 public.edit_and_prepare_my_feed_images(uuid,jsonb) to authenticated;
