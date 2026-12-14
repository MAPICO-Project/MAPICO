-- 작성자가 공개할 때 지정한 옷의 검증된 누끼만 피드 전용 버킷에 복사한다.
-- 옷장 원본과 개인용 읽기 주소는 피드에 저장하지 않는다.
alter table public.feed_post_items
 add column image_key text,
 add column image_ready boolean not null default false,
 add constraint feed_item_copy_path check (
  (image_key is null and not image_ready) or
  (image_key is not null and image_key like user_id::text||'/'||post_id::text||'/items/'||id::text||'/%')
 );

alter table public.storage_cleanup_queue drop constraint storage_cleanup_queue_reason_check;
alter table public.storage_cleanup_queue add constraint storage_cleanup_queue_reason_check
 check (reason in ('account_deletion','feed_item_removed'));

create function public.enqueue_removed_feed_image() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if old.image_key is not null and (tg_op='DELETE' or new.image_key is distinct from old.image_key) then
  insert into public.storage_cleanup_queue(bucket_id,object_key,reason)
  values('feed-private',old.image_key,'feed_item_removed') on conflict do nothing;
 end if;
 return null;
end $$;
revoke all on function public.enqueue_removed_feed_image() from public,anon,authenticated;
create trigger remove_feed_item_copy after delete or update of image_key on public.feed_post_items
 for each row execute function public.enqueue_removed_feed_image();

create function public.clear_hidden_feed_images() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.deleted_at is not null or new.visibility='private' then
  update public.feed_post_items set image_key=null,image_ready=false where post_id=new.id and image_key is not null;
 end if;
 return null;
end $$;
revoke all on function public.clear_hidden_feed_images() from public,anon,authenticated;
create trigger clear_hidden_images after update of visibility,deleted_at on public.feed_posts
 for each row execute function public.clear_hidden_feed_images();

-- 같은 게시물의 준비와 확정은 게시물 행을 잠가 직렬화한다.
create function public.prepare_my_feed_images(p_post_id uuid) returns jsonb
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
 update public.feed_post_items set image_ready=false,
  image_key=owner_id::text||'/'||p_post_id::text||'/items/'||id::text||'/'||batch::text||'.png'
 where post_id=p_post_id and user_id=owner_id;
 select jsonb_agg(jsonb_build_object('id',i.id,'source',a.object_key,'destination',i.image_key) order by i.position)
 into items from public.feed_post_items i
 join public.garments g on g.id=i.garment_id and g.user_id=i.user_id and g.deleted_at is null
 join public.garment_assets a on a.id=g.asset_id and a.user_id=i.user_id and a.kind='cutout'
  and a.bucket_id='closet-private' and a.content_type='image/png' and a.verified_at is not null and a.deleted_at is null
 where i.post_id=p_post_id and i.user_id=owner_id;
 if coalesce(jsonb_array_length(items),0)<>n then raise exception 'invalid_feed_state' using errcode='P0001'; end if;
 return jsonb_build_object('batch',batch,'items',items);
end $$;

create function public.finish_my_feed_images(p_post_id uuid,p_batch uuid,p_publish boolean) returns jsonb
language plpgsql security definer set search_path='' as $$
declare owner_id uuid:=auth.uid(); n integer; confirmed integer; result jsonb;
begin
 if owner_id is null then raise exception 'authentication_required' using errcode='42501'; end if;
 perform id from public.feed_posts where id=p_post_id and user_id=owner_id and deleted_at is null and visibility='private' for update;
 if not found or p_batch is null or p_publish is null then raise exception 'invalid_feed_state' using errcode='P0001'; end if;
 if not p_publish then
  update public.feed_post_items set image_key=null where post_id=p_post_id and not image_ready
   and image_key=owner_id::text||'/'||p_post_id::text||'/items/'||id::text||'/'||p_batch::text||'.png';
  return jsonb_build_object('published',false);
 end if;
 select count(*) into n from public.feed_post_items where post_id=p_post_id;
 update public.feed_post_items i set image_ready=true
 where i.post_id=p_post_id and i.user_id=owner_id and not i.image_ready
  and i.image_key=owner_id::text||'/'||p_post_id::text||'/items/'||i.id::text||'/'||p_batch::text||'.png'
  and exists(select from storage.objects s where s.bucket_id='feed-private' and s.name=i.image_key)
  and exists(select from public.garments g where g.id=i.garment_id and g.user_id=owner_id and g.deleted_at is null);
 get diagnostics confirmed=row_count;
 if n=0 or confirmed<>n then raise exception 'invalid_feed_state' using errcode='P0001'; end if;
 result:=public.update_my_feed_post(p_post_id,false,null,false,null,true,'public',false,null,false,null);
 return result;
end $$;
revoke all on function public.prepare_my_feed_images(uuid),public.finish_my_feed_images(uuid,uuid,boolean) from public,anon,authenticated;
grant execute on function public.prepare_my_feed_images(uuid),public.finish_my_feed_images(uuid,uuid,boolean) to authenticated;

create or replace function public.project_feed_posts(p_actor_id uuid,p_post_ids uuid[])
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
 if p_actor_id is null or not exists(select 1 from public.profiles where id=p_actor_id)
 or p_post_ids is null or cardinality(p_post_ids) not between 1 and 100
 or cardinality(p_post_ids)<>(select count(distinct x) from unnest(p_post_ids) x)
 then raise exception 'invalid_feed_projection' using errcode='22023'; end if;
 select coalesce(jsonb_agg(jsonb_build_object(
  'id',p.id,'author',jsonb_build_object('id',p.user_id,'display_name',pr.display_name),
  'caption',p.caption,'aesthetic_id',p.aesthetic_id,'weather_code',p.weather_code,'weather_tag',p.weather_tag,
  'temperature_c',p.temperature_c,'visibility',p.visibility,'created_at',p.created_at,
  'saved_by_me',exists(select 1 from public.feed_post_saves s where s.post_id=p.id and s.user_id=p_actor_id),
  'liked_by_me',exists(select 1 from public.post_likes mine where mine.post_id=p.id and mine.user_id=p_actor_id),
  'like_count',(select count(*) from public.post_likes likes where likes.post_id=p.id),
  'media',coalesce((select jsonb_agg(jsonb_build_object('bucket_id',m.bucket_id,'object_key',m.object_key,'position',m.position) order by m.position)
   from public.feed_media m where m.post_id=p.id and m.user_id=p.user_id and m.verified_at is not null and m.deleted_at is null),'[]'::jsonb),
  'linked_items',coalesce((select jsonb_agg(jsonb_build_object('id',i.id,'position',i.position,'category',i.category) ||
   case when p.visibility='public' and i.image_ready then jsonb_build_object('image_key',i.image_key) else '{}'::jsonb end order by i.position)
   from public.feed_post_items i where i.post_id=p.id and i.user_id=p.user_id),'[]'::jsonb)
 ) order by u.ord),'[]'::jsonb) into result
 from unnest(p_post_ids) with ordinality u(id,ord)
 join public.feed_posts p on p.id=u.id and p.deleted_at is null and (p.visibility='public' or p.user_id=p_actor_id)
 join public.profiles pr on pr.id=p.user_id;
 return result;
end $$;
