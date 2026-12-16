# 마피코 DB 설계 v0.4

현재 제품 분류는 의류 대분류 8종과 소분류 36종이다. [분류표와 비니 등록 예시](../../spec/product-taxonomy.md)를 참조한다. 아래 날짜별 절은 당시 계약을 기록한다.

2026-12-02 이슈 #11 옷 겹침 반려: migration `20261202090005_analysis_overlap_reject.sql`을 추가했다. 전체 migration은 27개, public 테이블은 35개(변동 없음)다. 원격 적용은 하지 않았다.

| 대상 | 내용 |
|---|---|
| `analysis_jobs.overlap_report` (서버 전용) | AI가 보낸 겹친 옷 원본(index·bbox·category·occluded_ratio·overlapped_by). 사용자 열 권한이 없다 |
| `analysis_jobs.overlap_regions` (본인 읽기) | 사용자 projection(bbox·category·overlapped_by_count). `authenticated`에 이 열의 SELECT만 준다. RLS로 본인 행만 보인다 |
| RPC (service_role만) | `apply_analysis_overlap_result`(기존 worker 콜백), `apply_analysis_ai_overlap_result`(AI v1 콜백). 기존 `apply_analysis_result`·`apply_analysis_ai_result`를 같은 트랜잭션에서 부르고, 처음 적용될 때만 두 열을 쓴다. 재전송은 열을 바꾸지 않는다. 검사 함수 `g14_overlap_regions`는 이 두 RPC 안에서만 쓴다 |
| 재시도 | `GARMENTS_OVERLAP`은 `retry_my_analysis_job`의 재시도 허용 목록에 없다. 함수는 바꾸지 않았다 |

2026-12-02 이슈 #3 AI v1 분석 경로: migration `20261202090004_analysis_ai_v1.sql`을 추가했다. 전체 migration은 26개, public 테이블은 35개다. 원격 적용은 하지 않았다.

| 대상 | 내용 |
|---|---|
| `analysis_ai_dispatches` (서버 전용) | AI 작업 id(`ai_job_id`, 회차마다 새 값) ↔ `analysis_jobs` 회차. 서버가 만든 `event_id`·`attempt`·`lease_token`, 업로드 대상 6개(`items`), 상태(dispatching·accepted·dispatch_failed·expired·completed). `unique(job_id, attempt)` |
| `garment_draft_embeddings` (서버 전용) | 초안 하나에 벡터 하나(`real[]`, 모델 id). 확정한 옷에만 트리거가 `garment_embeddings`로 복사하고, 초안이 confirmed·rejected가 되면 지운다 |
| RPC (service_role만) | `begin_analysis_ai_dispatch`(queued 작업 임대·업로드 대상 생성), `finish_analysis_ai_dispatch`(보내기 결과, 실패면 재시도 가능한 failed), `expire_analysis_ai_dispatch`(임대 만료 → WORKER_TIMEOUT), `get_analysis_ai_dispatch`, `apply_analysis_ai_result`(style_id → aesthetic_scores 변환 후 기존 `apply_analysis_result` 호출, 처음 적용 때만 임베딩 저장) |

2026-12-02 추천 AI 연동 로컬 구현: 아래 세 migration을 추가했다. 기존 migration은 수정하지 않았다. 원격 적용은 하지 않았다. 전체 migration은 25개, public 테이블은 33개(변동 없음)다.

| migration | 변경 |
|---|---|
| `20261202090001_aesthetics_seven.sql` | `aesthetics.style_id smallint`(1~7, unique, null 허용). 7종(minimal·casual·feminine·street·y2k_vintage·office_classic·bohemian) 행과 한국어 표시명. `y2k` 행은 UUID를 유지하고 `y2k_vintage`가 된다. `vintage_layered`는 `g12_merge_aesthetic(from,to)`로 참조를 모두 옮기고 비활성으로 남긴다. 7종 밖 활성 행이 있으면 migration이 멈춘다 |
| `20261202090002_garment_taxonomy_dress.sql` | `garments`·`feed_post_items`·`mimic_source_items` 카테고리 CHECK에 `dress` 추가. 소분류 목록 함수 `g12_subcategories`, 숨은 속성 검사 `g12_hidden_attribute_valid`. 쓰기 가드(`r7_accessory_guard`, 이름 유지)를 모든 대분류로 넓힘. 예전 값 정리 `g12_normalize_garment_taxonomy`. `update_my_garment`·`update_my_garment_draft`에 warmth 인자 추가, `list_my_garment_drafts`가 warmth 반환, `apply_analysis_result`·`confirm_my_garment_batch`는 dress만 추가 |
| `20261202090003_recommendation_engine_source.sql` | `store_recommendation`에 선택 인자 `p_engine_version`·`p_rules_version` 추가. 확정 때 실제 엔진(AI·규칙·대체)을 기록한다. 생략하면 예약 값을 유지한다 |

- **추구미 이관 규칙**: 같은 사용자가 두 추구미를 모두 가졌으면 한 행으로 합친다. 둘 중 하나가 main이면 main이고 weight는 큰 값이다. 메인 1 + 보조 0~2 불변조건과 보조 weight ≤ 메인 weight를 지킨다. 옷 점수(`garment_aesthetic_scores`)는 같은 옷에 둘 다 있으면 큰 점수를 남긴다. `feed_posts`·`ootd_entries`·`recommendation_requests.selected_aesthetic_id`는 남는 UUID로 옮긴다. `feed_post_items.aesthetic_scores`의 키와 미확정 초안 `raw_prediction.aesthetic_scores`의 id도 옮긴다. 저장된 추천의 `preference_snapshot`은 당시 기록이라 그대로 둔다. `feed_posts` 갱신으로 해당 행의 `updated_at`이 바뀐다.
- **소분류**: top 9·bottom 6·dress 2·outerwear 5·shoes 6·bag 4·accessory 8(디자인 7 + scarf). 목록은 SQL `g12_subcategories`와 `backend/lib/taxonomy.js`에 있다. 둘을 같이 고친다. 예전 자유 입력 소분류는 null로 바꾸고 원래 값은 `attributes.legacy_subcategory`에 남긴다.
- **숨은 속성**(`garments.attributes` jsonb 키, 앱 응답에 없음): `sleeve` short·long, `fit` oversized·regular·slim, `off_shoulder` boolean, `material` 영문 소문자 키, `user_warmth` thin·normal·warm(사용자 선택, API 이름 `warmth`). AI 분석 callback의 `attributes.warmth`(0~1 숫자)와 다른 키다. 초안 INSERT는 잘못된 값을 지우고, 의류 쓰기는 `invalid_garment_attribute`로 거절한다. 옷별 추구미 점수는 기존 `garment_aesthetic_scores`를 쓰고 AI에는 `aesthetics.style_id`로 바꿔 보낸다.

2026-11-17 R7 로컬 구현: 아래 두 migration을 추가했다. 기존 migration은 수정하지 않았고 원격 적용은 하지 않았다. 전체 migration은 21개, public 테이블은 33개다.

| migration | 변경 |
|---|---|
| `20261117074630_folders_saves.sql` | outfit_folders·outfit_folder_entries·feed_post_saves, 기본 폴더 생성/기존 회원 채우기, 원자적 폴더·저장 RPC, 비공개 자리 표시, 삭제 게시물 정리, folder_cover 업로드 |
| `20261117074636_settings_accessories_sources.sql` | notification_settings·profile_links, SNS/알림 RPC, saved_outfits의 따라입기 출처·초기 폴더 지정, 액세서리 7종 검증·인덱스, vintage_layered 이름 변경, 탈퇴 삭제 순서 보완 |

`20261214023428_manual_outfit_folders.sql`은 가입 시 폴더를 만드는 트리거와 함수를 제거한다. 기존 폴더와 저장 항목은 유지한다.

새 테이블은 본인 SELECT만 허용하고 인증 사용자 직접 쓰기는 차단한다. security definer RPC는 auth.uid()를 확인하고 사용자 프로필 잠금으로 폴더/저장 변경을 직렬화한다. 폴더 항목은 저장 코디와 게시물 중 정확히 하나만 참조하며, 복합 FK로 폴더·코디의 소유자를 묶는다. 게시물 항목은 해당 사용자의 저장 행에도 FK로 연결하므로 저장 해제가 모든 폴더에서 제거된다. 폴더 삭제는 대상 코디·저장을 지우지 않는다.

비공개 게시물의 상세 데이터는 RLS를 우회해 반환하지 않는다. 아카이브 RPC는 본인 참조의 상태만 반환하며, available 상세는 기존 서비스 전용 projection·미디어 서명·재검증을 거친다. deleted_at 변경 시 저장·좋아요를 제거하고 폴더 게시물 항목은 cascade로 정리한다.

saved_outfits의 source_kind는 manual/recommendation/mimic이며 source_mimic_job_id와 source_post_id는 원본 삭제 시 SET NULL이다. mimic 유형은 남긴다. 새 코디의 folder_ids와 본인 succeeded 작업 출처는 같은 트랜잭션에서 검증·저장한다. SNS는 프로필 수정과 같은 트랜잭션, 알림은 expected_version으로 갱신한다. 기존 accessory의 잘못된 하위 값은 null로 정규화하고 이후 의류·초안 쓰기에 검증 trigger를 적용한다. aesthetics는 기존 grunge 행의 UUID·정의를 유지하고 code/label만 vintage_layered/빈티지 레이어드로 변경한다.

2026-11-16 OOTD·피드 부분 반영: 새 migration `20261116043506_ootd_feed_tags.sql`에 OOTD `weather_tag text null`·`aesthetic_id uuid null`(aesthetics FK), 피드 `weather_tag text null`과 공개 피드 태그 페이지 인덱스를 추가했다. 태그 7종은 CHECK로 제한한다. 기존 피드 clear/cloudy/rain/snow는 같은 태그로 이관하고 wind/unknown은 null로 둔다. 기존 weather_code 값은 변경하지 않는다.

사용자 직접 쓰기 금지·RLS·RPC의 auth.uid() 소유권 확인을 유지한다. OOTD 생성·수정 RPC에 메타데이터를 같은 트랜잭션으로 저장하고 PATCH의 presence flag로 생략/null을 구분한다. 피드 생성은 멱등 키를 잠근 후 본인 OOTD를 읽어 생략값을 복사하며, 재시도는 원본을 다시 평가하지 않는다. 캘린더 및 서비스 전용 피드 projection도 새 값을 반환한다. 기존 RPC 호출의 기본 인자는 호환되며 HTTP 요청에서 구 날씨 필드는 거절한다. 로컬 SQL 검증 완료이며 원격 적용은 하지 않았다.

기준: 2026-09-28 최신 기능 표 및 회의. **SQL 스키마 작성 및 로컬 검증 완료, 제품 API/원격 Supabase 적용 완료를 뜻하지 않는다.**

## 적용 경로

워크스페이스 기준 `backend/supabase/migrations/202609270001_core.sql`부터 파일명 순서대로 `20261202090003_recommendation_engine_source.sql`까지 25개를 적용한다(원격 DB는 `20261123061512_garment_name.sql`까지 22개 적용, 2026-12-02 3개는 미적용). 독립 backend 저장소에서는 `supabase/migrations/`이다. public 테이블은 33개다(2026-10-10에 `feed_post_items`·`garment_embeddings`·`storage_cleanup_queue` 추가). 원격 DB에는 아직 push하지 않았다. 기존 migration은 수정하지 않고 G1~G8 변경, 날씨 최신행 동률 회귀 보정, 2026-10-09 유저플로우 정렬(G9)·옷 카테고리 6종 정리, 2026-10-10 결정 반영(G10: [`202610100001_feed_links_mimic.sql`](../supabase/migrations/202610100001_feed_links_mimic.sql), [`202610100002_ootd_multi_account.sql`](../supabase/migrations/202610100002_ootd_multi_account.sql), [`202610100003_reco_weather_stats.sql`](../supabase/migrations/202610100003_reco_weather_stats.sql))을 additive migration으로 추가했다.

## 도메인 데이터 사전

| 테이블 | 목적·주요 필드 | 접근 |
|---|---|---|
| profiles | auth.users와 1:1, display_name, timezone, knows_aesthetic, tutorial_seen, onboarding_completed, avatar_object_key?(profile-media 경로), ai_notice_accepted_at?(외부 AI 전송 고지 동의 시각), training_consent(기본 false)·training_consent_updated_at? | 본인(쓰기는 RPC) |
| aesthetics | 7종 카탈로그(code·표시명·정의·버전·style_id 1~7, 2026-12-02). 활성 7종 + 비활성 vintage_layered(y2k_vintage로 합침), UUID 보존 | 활성 카탈로그 공개 |
| user_aesthetic_preferences | 유저별 추구미 role(main/sub, 정본) + weight(합 1, main ≥ sub). main 정확히 1·sub 0~2 | 본인 |
| tpo_presets | 이전 TPO 카탈로그, 삭제하지 않음 | 활성 카탈로그 공개 |
| garment_batches | 업로드·분석·검토 단위 | 본인 |
| garment_assets | closet-private 원본/누끼 경로·검증시각 | 본인 |
| analysis_jobs | 분석 상태·재시도·lease | 본인 제한 필드/서버 |
| garment_drafts | AI 원본 예측 + 사용자 수정값 + version | 본인 |
| garments | 확정 의류, category, 선택 memo(1,000자), 내부 속성 | 본인 |
| garment_aesthetic_scores | 모델 버전별 추구미 점수. 배치 확정 시 draft `raw_prediction.aesthetic_scores`에서 저장(2026-10-11) | 본인 |
| weather_snapshots | 발표·유효·수집 시간, 격자, 공급자, payload | 서버 |
| recommendation_requests | 사용자·대상 날짜·날씨·조건·상태, selected_aesthetic_id?(홈 Chip 선택, FK aesthetics) | 본인 |
| outfit_recommendations | AI 추천 순위·설명·근거 | 본인 |
| outfit_items | 추천별 의류·slot | 본인 |
| saved_outfits | 날짜 없는 보관함, title(100자), note, source_recommendation_id?, version | 본인 |
| saved_outfit_items | 코디 구성 garment_id, position, 동일 소유자 복합 FK | 본인 |
| ootd_entries | worn_on(하루 여러 건, 유일 제약 없음), outfit_id?, saved_outfit_id?, item_snapshot, note, rating, weather_snapshot_id?, wear_status, photo_object_key?(선택 사진 1장, ootd-private 경로) | 본인, 비공개 유지 |
| feed_posts | caption(2,000자), aesthetic_id?, weather_code?(clear·cloudy·rain·snow·wind·unknown), temperature_c?, visibility, source_ootd_id? | 공개 게시물 또는 본인; source_ootd_id 제외 |
| feed_post_items | 포스트↔작성자 옷 연결 1~10개: post_id, position, garment_id?(원본 하드 삭제 시 NULL), 연결 시점 스냅샷(category·color_hex·pattern·추구미 점수). 복합 FK `(user_id, garment_id)`, 커밋 시점 1개 이상 보장(deferred trigger) | 서버 전용(공개는 `linked_items`의 id·position·category만) |
| feed_media | 공유용 복사본, feed-private 경로, 검증시각, 순서 | 서버 전용 |
| post_likes | user_id + post_id 유일; 좋아요 아카이브 | 본인 + 현재 열람 가능한 게시물만 |
| mimic_requests | post_id, queued/running/succeeded/no_match/failed, result, model_version | 본인 상태만; raw result/모델 버전 서버 전용 |
| mimic_source_items | job별 source snapshot. 2026-10-10부터 `post_item_id`·`category`를 추가했고 media 컬럼은 nullable(구 이미지 기반 결과 호환) | 서버 전용 |
| mimic_candidate_items | job별 본인 garment·cutout·Storage version snapshot | 서버 전용 |
| garment_embeddings | 옷당 특징값 한 개와 모델 버전을 저장한다. 옷 등록을 확정할 때 저장한다. 누락된 값은 `tools/backfill-siglip.mjs`로 확인하고 `--apply`로 채운다. 계정 삭제 시 함께 삭제한다. | 서버 전용 |
| storage_cleanup_queue | 삭제 후 지울 Storage 객체 경로 대기열(user_id 없음). 소비 worker 미구현 | 서버 전용 |
| media_uploads | 프로필 이미지·OOTD 사진 업로드: purpose(avatar/ootd_photo), bucket, object_key, MIME·크기, verified_at, attached_at, deleted_at | 본인 조회, 쓰기는 RPC |
| idempotency_keys | 중복 요청·응답 기록·만료 | 서버 |

2026-12-02부터 옷 카테고리는 7종(`dress` 원피스 추가)이고 소분류는 고정 목록이다(맨 위 블록). 아래 문단은 6종 시기의 기록이다. 옷 카테고리는 유저플로우 6종 `outerwear`(아우터)·`top`(상의)·`bottom`(하의)·`shoes`(신발)·`bag`(가방)·`accessory`(액세서리)다(2026-10-09 사용자 결정, `202610090002`). `dress`·`other`는 제거했고 다른 값으로 옮기는 규칙은 정하지 않았다: 확정 옷이나 OOTD 스냅샷에 dress/other가 있으면 migration이 실패하고, 미확정 draft는 category를 비우고 AI 라벨을 `raw_prediction.ai_category`로만 남긴다. AI가 6종 밖 라벨을 주면 draft category는 null이고 사용자가 6종 중 하나를 고르기 전까지 확정(`invalid_category`)되지 않는다. 모자는 accessory 하위 세부분류로 처리할 수 있으나 하위 코드 목록은 팀 합의 전 고정하지 않는다. 기존 내부 색상/추구미 데이터는 유지하되 최신 CLO-005 화면 DTO에서는 제외한다.

## 코디 / 착장 / 게시물 분리

- **보관함**: 실제 착용과 무관한 재사용 조합. 아이템 변경은 보관함만 갱신한다.
- **OOTD**: 특정 날짜 기록. 추천 없이 수동 생성 가능하도록 outfit_id NOT NULL을 해제했다. 두 원본 링크는 동시에 지정할 수 없고, 수동 조합은 둘 다 null일 수 있다. 기록 당시 아이템 스냅샷은 보관함 편집과 독립적이다.
- **게시물**: OOTD를 자동 공개하지 않는다. 별도 게시 행위로 공개 데이터와 검증된 공유 이미지 복사본을 만든다.
- **따라입기**: 게시물에서 요청 생성 → AI 결과 → 본인 옷으로 검증된 후보를 보관함에 저장. JSON 결과의 타인 의류 ID를 그대로 저장하지 않는다.

## 확정되지 않은 정책과 보수적 기본값

- `wear_status=unconfirmed`는 기존 기록을 실제 착용으로 오인하지 않기 위한 중립 기본값. `planned/worn`은 기술 제안이며 사용자 UX 확정이 아니다. 착용 통계는 worn만 집계한다.
- 하루 1기록 유일 제약은 `202610100002`에서 제거했다(하루 여러 건, PM 협의). 목록 인덱스는 `(user_id, worn_on desc, created_at desc, id desc)`다. 새 기록은 `worn`만 허용하고 기존 `planned`·`unconfirmed` 행은 조회만 한다.
- 별점 1~5는 nullable. 예정 착장 별점/미래 worn 제한, 날짜 변경 규칙은 API 정책 확정 전 미구현.
- 1~3 추구미/대표 순위/무드보드 점수 산정은 아직 DB 자동 계산 안 함. seed 명칭은 이전 임시 카탈로그이며 최종 명칭은 미정; 학습 정의·벡터 차원도 미확정.
- TPO 칩 제거를 TPO 내부 데이터 삭제로 단정하지 않으며 자동 기본값 적용은 별도 결정.
- 피드 최초 스키마는 추구미 1개 태그. 여러 개 선택 확정 시 연결 테이블 필요.
- OOTD 과거/미래 날짜에 오늘 날씨를 붙이지 않는다. 서버가 대상 시점의 snapshot을 선택하며 미확보는 null. 내부 weather_snapshot_id는 외부 응답에서 안전한 요약으로 변환한다. 요약은 `get_my_ootd_weather`(본인 OOTD가 참조하는 스냅샷만, 격자 좌표 제외)로 읽는다.
- (2026-10-11) hosted `storage.objects.owner_id`는 text다. 비교는 항상 `::text`로 한다. AI worker가 secret key로 올린 cutout은 owner가 NULL이며, 펜스는 `closet-private`의 `<user_id>/<batch_id>/cutouts/` 경로(사용자 역할은 쓸 수 없음)와 job 소유·lease로 확인하고 owner가 있으면 job 사용자와 일치해야 한다. Storage insert 정책은 metadata(size·mimetype) 없이 평가되므로 경로·대기 행만 보고, 크기·MIME은 complete RPC가 검증한다.

## 권한·트랜잭션

신규 테이블은 RLS를 활성화하고 브라우저 직접 쓰기를 허용하지 않는다. BFF는 JWT 검증 후 본인 user_id를 주입해야 한다. service_role은 RLS를 우회하므로 단순 키 연결만으로 안전해지지 않는다.

계정·온보딩 쓰기는 authenticated 사용자가 직접 table write하지 않고 `update_my_profile`, `replace_my_aesthetic_preferences`, `save_my_onboarding_state` RPC만 실행한다. 함수는 `auth.uid()`가 없는 호출을 거절하고 다른 사용자 ID를 입력으로 받지 않는다. 선호 교체는 profile row를 잠가 같은 사용자의 동시 교체를 직렬화하며 검증·삭제·삽입이 한 transaction에서 끝난다. `avatar_asset_id`는 Storage 수명주기 미확정으로 제외했다.

세 RPC는 내부 열 노출을 피하려고 `void`를 반환한다. BFF는 RPC 성공 후 같은 사용자 JWT/RLS로 허용 필드만 다시 조회해 API 응답을 만든다. profile row lock의 단일 DB transaction 직렬화는 로컬 검증했지만, 실제 hosted PostgREST의 병렬 요청 순서와 재조회 실패 동작은 통합 테스트 전이다.

G2 의류 수정·삭제도 `update_my_garment`, `delete_my_garment` RPC로 제한한다. 수정은 version row lock과 category/subcategory/memo/name presence flag를 사용한다. 검수에서 입력한 이름은 `garment_drafts.user_overrides.name`에 저장한다. 확정 시 `garments.attributes.name`에 보존한다. 기존 행의 이름 기본값은 API에서 null이다. 삭제는 `deleteGarment` scope의 idempotency replay를 garment 존재 확인보다 먼저 처리하고 batch row lock 뒤 garment를 soft-delete한다. cutout은 더 이상 참조되지 않을 때, source는 batch의 활성 garment가 없을 때 asset cleanup marker를 남긴다. DB 행은 이력 FK 때문에 물리 삭제하지 않으며 실제 Storage 객체 cleanup은 후속 worker가 필요하다.

G3 등록은 `create_my_garment_batch`, `complete_my_garment_upload` RPC를 authenticated에만 허용한다. 생성 RPC는 canonical request hash와 idempotency row lock, 사용자별 awaiting_upload 상한을 적용하고 서버가 object key를 만든다. Storage INSERT/검증 SELECT 정책은 본인·source·미검증·미삭제·awaiting_upload·정확한 object key를 모두 만족해야 한다. 완료 RPC는 batch/asset row lock과 `storage.objects` owner·metadata를 재검증하여 `awaiting_upload→uploaded` 또는 invalid object의 `failed` 전이를 원자 처리한다. UPDATE·DELETE Storage 정책과 upsert는 허용하지 않는다.

G4는 `create_my_analysis_job`, `retry_my_analysis_job`, `list_my_garment_drafts`, `update_my_garment_draft`, `confirm_my_garment_batch`를 authenticated에만 허용한다. `garment_drafts` raw 행의 직접 조회 권한과 기존 확정 RPC 실행 권한은 회수하고 safe projection 및 사용자 override만 노출한다. `apply_analysis_result`는 service_role 전용이며 callback event replay를 먼저 판정한 뒤 running lease·attempt·token, canonical cutout 경로와 Storage owner/metadata, item cardinality를 검사하고 terminal job·draft·asset·batch를 원자 전이한다. 실제 service credential 주입과 hosted Storage 동작은 미검증이다.

G5는 authenticated `begin_my_recommendation`, `accept_my_recommendation`과 service-only weather/recommendation RPC를 분리한다. reservation은 profile timezone에서 target date를 계산하고 2분 lease token으로 provider 이전 idempotency를 보호한다. finalize는 불변 weather snapshot의 grid·slot·age·stale 분류, DB 선호 snapshot, rank·score·중복 outfit, 정렬 잠근 활성 garment/asset을 다시 검증한다. 채택은 legacy accept 권한을 회수하고 idempotency row→날짜 advisory lock→기존 OOTD→추천·outfit→garment/asset 순으로 잠근다.

G6 보관함/아이템, OOTD 원본 링크, 게시물 원본 링크는 `(user_id,id)` 복합 FK로 교차 소유자 연결을 차단한다. 저장·수정 RPC는 아이템 수/중복/soft-delete 여부와 version을 확인하고 한 transaction에서 처리한다. OOTD snapshot은 이후 보관함 변경과 독립적이며 통계는 `worn`만 집계한다.

G7 피드 projection은 공개 게시물 또는 본인 글만 허용하며 다른 사용자의 OOTD ID·옷장 경로·원본 사진을 반환하지 않는다. `feed_media`는 서버 전용이고 `feed-private`은 등록된 본인 초안 경로에만 업로드를 허용한다. BFF는 객체 identity/version fence와 실파일을 검증한 뒤 짧은 signed URL을 반환한다. 비공개 전환 전 URL은 만료 전까지 유효할 수 있다.

G8 따라입기는 공개·검증된 source media와 요청자 소유 활성 garment/cutout의 identity/version을 생성 시 snapshot으로 고정한다. user advisory lock, user/post open-job 재사용, 사용자별 open 3개 제한, 2시간 deadline, 최대 3회 lease attempt와 7일 terminal retention을 적용한다. authenticated는 create/get narrow RPC만 실행하고 raw result·snapshot·lease는 조회하지 못한다. callback은 service role 전용이며 결과 조회 때 원본 공개성과 의류 가용성을 다시 투영한다.

G9(2026-10-09 유저플로우 정렬)는 PM 확인이 필요 없는 4건만 반영했다. ① 추구미 `role`: 기존 행은 가중치 최댓값(동률이면 aesthetic_id 순)을 main으로 backfill했다. main 부분 unique index가 즉시, 지연 제약 트리거 `aesthetic_roles_valid`가 커밋 시 "main 1·sub ≤2·sub weight ≤ main"을 보장한다. `replace_my_aesthetic_preferences(jsonb)`는 같은 시그니처로 교체해 role 필수, weight 전부/전무(생략 시 1/n)를 검사한다. ② `feed_posts.weather_code`와 `create_my_feed_post`에 `wind` 추가. ③④ `media_uploads` + 비공개 버킷 `ootd-private`·`profile-media`: `create_my_media_upload`가 서버 경로 `{user}/{purpose}/{id}.{ext}`를 만들고, Storage INSERT는 그 대기 행과 MIME·크기가 맞을 때만, SELECT는 본인 미삭제 업로드만 허용한다. `complete_my_media_upload`가 storage.objects owner·metadata를 검증한다. 검증된 업로드는 `update_my_profile_with_avatar`, `create_my_ootd_with_photo`, `update_my_ootd_with_photo`가 기존 RPC와 같은 transaction에서 한 번만(attached_at) 붙인다. `(user_id, object_key)` 복합 FK와 경로 purpose check로 다른 사용자·다른 용도 경로를 막는다. 교체·제거된 객체는 owner만 읽을 수 있게 남고 Storage 정리 worker는 없다.

G10(2026-10-10): ① `feed_post_items`로 포스트에 옷 1~10개를 연결하고(`create_my_feed_post`·`update_my_feed_post`에 `p_garment_ids`, 구 시그니처 drop, 기존 OOTD 출처 포스트는 백필), `create_my_mimic_job`이 연결 아이템과 내 옷장을 SQL에서 동기 매칭한다(헬퍼 `g10_*`, 등급 임계값 정본은 `g10_mimic_grade`; `claim_mimic_job`은 항상 null, 열린 구 작업은 실패 처리). `on delete set null (garment_id)`는 PG15+ 문법이라 원격 push 전 PG 버전을 확인해야 한다. ② `get_my_ootd_calendar`, 추천 채택(`accept_my_recommendation`)의 같은 날 추가 규칙, `update_my_profile_settings`, `g10b_require_ai_notice`(고지 미동의 시 분석 생성·재시도 거절). ③ `begin_my_recommendation`은 9인자(`p_selected_aesthetic_id`) 하나만 둔다. `get_my_closet_statistics`는 같은 시그니처로 교체해 `aesthetic_totals`·`top_aesthetic`(착용 기록 건마다 옷의 추구미 점수 합산)을 낸다.

탈퇴는 service_role 전용 `purge_account_data(p_user_id)`가 자식부터 명시 순서로 지우고 마지막에 프로필을 지운다(NO ACTION FK는 cascade 문마다 검사되어 프로필 한 건 삭제로는 실패하기 때문). 이어 BFF가 Auth Admin API로 auth 사용자를 지운다. Storage 객체 경로는 `storage_cleanup_queue`에 넣으며 DB cascade로는 객체가 지워지지 않는다. 실제 객체 삭제 worker와 hosted 권한은 미검증이다.

기존 `accept_outfit` RPC는 수동 OOTD의 nullable outfit_id를 null-safe 비교하도록 교체했다. 날짜 충돌 시 수동 기록을 추천 채택 성공으로 잘못 반환하지 않는다.

## 검증과 남은 작업

`npm run test:schema`가 migration 21개와 account/closet/ingestion/analysis/recommendation/outfit/feed/mimic/security/userflow_alignment·feed_links_mimic·ootd_multi_account·reco_weather_stats SQL assertions를 PGlite에서 실행한다. owner/RLS, 멱등성, Storage fence, queue lease, callback replay, visibility, safe projection을 로컬 검증한다.

`fixtures/dev-seed.fixture.json`은 최종 taxonomy나 실제 사용자가 아닌 disposable-local 전용 metadata 계약이다. `npm run seed:validate`가 `fixture-*` 표시, 5개 placeholder, preference 합, 이미지 사용 허용 metadata, 자격증명 형태 부재를 검사하며 SQL·DB·네트워크를 사용하지 않는다. 실제 개발 Supabase Auth 사용자와 최종 taxonomy는 사용자·팀 승인 후 별도로 준비한다.

PGlite에서 Auth/Storage는 테스트 스텁이다. 실제 Supabase Auth/Storage, 동시 요청, 서명 URL, 탈퇴 정리, 제품 endpoint, pgvector 검색은 통합 검증 전이다. 기존 OpenAPI v0.2 검사 통과와 최신 v0.3 요구사항 충족은 별개다.

읽기 전용 설계 검토를 수행했다. 피드 열 권한을 이용하는 좋아요 RLS 오류를 테스트로 수정했고, 게시자 탈퇴를 타인 따라입기 FK가 막지 않도록 CASCADE로 변경했으며 raw 모델 결과 직접 조회를 차단했다. 수동 OOTD는 원본 링크가 없어도 유효하므로 '원본 정확히 하나 필수' 제안은 채택하지 않고 '최대 하나'로 제한했다. 게시자 계정 삭제 시 타인의 연결된 따라입기 행 정리까지 테스트했다.
