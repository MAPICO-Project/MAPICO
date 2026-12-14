-- 추천 후보의 착용 이력을 사용자 시간대로 집계한다.
create function public.get_my_recommendation_wear_feedback(p_garment_ids uuid[])
returns jsonb language sql stable security invoker set search_path = '' as $$
  with active as (
    select g.id from public.garments g
    where g.user_id = (select auth.uid()) and g.deleted_at is null and g.id = any(p_garment_ids)
  ), worn as (
    select distinct g.id as garment_id, e.id as entry_id, e.rating
    from public.ootd_entries e
    join public.profiles p on p.id = e.user_id
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(e.item_snapshot) = 'array' then e.item_snapshot else '[]'::jsonb end
    ) as item(value)
    join active g on g.id::text = lower(item.value->>'garment_id')
    where e.user_id = (select auth.uid()) and e.wear_status = 'worn'
      and e.worn_on <= (now() at time zone p.timezone)::date
  ), totals as (
    select g.id, avg(w.rating) as rating, count(w.entry_id) as wear_count
    from active g left join worn w on w.garment_id = g.id
    group by g.id
  )
  select coalesce(jsonb_object_agg(id, jsonb_build_object('rating', rating, 'wear_count', wear_count)), '{}'::jsonb)
  from totals;
$$;

revoke all on function public.get_my_recommendation_wear_feedback(uuid[]) from public, anon;
grant execute on function public.get_my_recommendation_wear_feedback(uuid[]) to authenticated;
