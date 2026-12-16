-- 서버만 누끼 사진을 읽고 특징값을 보충한다. 이미 분석한 옷은 덮어쓰지 않는다.
create function public.list_missing_siglip(p_limit integer)
returns jsonb language sql stable security definer set search_path='' as $$
 select coalesce(jsonb_agg(t),'[]'::jsonb) from (
  select g.id, a.id asset_id, a.object_key, a.content_type, o.id object_id, o.updated_at
  from public.garments g
  join public.garment_assets a on a.user_id=g.user_id and a.id=g.asset_id
  join storage.objects o on o.bucket_id=a.bucket_id and o.name=a.object_key
   and (o.owner_id is null or o.owner_id=g.user_id::text)
  where g.deleted_at is null and a.kind='cutout' and a.bucket_id='closet-private'
   and a.deleted_at is null and a.verified_at is not null
   and not exists(select 1 from public.garment_embeddings e where e.garment_id=g.id)
  order by g.id limit least(greatest(p_limit,1),500)
 ) t
$$;

create function public.insert_missing_siglip(p_id uuid,p_asset_id uuid,p_object_id uuid,
 p_updated_at timestamptz,p_embedding real[])
returns boolean language plpgsql security definer set search_path='' as $$
begin
 if array_ndims(p_embedding) is distinct from 1 or cardinality(p_embedding)<>768
  or exists(select from unnest(p_embedding) x where x is null or not (x between -1 and 1))
  or not exists(select from unnest(p_embedding) x where x<>0)
 then raise exception 'invalid_embedding' using errcode='22023'; end if;
 insert into public.garment_embeddings(user_id,garment_id,model_version,embedding)
 select g.user_id,g.id,'marqo-fashion-siglip',p_embedding
 from public.garments g
 join public.garment_assets a on a.user_id=g.user_id and a.id=g.asset_id
 join storage.objects o on o.bucket_id=a.bucket_id and o.name=a.object_key
  and (o.owner_id is null or o.owner_id=g.user_id::text)
 where g.id=p_id and g.deleted_at is null and g.asset_id=p_asset_id and a.kind='cutout'
  and a.bucket_id='closet-private' and a.verified_at is not null and a.deleted_at is null
  and o.id=p_object_id and o.updated_at=p_updated_at
 for share of g,a,o
 on conflict(garment_id) do nothing;
 return found;
end $$;

-- 공개 게시물과 요청자 옷장에서 같은 종류인 옷만 반환한다. 누락값과 과대 요청은 기존 매칭으로 처리한다.
create function public.follow_inputs(p_actor_id uuid,p_post_id uuid)
returns jsonb language sql stable security definer set search_path='' as $$
 with src as (
  select i.id item_id,i.category,i.pattern,e.embedding
  from public.feed_posts p join public.feed_post_items i on i.post_id=p.id and i.user_id=p.user_id
  left join public.garments g on g.id=i.garment_id and g.user_id=p.user_id and g.deleted_at is null
  left join public.garment_embeddings e on e.garment_id=g.id and e.user_id=g.user_id
   and e.model_version='marqo-fashion-siglip' and cardinality(e.embedding)=768
  where p.id=p_post_id and p.deleted_at is null and p.visibility='public'
 ), closet as (
  select g.id item_id,g.category,g.pattern,e.embedding,g.version, a.id asset_id, o.id object_id, o.updated_at
  from public.garments g
  join public.garment_assets a on a.id=g.asset_id and a.user_id=g.user_id and a.kind='cutout'
  join storage.objects o on o.bucket_id=a.bucket_id and o.name=a.object_key
   and (o.owner_id is null or o.owner_id=g.user_id::text)
  left join public.garment_embeddings e on e.garment_id=g.id and e.user_id=g.user_id
   and e.model_version='marqo-fashion-siglip' and cardinality(e.embedding)=768
  where g.user_id=p_actor_id and g.deleted_at is null and a.deleted_at is null and a.verified_at is not null
   and g.category in(select category from src)
  limit 201
 ), payload as (
  select jsonb_build_object('post_items',(select jsonb_agg(src order by item_id) from src),
   'wardrobe',(select jsonb_agg(closet order by item_id) from closet)) body
  where (select count(*) between 1 and 10 and count(embedding)=count(*) from src)
    and (select count(*) between 1 and 200 and count(embedding)=count(*) from closet)
 )
 select coalesce((select body||jsonb_build_object('revision',md5(body::text)) from payload),'{}'::jsonb)
$$;

-- 사용자 토큰에서 확인한 계정만 서버가 전달한다. 기존 함수와 같은 잠금 및 재시도 키를 쓴다.
-- 동일한 키에 저장된 결과가 있으면 변경하지 않는다. 조회와 오류 처리는 기존 사용자 RPC가 맡는다.
create function public.store_follow_result(p_actor_id uuid,p_post_id uuid,p_idempotency_key text,
 p_revision text,p_matches jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare job uuid; matched integer; total integer; normalized jsonb; ctx jsonb;
begin
 if p_actor_id is null or p_post_id is null or p_revision is null or p_idempotency_key is null
  or p_idempotency_key!~'^[A-Za-z0-9._:-]{8,128}$' then raise exception 'invalid_follow'; end if;
 perform pg_advisory_xact_lock(hashtextextended('mimic:'||p_actor_id::text,0));
 if exists(select from public.idempotency_keys where user_id=p_actor_id and scope='mimic_create'
  and key=p_idempotency_key and expires_at>now()) then return '{"stored":false}'; end if;
 perform 1 from public.feed_posts where id=p_post_id and visibility='public' and deleted_at is null for share;
 if not found then return '{"stored":false}'; end if;
 ctx:=public.follow_inputs(p_actor_id,p_post_id);
 if p_revision is distinct from (ctx->>'revision') then return '{"stored":false}'; end if;
 total:=jsonb_array_length(ctx->'post_items');
 if jsonb_typeof(p_matches) is distinct from 'array' or jsonb_array_length(p_matches)<>total
 then return '{"stored":false}'; end if;

 -- 입력에 포함된 같은 종류의 옷이어야 한다. 출처와 후보를 각각 한 번씩만 배정한다.
 select jsonb_agg(jsonb_build_object('source_item_key','item:'||s.id::text,
   'garment_id',m.garment_id,'similarity',m.similarity,'reason',
    case when m.garment_id is null then '일치하는 옷이 없습니다.' else '이미지와 무늬를 비교했습니다.' end)
   order by s.position),count(m.garment_id)
 into normalized,matched
 from jsonb_to_recordset(p_matches) m(post_item_id uuid,garment_id uuid,similarity numeric)
 join public.feed_post_items s on s.post_id=p_post_id and s.id=m.post_item_id
 left join jsonb_to_recordset(ctx->'wardrobe') c(item_id uuid,category text)
  on c.item_id=m.garment_id and c.category=s.category
 where (m.garment_id is null and m.similarity is null)
    or (c.item_id is not null and m.similarity between 0 and 1)
 having count(*)=total and count(distinct m.post_item_id)=total
    and count(m.garment_id)=count(distinct m.garment_id);
 if normalized is null then return '{"stored":false}'; end if;

 insert into public.mimic_requests(user_id,post_id,status,absolute_deadline,completed_at,retention_expires_at,model_version,result)
 values(p_actor_id,p_post_id,case when matched=0 then 'no_match' else 'succeeded' end,
  now()+interval '2 hours',now(),now()+interval '7 days','ai-follow-siglip-v1',
  jsonb_build_object('matches',normalized,'coverage',matched::numeric/total)) returning id into job;
 insert into public.mimic_source_items(job_id,position,source_item_key,post_item_id,category)
 select job,i.position,'item:'||i.id::text,i.id,i.category from public.feed_post_items i where i.post_id=p_post_id;
 insert into public.mimic_candidate_items(job_id,garment_id,asset_id,garment_version,bucket_id,object_key,
  storage_object_id,storage_updated_at,asset_verified_at)
 select job,g.id,a.id,g.version,a.bucket_id,a.object_key,o.id,o.updated_at,a.verified_at
 from jsonb_to_recordset(ctx->'wardrobe') c(item_id uuid,version integer,asset_id uuid,object_id uuid,updated_at timestamptz)
 join public.garments g on g.id=c.item_id and g.user_id=p_actor_id and g.version=c.version and g.deleted_at is null
 join public.garment_assets a on a.id=g.asset_id and a.id=c.asset_id and a.user_id=p_actor_id and a.kind='cutout'
 join storage.objects o on o.id=c.object_id and o.updated_at=c.updated_at and o.bucket_id=a.bucket_id and o.name=a.object_key
 where a.verified_at is not null and a.deleted_at is null and (o.owner_id is null or o.owner_id=p_actor_id::text)
 order by g.id for share of g,a,o;
 if (select count(*) from public.mimic_candidate_items where job_id=job)<>jsonb_array_length(ctx->'wardrobe')
 then raise exception 'stale_follow_inputs'; end if;
 delete from public.idempotency_keys where user_id=p_actor_id and scope='mimic_create' and key=p_idempotency_key and expires_at<=now();
 insert into public.idempotency_keys(user_id,scope,key,request_hash,response_body,response_status)
 values(p_actor_id,'mimic_create',p_idempotency_key,md5(p_post_id::text),jsonb_build_object('job_id',job),202);
 return '{"stored":true}';
end $$;

revoke all on function public.list_missing_siglip(integer),
 public.insert_missing_siglip(uuid,uuid,uuid,timestamptz,real[]),
 public.follow_inputs(uuid,uuid),public.store_follow_result(uuid,uuid,text,text,jsonb)
 from public,anon,authenticated;
grant execute on function public.list_missing_siglip(integer),
 public.insert_missing_siglip(uuid,uuid,uuid,timestamptz,real[]),
 public.follow_inputs(uuid,uuid),public.store_follow_result(uuid,uuid,text,text,jsonb)
 to service_role;
