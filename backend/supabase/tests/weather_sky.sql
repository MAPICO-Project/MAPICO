begin;
set local role service_role;
do $$
declare payload jsonb:='{"temperature_c":7,"precipitation_type":"none"}'; stored jsonb;
begin
 stored:=public.upsert_weather_snapshot(10,10,now(),now(),'kma_short_term',payload||'{"sky":"cloudy"}'::jsonb);
 assert stored->'payload'->>'sky'='cloudy';
 perform public.upsert_weather_snapshot(10,10,now(),now(),'kma_short_term',payload||'{"sky":null}'::jsonb);
 begin
  perform public.upsert_weather_snapshot(10,10,now(),now(),'kma_short_term',payload||'{"sky":"other"}'::jsonb);
  raise exception '잘못된 하늘 상태를 저장했다';
 exception when sqlstate '22023' then assert sqlerrm='invalid_weather_snapshot'; end;
end $$;
rollback;
