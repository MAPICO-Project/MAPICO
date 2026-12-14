-- Disposable local database only; Auth OAuth itself is not simulated here.
begin;
alter table auth.users add column if not exists email text;
alter table auth.users add column if not exists raw_user_meta_data jsonb;
insert into auth.users(id,email,raw_user_meta_data) values
 ('79000000-0000-4000-8000-000000000001',null,'{"provider":"kakao","onboarding_completed":true}');
do $$ begin
 if not exists(select 1 from public.profiles where id='79000000-0000-4000-8000-000000000001'
   and onboarding_completed=false and display_name is null)
 then raise exception 'email-less profile missing or metadata trusted'; end if;
 if exists(select 1 from public.outfit_folders where user_id='79000000-0000-4000-8000-000000000001')
 then raise exception '카카오 가입 시 폴더가 자동 생성됨'; end if;
end $$;
rollback;
