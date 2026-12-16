-- 미디스커트·미디 원피스 소분류 추가와 검수 화면 AI 후보 (이슈 #67, 팀 결정 12/16).
-- 운영 DB에 먼저 적용한 뒤 병합한다.

-- 1. 소분류 목록: bottom에 midi_skirt, dress에 midi_dress를 더한다. lib/taxonomy.js와 같은 순서.
create or replace function public.g12_subcategories(p_category text) returns text[]
language sql immutable set search_path='' as $$
 select case p_category
  when 'top' then array['tshirt', 'shirt', 'blouse', 'knit', 'hoodie', 'sweatshirt', 'sleeveless']
  when 'bottom' then array['jeans', 'slacks', 'shorts', 'mini_skirt', 'midi_skirt', 'long_skirt']
  when 'dress' then array['mini_dress', 'midi_dress', 'long_dress']
  when 'outerwear' then array['jacket', 'blazer', 'coat', 'cardigan', 'padding']
  when 'shoes' then array['sneakers', 'flats', 'loafers', 'heels', 'boots', 'sandals']
  when 'bag' then array['shoulder_bag', 'tote_bag', 'backpack', 'crossbody_bag']
  when 'hat' then array['baseball_cap', 'bucket_hat', 'beanie', 'beret', 'wide_brim_hat']
  when 'accessory' then array['scarf', 'jewelry']
  else array[]::text[] end
$$;

-- 2. 12/04 마이그레이션에서 소분류를 지운 미디스커트를 되살린다.
update public.garments set version=version+1,
 attributes=(attributes-'legacy_subcategory')||'{"subcategory":"midi_skirt"}'
 where category='bottom' and attributes->>'legacy_subcategory'='midi_skirt'
 and jsonb_typeof(attributes->'subcategory') is distinct from 'string';

-- 3. 초안 응답의 predicted_attributes에 AI 후보(raw_prediction.category_candidates)를 넣는다.
-- 기존 RPC의 권한과 본문을 보존하고 이 한 부분만 바꾼다.
do $migration$
declare fn record; definition text;
 old_part constant text := '''predicted_attributes'',jsonb_build_object(''category'',d.raw_prediction->>''category'',''subcategory'',d.raw_prediction->''subcategory'')';
 new_part constant text := '''predicted_attributes'',jsonb_build_object(''category'',d.raw_prediction->>''category'',''subcategory'',d.raw_prediction->''subcategory'',''category_candidates'',coalesce(d.raw_prediction->''category_candidates'',''[]''::jsonb))';
 changed integer := 0;
begin
 for fn in select p.oid from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and p.proname in ('list_my_garment_drafts','update_my_garment_draft')
 loop
  definition := pg_get_functiondef(fn.oid);
  if strpos(definition,old_part)=0 then raise exception '예측 응답 위치를 확인하세요: %', fn.oid::regprocedure; end if;
  execute replace(definition,old_part,new_part);
  changed := changed + 1;
 end loop;
 if changed <> 2 then raise exception '초안 응답 RPC 수를 확인하세요'; end if;
end $migration$;
