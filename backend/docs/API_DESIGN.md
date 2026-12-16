# MAFICO(마피코) API 설계 v0.4

현재 제품 분류는 의류 대분류 8종과 소분류 36종이다. [분류표와 비니 등록 예시](../../spec/product-taxonomy.md)를 참조한다. 아래 날짜별 절은 당시 계약을 기록한다.

### 2026-12-02 옷 겹침 반려 (이슈 #11, 로컬 구현, 원격 미적용)

결과: [겹침반려 RESULT](../worklogs/2026-12-02_겹침반려_RESULT.md). 결정: [DECISIONS](../records/decisions/DECISIONS.md) 맨 위 블록.

- AI 서버가 판정한다. 옷 한 벌에서 다른 옷에 가려진 넓이가 그 옷 크기의 5% 이상이면 사진을 반려한다. 여러 옷이 가린 넓이는 합친다.
- 반려한 작업: `status=failed`, `retryable=false`, `error.code=GARMENTS_OVERLAP`. 다른 실패는 지금처럼 `ANALYSIS_FAILED`로 숨긴다. 이 코드만 앱에 그대로 준다.
- `GET /analysis-jobs/{jobId}`가 반려한 작업에만 `overlap_regions: [{bbox, category, overlapped_by_count}]`를 준다. `bbox`는 원본 사진 기준 0~1 비율 `[x_min, y_min, x_max, y_max]`다. AI가 영역을 보내지 않았으면 빈 배열이다. 가려진 비율, 내부 번호, 경로는 주지 않는다.
- 배치는 `failed`로 끝난다. 앱이 이미 처리하는 분석 실패 상태다. 배치 조회에는 새 필드를 넣지 않는다. 앱은 작업 조회의 `error.code`로 다시 촬영을 안내한다.
- `POST /analysis-jobs/{jobId}/retry`는 409 `ANALYSIS_CONFLICT`다. 실패한 배치에는 새 사진을 올리거나 새 분석을 만들 수 없다.
- 다시 촬영: `POST /garment-batches` → 응답의 업로드 URL에 `PUT` → `POST /garment-batches/{batchId}/complete-upload` → `POST /garment-batches/{batchId}/analysis-jobs` → `GET /analysis-jobs/{jobId}` 폴링. 이전 배치는 그대로 둔다(열린 배치 한도 20개는 `awaiting_upload`만 센다).
- 두 콜백 경로(`/internal/ai/analysis-result`, `/internal/analysis-jobs/{jobId}/result`)가 선택 필드 `overlaps`를 받는다. 형식이 틀리면 422다. 필드 규칙은 OpenAPI `AnalysisOverlap`에 있다.

### 2026-12-02 AI 서버 v1 분석 요청·콜백 (이슈 #3, 로컬 구현, 원격 미적용)

결과: [분석콜백v1 RESULT](../worklogs/2026-12-02_분석콜백v1_RESULT.md). 결정(개발 제안): [DECISIONS](../records/decisions/DECISIONS.md) 맨 위 블록.

- 서버 환경변수 `AI_SERVER_BASE_URL`·`AI_SERVER_SECRET`·`PUBLIC_API_BASE_URL`·`AI_CALLBACK_V1_SECRET`이 모두 있으면 `POST /garment-batches/{batchId}/analysis-jobs`와 `POST /analysis-jobs/{jobId}/retry`가 queued 작업을 바로 AI 서버 `POST /v1/analyze`로 보낸다. 하나라도 없으면 기존 동작(queued, pull worker)이다.
- 보내기 전에 서버가 그 회차를 임대한다(900초). 응답 status는 running이다. 보내기가 실패하면 같은 202 응답에 status=failed, retryable=true가 담긴다(내부 코드 WORKER_TIMEOUT·MODEL_UNAVAILABLE·STORAGE_UNAVAILABLE). 500을 내지 않는다.
- AI 요청 본문: `job_id`(회차마다 새 UUID), `image_url`(원본 signed URL, 900초), `callback_url`(`PUBLIC_API_BASE_URL` + `/api/internal/ai/analysis-result`), `items`(item-0~5, 누끼 PNG signed upload URL과 `path` = `<user>/<batch>/cutouts/item-N.png`). 사용자 지정 `category`는 보내지 않는다(배치에 그 입력이 없다).
- `GET /analysis-jobs/{jobId}`: AI v1 회차의 임대가 끝났는데 결과가 오지 않았으면 조회 때 failed(retryable, 내부 WORKER_TIMEOUT)로 바꿔 돌려준다.
- 새 내부 경로 `POST /api/internal/ai/analysis-result`(AI v1 콜백). 서명·필드 규칙은 OpenAPI `receiveAiAnalysisResultV1`에 있다. 저장은 기존 `apply_analysis_result`를 감싼 서버 전용 RPC 하나로 한다. 작업·초안·자산·배치·임베딩이 한 트랜잭션에서 바뀐다.
- 초안 응답 모양은 같다. 사용자는 계속 category·subcategory를 검토·수정한다. AI의 소분류·숨은 속성·색·디테일·추구미 점수는 확정 때 옷으로 옮겨진다. 임베딩은 어떤 사용자 응답에도 나오지 않는다.
- 기존 worker 경로(`/internal/analysis-jobs/{jobId}/result`, `claim_analysis_job`)는 바꾸지 않았다.

### 2026-12-02 추구미 7종·원피스·AI 추천 연동 (로컬 구현, 원격 미적용)

사용자 결정은 [DECISIONS](../records/decisions/DECISIONS.md)의 2026-12-02 블록, 결과는 [추천연동 RESULT](../worklogs/2026-12-02_추천연동_RESULT.md)에 있다. 아래 내용이 이 문서의 이전 5종·6종 설명을 대체한다.

- `GET /aesthetics`는 7종을 `style_id` 순서로 반환한다. 항목에 `style_id`(1~7, 번호 없는 행은 null)를 추가했다. `y2k`와 `vintage_layered`는 `y2k_vintage` 하나로 합쳤다. 프론트는 code 대신 `id`(UUID)로 선호를 저장하고, AI와 맞출 때는 `style_id`를 쓴다.
- `GarmentCategory`에 `dress`(원피스)를 추가해 7종이다. 의류·초안·피드 연결 스냅샷·따라입기 매칭이 같은 목록을 쓴다.
- 소분류는 대분류마다 고정 목록(`GarmentSubcategory`)이다. 목록 밖 값과 다른 대분류의 값은 422다. 대분류만 바꾸고 기존 소분류가 새 목록 밖이면 서버가 null로 비운다. `GET /garments?category=&subcategory=` 필터는 모든 대분류에서 쓴다(category 필수). 액세서리는 디자인 7종과 AI의 scarf를 합친 8종이다(확인 대기).
- 의류·초안의 `attributes`에 `warmth`(thin·normal·warm·null, 생략은 유지, null은 제거)를 추가했다. 응답에는 항상 들어 있다. 소매·소재·핏·오프숄더는 AI 추천에만 쓰는 숨은 속성이라 응답에 넣지 않는다.
- 홈 추천과 옷장 빈틈은 인증 후 옷장과 추구미를 다시 읽는다. 한 서버 인스턴스에서 사용자와 AI 요청 주소·입력값이 모두 같으면 진행 중인 AI 호출을 공유한다. 검증한 결과만 30초 동안 재사용한다. 추천 생성과 저장, 멱등 키 검사는 요청별로 처리한다.
- AI는 세부 분류가 있는 상의와 하의 또는 원피스가 있어야 코디를 구성한다. 이 조건이 맞지 않으면 AI 호출을 생략하고 예비 추천을 만든다(`ai_fallback:no_classified_base`, 옷 2벌 미만은 기존 `insufficient_wardrobe`). 저장 전에 추천 요청이나 날씨 기록이 사라지거나 예약 시간이 지나면 `409 RECOMMENDATION_CONFLICT`를 반환한다. 저장하지 못한 추천은 표시하지 않는다.
- `GET /closet/gaps`(2026-12-16)는 옷장과 메인·보조 추구미를 AI 서버 `POST /v1/wardrobe/gaps`에 보내, 무엇이 없어서 코디·추천이 막히는지 `{gaps[{code, message, category}]}`로 돌려준다. `message`는 화면에 그대로 쓸 수 있는 한국어다. AI 응답은 최대 2초 기다린다. AI 설정이 없거나 호출에 실패하면 오류 대신 빈 목록을 주고 `ai_gaps_unavailable` 로그만 남긴다.
- `POST /recommendations`는 서버 환경변수 `AI_SERVER_BASE_URL`·`AI_SERVER_SECRET`이 있으면 AI 서버 `POST /v1/recommend/daily`를 5.5초 제한으로 부른다(2026-12-16, 이전 `/v1/recommend`). `AI_RECOMMEND_BASE_URL`(추천 전용 서버)이 있으면 그 주소로 부른다. 사용자의 추구미를 Chip과 상관없이 같은 순서(메인 → 보조, 최대 3개)로 보내고, 응답에서 고른 Chip(없으면 메인)의 결과만 쓴다. AI가 이 순서대로 앞 추구미가 쓴 코디를 뒤 추구미에서 빼므로 Chip끼리 같은 코디가 겹치지 않고, 2차 LLM 검수를 거친다. 검수 결과는 `rules_version`의 `;review=applied|skipped|failed|unreadable`과 코디 `reason_facts`의 `llm_review:*`에 남는다. 고른 추구미 결과가 없거나 0개면 규칙 엔진으로 대신한다(`ai=invalid_response`). 옷장이 작아 다른 추구미와 같은 코디가 섞이면 `shortfall_reasons`에 `repeated_across_styles`가 붙는다. 응답의 옷 id가 보낸 옷장 밖이거나 형식이 틀리면 결과 전체를 버린다. 설정이 없거나 실패하면 규칙 엔진으로 추천하고 오류를 내지 않는다. 결과 응답 모양은 같다. `engine_version`·`rules_version`이 실제 엔진과 대체 원인을 알려 준다. AI 세트별 점수 내역이 있으면 `scores`와 설명 문장에 쓴다. 규칙 엔진도 원피스를 뼈대로 쓴다. 규칙 엔진은 세트끼리 같은 옷이 겹치지 않는 조합부터 고르고, 못 채우면 겹침을 허용한다.
- 분석 callback 계약(인증 헤더·필드)은 이번에 바꾸지 않았다. callback이 `dress`를 받으면 이제 그대로 category로 저장한다.

2026-11-17 R7 반영: OOTD·피드 계약에 이어 폴더, 게시물 저장, 알림 설정, SNS 링크, 액세서리 필터, 따라입기 출처, 빈티지 레이어드 이름을 로컬 구현했다. 진단은 이미지 세트 대기로 제외했다. 원격 DB 적용·배포·실제 연동은 수행하지 않았다. Q2의 날씨 선택 UI 확정과 API 계약은 별개다.

### R7 연결 계약

- `GET/POST /outfit-folders`, `GET/PATCH/DELETE /outfit-folders/{folderId}`, entries 조회·추가·삭제를 제공한다. 신규 회원은 빈 목록으로 시작한다. 사용자는 폴더를 최대 50개까지 직접 만들 수 있다. 생성은 Idempotency-Key, 수정은 expected_version이 필수다. 하나의 코디·게시물을 여러 폴더에 넣을 수 있다.
- 폴더에 게시물을 추가하면 자동으로 저장한다. 폴더·항목 삭제는 저장을 취소하지 않는다. 게시물 저장 해제는 해당 게시물의 모든 폴더 항목을 함께 제거한다. `POST /saved-outfits`의 folder_ids(최대 10개)는 코디 생성과 원자적으로 처리한다.
- `PUT/DELETE /feed/{postId}/save`는 204, `GET /me/saved-posts`는 saved_at이 포함된 페이지다. 좋아요와 저장은 독립이다. FeedPost에 saved_by_me를 추가했다. 저장·좋아요·폴더의 SavedPostView는 available일 때 평평한 FeedPost + post_id/status, private일 때 post_id/status만 반환한다. 저장 목록은 두 경우 모두 saved_at을 포함한다. 삭제된 게시물은 제거한다.
- `GET/PUT /me/notification-settings`는 outfit_reminder와 version을 반환한다. 초기값은 비활성·08:30·version 1이며 PUT은 expected_version과 enabled/time을 요구한다. 시간은 15분 간격이며 꺼도 선택 시간을 보존한다. 발송 기능은 없다.
- `PATCH /me`의 sns_links는 instagram/blog/youtube 부분 수정이다. 생략은 유지, null은 삭제다. HTTPS·300자 이내이며 Instagram/YouTube는 서비스 도메인을 검증한다. Profile에는 세 키를 모두 반환한다.
- `GET /garments?category=accessory&subcategory=hat`처럼 필터링한다. 하위 값은 hat/muffler/socks/gloves/eyewear/belt/jewelry이다. 의류·초안의 최종 카테고리가 accessory이면 이 값 또는 null만 저장할 수 있다. (2026-12-02: scarf 추가, 모든 대분류로 확장. 맨 위 블록 참고)
- `POST /saved-outfits`의 source_mimic_job_id는 본인의 succeeded 작업이어야 한다. 추천 출처와 동시에 지정할 수 없다. 응답 source는 type/manual·recommendation·mimic과 post_id를 포함하며 원본 비공개·삭제 시 post_id=null이다. source의 mimic 유형은 원본 삭제 후에도 유지한다.
- 폴더 커버는 purpose=folder_cover로 업로드·검증한 뒤 cover_upload_id로 연결한다. null로 변경하면 최신 접근 가능한 항목의 이미지로 자동 선택한다. 개인 옷장 이미지는 타인에게 공개하지 않는다.

새 operation 13개를 포함한 OpenAPI 66개가 implemented-local이다. 적용 파일과 검증 범위는 [R7 결과](../worklogs/2026-11-17_R7_v05_RESULT.md)에 기록한다.

- OOTD POST는 두 필드 선택·null 허용, PATCH는 생략=유지/null=제거다. 추구미는 활성 카탈로그여야 하며 사용자 선호 등록 여부는 제한하지 않는다. 목록·상세·캘린더 응답에 두 필드를 반환하고 캘린더는 대표 기록 값을 쓴다. 기존 `weather` 관측값은 별개로 유지한다.
- 피드 POST/PATCH·목록 필터는 `weather_tag` 7종(hot/rain/cloudy/clear/cold/humid/snow)을 쓴다. `weather_code` 요청과 `temperature_min/max` 필터는 422 `UNSUPPORTED_FIELD`. `weather_code`는 v0.5 응답 호환용으로만 남기고 `temperature_c` 저장은 유지한다.
- 피드 생성 시 `source_ootd_id`와 함께 날씨·추구미를 생략하면 본인 OOTD 값을 복사한다. 명시 날씨 null은 선택 없음, 추구미 null은 422다. 원본 추구미도 없으면 422로 선택을 요구한다. caption과 visibility:private은 필수다. 복사는 생성 시점 값이며 이후 원본 수정으로 게시물이 바뀌지 않는다. 같은 멱등 키의 재시도는 원본 변경 전 요청 결과를 재사용한다.
- `source_ootd_id`는 사진을 복사하거나 공개하지 않는다. CAL-05는 피드 초안 생성 → 별도 피드 미디어 업로드·검증 → PATCH public 순서를 따른다. 개인 옷장 이미지 공개 제한은 유지한다.

최신 정리 PRD `../product/PRD.md`와 변경표를 반영한 **모바일 웹 우선 설계 계약**이다. `openapi.yaml`은 46개 경로·66개 operation을 포함하며 66개 모두 `x-implementation-status: implemented-local`이다(2026-10-10 결정 반영으로 `DELETE /me`와 `GET /ootd/calendar`가 구현됨, 구현 현황은 `node backend/scripts/report-coverage.mjs`). v0.4는 2026-10-10 설계 보드 결정([DECISIONS](../records/decisions/DECISIONS.md), PM 협의 안건: [링크](../worklogs/2026-10-10_PM_협의안건.md))을 반영했다. health/readiness와 로컬 검증을 hosted 통합 완료로 해석하지 않는다.

## 계약 기준과 변경점

- `/api/v1`, Supabase JWT. 카카오 OAuth 로그인·로그아웃은 Supabase Auth SDK 경유하며 별도의 비밀번호 API를 만들지 않는다.
- 추구미는 **7종**(2026-12-02, 이전 5종 대체) 중 메인 1개 + 보조 0~2개를 고른다. `role`(main/sub)이 정본이고 weight는 선택 입력(전부/전무, 생략 시 1/n, main ≥ sub)이다. 최종 5종의 명칭·정의는 팀 선정 대기이며, 종전 페미닌/Y2K/미니멀/그런지/캐주얼은 이전 제안·구현 seed 이력이다. 사진 탐색 분기의 점수 산식은 아직 미결이다. 추천의 Chip/메인/보조 가중(0.6/0.25/0.15)은 우리 쪽 임시 기준이다(PM 협의).
- TPO는 2026-10-10 제외 확정(PM 협의)이다. 조회 API·테이블은 deprecated로 남기며 v0.3 제안은 입력 생략/null만 허용하고 예전 프로필 기본값을 몰래 적용하지 않는다. `/tpo-presets`는 이전 호환 후보로 deprecated 처리했다. 팀 결정 후 별도 계약 변경한다.
- 코디 보관, 날짜별 착용 기록, 공유 게시물을 분리했다. 추천 채택 외에 직접 고른 옷으로 OOTD를 생성할 수 있다.
- 좋아요가 아카이브 역할을 한다. 독립 스크랩 API는 추가하지 않았다.
- 옷 카테고리(`GarmentCategory`)는 2026-12-02부터 7종 outerwear·top·bottom·dress·shoes·bag·accessory다(맨 위 블록). 아래는 6종 시기의 규칙이며 "6종 밖"은 이제 "7종 밖"으로 읽는다. 유저플로우 6종 outerwear·top·bottom·shoes·bag·accessory(2026-10-09, dress·other 제거). AI callback의 `attributes.category`는 1~40자 라벨을 받되 6종 밖이면 draft `category=null`로 저장하고, 사용자가 draft PATCH로 6종 중 하나를 고르기 전까지 confirm은 422다. 추천의 옷장 충분 기준은 카테고리 무관 2벌 이상이다(2026-10-10, 아래 G5 절).
- 색상·추구미 예측은 내부 데이터로 보존하되 옷 상세/편집 DTO는 카테고리·하위분류·비고 중심으로 제한했다.

### 구현된 첫 수직 슬라이스: GET/HEAD `/me`

Bearer 토큰을 Supabase Auth `/auth/v1/user`로 확인한 뒤, 같은 사용자 JWT와 publishable key를 PostgREST에 전달해 기존 RLS로 `profiles`와 추구미 선호를 조회한다. service-role 키는 사용하지 않는다. 응답은 `Profile` 허용 필드만 재구성하며 토큰·Auth metadata·내부 DB 열·상위 오류 본문을 노출하지 않는다.

GET·HEAD·PATCH·DELETE를 지원하며 HEAD도 동일한 인증·조회 과정을 거치고 본문만 생략한다. 그 밖의 메서드는 405와 `Allow` 헤더를 반환한다. PATCH는 정확한 body allowlist와 16 KiB 제한을 적용하고 구 필드 `avatar_asset_id`를 422 `UNSUPPORTED_FIELD`로 거절한다. 프로필 이미지는 `avatar_upload_id`(검증된 본인 업로드, null이면 제거)로 바꾸고 응답 `avatar`는 5분 signed URL 또는 null이다. PATCH는 `ai_notice_accepted`(true만 허용, 철회 불가, 첫 동의 시각 유지)와 `training_consent`(boolean, 기본 false)도 받으며 프로필 필드와 한 트랜잭션(`update_my_profile_settings`)에 저장한다. `GET /me`가 두 값을 돌려준다. 학습 동의는 저장·조회만 하고 학습에는 아직 쓰지 않는다. 설정 누락·Auth/DB 장애는 503, 잘못된 토큰은 401, 프로필 없음은 404, validation은 422, rate limit은 429로 실패 폐쇄한다. 로컬 mock 테스트만 통과한 상태이며 실제 hosted Supabase Auth·RLS·PostgREST embed는 미검증이다.

`PUT /me/aesthetics`와 `PUT /me/onboarding`은 사용자 JWT로 narrow RPC를 호출하고 `void` 성공 뒤 같은 JWT/RLS로 허용 필드만 재조회한다. 알려진 SQLSTATE와 메시지만 404/422로 매핑하며 알 수 없는 upstream 오류 본문은 노출하지 않고 503으로 닫는다. RPC와 재조회는 단일 transaction이 아니므로 동시 쓰기 시 재조회 시점의 최신 상태가 응답될 수 있다.

`GET/HEAD /aesthetics`와 deprecated `GET/HEAD /tpo-presets`는 요청 Authorization을 사용하지 않고 publishable key로 활성 행을 익명 조회한다. 전자는 `{id,code,display_name,active}`, 후자는 알려진 5개 code의 `{code,display_name,description}`만 반환한다. TPO handler 구현은 최신 홈에서의 활성 사용 결정을 의미하지 않는다.

### 사용자 고정 narrow RPC와 HTTP 경계

additive migration `202609290001_account_onboarding.sql`은 `auth.uid()`로 대상을 고정한 `update_my_profile`, `replace_my_aesthetic_preferences`, `save_my_onboarding_state` RPC를 추가한다. 모두 `security definer`, 빈 `search_path`, authenticated 전용 execute를 사용하며 관련 테이블 직접 쓰기는 계속 금지한다. 표시명 `null` 초기화와 patch 생략을 별도 presence flag로 구분하고, 선호 교체는 1~3개·중복 없음·활성 카탈로그·가중치 합을 검사한 뒤 profile row lock 안에서 원자 교체한다.

세 RPC는 내부 DB row 전체를 반환하지 않는 `void` 함수다. BFF는 성공 후 같은 사용자 JWT/RLS로 안전한 projection을 재조회해 OpenAPI의 `Profile`, `Preferences`, `OnboardingState` 응답을 구성하며, 재조회 실패를 성공 응답으로 꾸미지 않는다. body validation·오류 mapping은 로컬 구현됐고 hosted PostgREST RPC 검증은 남아 있다.

### 회원 탈퇴 `DELETE /me` (2026-10-10)

Idempotency-Key 필수. ① 사용자 JWT 확인 ② 서버 키로 `purge_account_data` 실행(데이터 전부 삭제) ③ Supabase Auth Admin API로 auth 사용자 삭제 → 202 `{id, status:'deletion_pending'}`. 데이터 삭제가 실패하면 auth 사용자는 지우지 않는다. Admin 호출 실패는 503 `ACCOUNT_DELETION_INCOMPLETE`(retryable)이며 같은 요청을 재시도한다. 이미 삭제된 auth 사용자(404)는 성공으로 본다. Storage 객체 경로는 `storage_cleanup_queue`에 넣으며 이를 처리하는 worker는 아직 없다.

| 삭제 대상 | 비고 |
|---|---|
| 프로필·추구미 선호 | |
| 옷장 | 배치·자산·분석 작업·초안·의류·추구미 점수·임베딩 |
| 추천 | 요청·코디·아이템 |
| OOTD·코디 보관함 | |
| 피드 게시물 | 미디어·연결 아이템, 내 게시물에 남이 누른 좋아요 포함 |
| 내가 누른 좋아요 | |
| 따라입기 | 내 요청과 내 게시물을 대상으로 한 남의 요청 |
| 업로드 기록·멱등 키 | |
| Storage 객체 | 경로만 `storage_cleanup_queue`에 적재, 실제 삭제는 미구현 |

최근 재인증 요구는 없다. hosted Auth Admin 응답과 `storage.objects` 권한은 미검증이다.

### 외부 AI 전송 고지

`ai_notice_accepted`가 false인 사용자가 분석 작업을 만들거나 재시도하면 403 `AI_NOTICE_REQUIRED`(retryable=false)를 반환한다. 클라이언트는 고지 화면 뒤 `PATCH /me {ai_notice_accepted:true}`를 하고 다시 요청한다. 따라입기·추천 설명은 검사 대상이 아니다.

### G9 업로드: 프로필 이미지·OOTD 선택 사진

`POST /media-uploads`(purpose `avatar`|`ootd_photo`, Idempotency-Key)가 서버 경로의 signed PUT URL을 주고, `POST /media-uploads/{uploadId}/complete-upload`가 G3와 같은 방식(ranged GET MIME·magic bytes + RPC의 storage.objects owner·metadata 재검증)으로 검증한다. 검증된 업로드는 `PATCH /me`의 `avatar_upload_id`, `POST`·`PATCH /ootd`의 `photo_upload_id`로 기존 RPC와 같은 transaction에서 한 번만 붙는다. 다른 용도·미검증·이미 붙은 업로드는 409 `MEDIA_UPLOAD_CONFLICT`, 없는 업로드는 404 `MEDIA_UPLOAD_NOT_FOUND`, 24시간 내 미완료 10개 초과는 409 `TOO_MANY_OPEN_UPLOADS`다. 버킷은 비공개 `profile-media`·`ootd-private`이며 읽기는 사용자 JWT로 서명한다. 다른 사용자에게 프로필 이미지를 보여주는 경로(피드 작성자 아바타)와 교체된 객체 정리는 아직 없다.

## 주요 API 묶음

| 영역 | 경로 및 동작 | PRD |
|---|---|---|
| 프로필·온보딩 | `/me` 조회/수정(프로필 이미지 포함)/탈퇴, `/me/aesthetics` 메인·보조 교체, `/me/onboarding` 상태 저장 | MYP, OnBoarding |
| 업로드 | `/media-uploads` 생성, `/{uploadId}/complete-upload` 검증 | MYP 프로필 이미지, STC OOTD 사진 |
| 등록 | 배치 생성·signed URL·업로드 검증·Job 생성/조회·실패 재시도·draft 편집/확정 | CLO-002~004 |
| 옷장 | `/garments` 조회, `/garments/{id}` 상세/수정/삭제 | CLO-001/005 |
| 추천 | `/recommendations` 생성, 결과 조회, 선택 outfit의 accept | HOM-004/005 |
| 보관함 | `/saved-outfits` 목록/생성, 개별 조회/수정/삭제 | STC-005 |
| 캘린더 | `/ootd` 목록/수동 생성, `/ootd/calendar` 월별 대표+건수, 개별 상세/수정/삭제 | STC-001~004 |
| 통계 | `/closet/statistics` 누적 착용 통계. `?report=wear_30d`는 최근 30일 상의·하의 최다·최소 각 3벌과 착용 횟수를 반환한다. | STC-006 · ADD-11 |
| 공유 | `/feed` 탐색/작성, 개별 조회/수정/철회, 공유 이미지 업로드/검증 | FED-001/002 |
| 좋아요 | `/feed/{postId}/like` PUT/DELETE, `/me/likes`, `/me/posts` | FED-003, MYP-003/005 |
| 따라입기 | `/mimic-jobs` 생성, `/{jobId}` 결과 폴링 | FED-004/005 |

G2 옷장 읽기는 사용자 JWT/RLS로 활성 의류를 keyset 조회하고 검증된 cutout과 같은 batch의 source asset만 사용자 JWT로 5분 signed URL로 바꾼다. 응답 attributes는 `category` 컬럼, `attributes.subcategory`, `attributes.name`, `memo→note` allowlist로 새로 구성한다. signed URL 자체에는 Storage bucket/object 경로가 포함될 수 있으나 raw DB 경로와 내부 AI 속성을 별도 필드로 노출하지 않는다. 수정·삭제는 본인 고정 narrow RPC, optimistic version, SQL idempotency replay, soft-delete·asset cleanup marker를 사용한다. 실제 hosted Storage signing과 객체 cleanup worker는 미검증이다.

G3 등록은 body와 idempotency key를 엄격히 검증한 뒤 본인 고정 RPC가 batch, source asset, 서버 생성 object key를 한 transaction에서 만든다. signed upload는 등록된 본인 source 경로에만 INSERT 가능한 Storage RLS로 제한하고 upsert를 사용하지 않는다. 완료 요청은 최대 64 KiB ranged GET으로 MIME·크기·JPEG/PNG/WebP magic bytes를 확인하며, RPC가 `storage.objects` owner·size·MIME를 독립적으로 재검증한다. object 부재는 retry 가능한 409, 존재하지만 invalid인 객체는 422와 terminal `failed`로 처리한다. hosted Storage의 URL·Range·RLS 동작은 미검증이다.

G4 분석은 사용자 JWT/RLS 기반 job 생성·조회·재시도, raw 예측을 제외한 draft 조회·수정, exact version 집합을 요구하는 원자 확정을 구현한다. worker callback은 body parser를 끈 raw bytes에 `timestamp.raw_body` HMAC을 검증하고, 서버 전용 gateway 한 곳만 Supabase secret을 읽는다. callback event replay를 lease 검사보다 먼저 판정하며 Storage prefix·소유자·MIME·크기·magic bytes를 재검증한 뒤 service-only RPC가 job·draft·asset·batch를 한 transaction에서 전이한다. 실제 worker, hosted Storage와 secret 주입은 미검증이다.

G5 날씨·추천은 한국 지원영역의 시간당 current slot, 10분 fresh/3시간 stale cache를 사용한다. provider 호출 전에 사용자 고정 reservation과 2분 lease로 idempotency를 선점하며, 실패 후 lease가 만료되면 같은 key가 새 token으로 안전하게 재개한다. 추천 rule engine은 활성 의류, 날씨, 저장된 추구미 가중치를 결정론적으로 사용하고 설명은 검증된 fact 기반 template만 렌더링한다. 추천 생성 당시 stale 여부와 불변 weather snapshot을 보존하며 채택은 path-bound recommendation/outfit, 활성 의류, 날짜 충돌을 원자 검증한다. 실제 provider와 hosted 동시 요청은 미검증이다.

추천 요청(2026-10-10, 일부 PM 협의)은 `aesthetic_id`(uuid|null, 생략=메인)를 받는다. 사용자 선호(메인·보조)에 없으면 422다. 가중치는 선택한 Chip 0.6, 그 외 메인 0.25, 보조 0.15다. 응답은 `selected_aesthetic_id`를 돌려준다. 옷장 충분 기준은 카테고리 무관 2벌 이상이다. 2벌 미만이면 추천 0개와 `insufficient_wardrobe`, 하의가 없어도 있는 옷으로 조합한다. 3개 미만이면 만들어진 만큼 반환하고 `shortfall_reasons`(`insufficient_wardrobe`, `missing_category:<카테고리>`, `requested_count_not_reached`)와 이를 파생한 `missing_categories` 배열을 담는다. 구 코드 `missing_complete_base_outfit`은 새로 만들지 않는다. 날씨는 `GET /weather/current?region_code=seoul`과 추천 `location: { region_code }`로 시·도 17개를 직접 고를 수 있다(위치 거절 대비, 대표 좌표는 근사값). lat/lon과 region_code는 정확히 하나만 보내며 아니면 422다. TPO는 제외 확정이며 null만 허용한다.

정확한 필드·응답·오류는 같은 폴더 `openapi.yaml`을 따른다. 생성 명령에는 `Idempotency-Key`, 편집에는 `expected_version`이 필요한 경로가 명시돼 있다. 피드 편집은 현재 DB에 version이 없어 마지막 변경 우선이라는 임시 계약이며, 동시 편집 보호가 필요하면 DB version을 추가해야 한다.

## 코디 보관과 OOTD

보관함에는 날짜 없는 `title`, `note`, `garment_ids`, 선택적 `source_recommendation_id`를 저장한다. 의류 ID는 중복 없는 배열이며 모두 본인의 활성 의류여야 한다. 원자적으로 본체와 아이템을 저장한다. 보관함을 수정해도 과거 OOTD가 바뀌지 않는다.

수동 OOTD는 `worn_on`, `garment_ids`가 필수이며 `wear_status`는 생략하면 `worn`이고 `worn`만 보낼 수 있다(`planned`는 422). 선택 사진은 기록당 1장이며 `photo_upload_id`로 붙이고 응답 `photo`(signed URL|null)로 읽는다. `saved_outfit_id` 또는 `outfit_id`는 선택 출처이며 둘을 동시에 넣을 수 없다. DB의 item snapshot은 서버가 확정한 시점의 카테고리/옷 ID를 보존한다. 착용(`worn`)만 새로 쓴다. 예전 기록의 `planned`·`unconfirmed`는 조회만 허용하고 통계에서 제외한다. 미래 날짜에 `worn`을 입력하거나 `planned`에 별점을 입력하면 422를 반환하는 제안이다.

2026-10-10 결정(PM 협의: 플로우는 날짜당 1건처럼 표현)으로 **하루 여러 건**을 허용한다(날짜 유일 제약 해제). `/ootd` 목록 정렬은 `worn_on DESC, created_at DESC, id DESC`이며 cursor는 v2(created_at 포함, v1 cursor는 400)다. 추천 채택은 같은 날 다른 outfit이면 한 건 추가하고, 같은 날 같은 outfit을 다시 채택하면 기존 기록을 반환한다(더블탭 방지). `GET /ootd/calendar?from&to`(최대 62일)는 날짜별 대표 기록과 건수를 준다. 대표는 그날 사진 있는 기록 중 가장 최근, 사진이 없으면 가장 최근 기록이고 건수는 상태 무관 기록 수다. 사진은 서명 URL로만 나간다. 통계는 (기록, 의류) 단위로 세므로 같은 날 2건이면 2회다. 날짜 변경은 기록이 있는 날로도 가능하다. 날짜 변경과 기록 삭제는 이미 공유한 피드 게시물을 자동 변경하지 않는다. 사용자가 게시물 철회를 별도로 수행한다.

날씨는 임의 JSON을 받지 않는다. `weather_snapshot_id`의 날짜·지역을 서버가 검증한다. 과거 날씨 데이터가 없거나 미래 예보 범위를 벗어나면 null로 남기고 오늘 날씨를 대입하지 않는다. 현재 상세 위치를 공유 피드에 노출하지 않는다.

(2026-10-11) OOTD 목록·상세·캘린더·추천 채택 응답은 `weather`(저장 당시 날씨 요약: `weather_code`·`temperature_c`·`feels_like_c`·`precipitation_type`·`precipitation_probability`·`valid_at`, 없으면 null)를 함께 준다. `weather_code`는 강수형태에서 파생(rain·mixed→rain, snow→snow, none→clear, 그 외 unknown)하며 하늘상태는 수집하지 않는다. 날씨 제공자는 서버 환경변수 `WEATHER_PROVIDER`로 고른다: `adapter`(기본, 정규화 JSON HTTPS 어댑터) 또는 `kma`(기상청 data.go.kr 초단기실황 + 단기예보 POP 직접 호출, `WEATHER_PROVIDER_API_KEY`=serviceKey, `WEATHER_PROVIDER_BASE_URL` 생략 시 `https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0`).

## 피드와 개인정보 경계

1. 사용자가 OOTD 또는 갤러리에서 공유 게시물 초안을 만든다. 본인 옷장 아이템 1~10개를 `garment_ids`로 연결해야 하며(`source_ootd_id`만 주면 그 OOTD의 쓸 수 있는 옷을 자동 연결, 없으면 409) 0개·중복·11개 이상은 422, 남의 옷은 404 `GARMENT_NOT_FOUND`, 삭제·미검증 옷은 409다. `FeedPostCreate.visibility`는 private만 허용한다. 연결 없는 구 포스트는 숨김·삭제는 되나 다시 공개할 수 없다(409 `FEED_CONFLICT`). 미디어 검증 후 별도 PATCH로 공개한다.
2. 공유 전용 `feed-private` 객체를 업로드하고 서버가 실파일을 검증한다. 원본 옷장 경로를 공개 URL로 바꾸지 않는다.
3. 사용자가 명시적으로 public 전환한다. 검증된 미디어가 1개 이상이어야 한다.
4. 읽을 때마다 공개/소유자 권한을 확인하고 짧은 signed URL을 발급한다. 비공개·삭제 시 새 발급은 즉시 중단된다. 기존 signed URL은 만료까지 접근 가능할 수 있으므로 만료시간 정책이 필요하다.

피드 DTO는 caption/공유 이미지/태그/작성자 표시 정보와 `linked_items`(`{id(연결 행 ID), position, category}`)만 제공한다. source OOTD ID, 작성자의 개인 의류 ID, 옷장 이미지, 색·패턴, 원본 경로, 내부 임베딩은 노출하지 않는다. 연결 시점 스냅샷을 저장하므로 원본 옷을 지워도 게시물은 유지된다. 연결 아이템의 공개용 사진은 구현하지 않았다(필요하면 작성자가 따로 올리는 방식, PM 협의). 현재 피드 DB는 추구미 태그 1개이며 다중 태그 여부는 제품 확인 대상이다. 온도 필터는 `[min,max)`로 제안하고 날씨 코드는 유저플로우 필터(맑음·흐림·비·눈·바람)에 맞춰 clear/cloudy/rain/snow/wind/unknown이다. 사용자 입력 날씨 태그를 관측 사실로 간주하지 않는다.

좋아요는 `(user_id, post_id)` 유일키로 PUT/DELETE 멱등 처리한다. 아카이브는 현재 볼 수 있는 포스트만 반환한다. 비공개/삭제 포스트의 좋아요가 보인다는 이유로 원문을 우회 조회할 수 없어야 한다.

## 따라입기와 AI

따라입기는 게시물에 연결한 옷과 내 옷장을 비교한다. 대표 사진은 다시 분석하지 않는다. `POST /mimic-jobs`는 202와 작업 ID를 돌려준다. 같은 키로 요청하거나 `GET /mimic-jobs/{jobId}`로 조회하면 저장한 결과를 확인할 수 있다.

서버는 공개 게시물과 요청자의 같은 종류 옷에 SigLIP 특징값이 있으면 `POST /v1/follow`로 이미지와 무늬를 비교한다. AI에는 요청 안에서만 쓰는 번호를 보낸다. AI가 응답하는 동안 사진이나 옷이 바뀌면 기존 규칙으로 처리한다. 해당 종류의 옷이 200벌을 넘거나, 특징값이 빠지거나, AI가 3초 안에 응답하지 않거나, 같은 옷을 중복 배정해도 기존 매칭을 사용한다. 규칙은 색·패턴·추구미를 비교한다. 양쪽에 같은 모델의 특징값이 있으면 규칙과 이미지 유사도를 절반씩 반영한다.

응답에는 숫자 similarity를 내지 않고 등급만 낸다. 아이템별 `grade`는 high(내부 점수 0.75 이상)·medium(0.5 이상)·low, 매칭 없음은 null이다. 전체 `grade`는 연결 아이템 전체 점수 평균(미매칭 0)에 같은 기준을 적용하며 succeeded에서만 있다. 전체 등급 산정 방식(맞은 옷 수 기준 여부)은 PM 협의 대상이다. 매치에는 `post_item_id`(= 상세 `linked_items[].id`)와 `category`가 있어 상세와 짝지을 수 있다. 일부만 매칭돼도 succeeded가 될 수 있으며 coverage로 범위를 알린다. no_match는 추가 등록 CTA로 이어진다. 연결 없는 구 포스트로 요청하면 409 `MIMIC_CONFLICT`다. 대표 이미지 재분석 경로는 비활성이며 callback은 휴면이다.

매칭 결과 저장은 부수효과가 아니다. 사용자가 확인한 의류 ID로 `/saved-outfits`를 별도 호출한다. 생성/조회 모두 원본 포스트의 현재 가시성을 재검사하며, 삭제·비공개 원본은404를 반환한다. DB의 mimic result JSON은 일반 클라이언트 직접 조회를 막고 BFF가 허용된 projection만 반환한다. 구 callback은 `mimic.v1` domain-separated raw-body HMAC, event replay-before-lease, exact result schema와 snapshot fence를 검증한다. 공개 source key는 내부 media UUID 대신 `source-N`으로 비식별화한다. 실제 worker 실행과 hosted secret 주입은 미검증이다.

## DB 대비 구현 공백

| 계약 | 현재 SQL와의 관계 |
|---|---|
| 보관함·수동 OOTD·피드·좋아요·mimic | 로컬 HTTP·RPC·RLS 구현 완료, hosted Auth/Storage/worker E2E 미검증 |
| 의류 이름·비고 | 검수 초안과 옷장 API는 사용자 입력 이름을 `name`으로 반환한다. 최대 40 Unicode 코드포인트다. 생략하면 유지하고 null이면 지운다. `note`는 독립된 비고다. |
| 온보딩 인지 분기·튜토리얼 상태 | additive 필드·narrow RPC·HTTP handler 로컬 완료. hosted 검증 필요 |
| 프로필 이미지 | G9 `media_uploads`·`avatar_upload_id` 로컬 완료. 타인에게 보이는 작성자 아바타·객체 정리 미구현 |
| 피드 작성자 표시 정보·like_count | service-only 안전 projection 구현, hosted 동시성 검증 필요 |
| 착장샷 | OOTD 선택 사진 1장은 G9 로컬 완료(ootd-private). 교체·삭제된 객체 Storage 정리 worker 필요 |
| 탈퇴 | `DELETE /me` 로컬 구현(데이터 전부 삭제 + auth 사용자 삭제). Storage 정리 worker·재인증·hosted Admin API 검증 필요 |
| 5시/7시 추천 | 팀 결정 전 온디맨드만 설계 |

Supabase 연결만으로 이 계약이 실행되지는 않는다. 마이그레이션 적용 뒤 사용자 JWT 검증, RLS 회귀검증, BFF 구현, Storage 검증과 삭제 worker, AI 연동을 순서대로 구현해야 한다.

## 검토와 검증

읽기 전용 설계 검토를 수행했다. 지적한 보관함 변경에 따른 과거 기록 오염, planned/worn 구분, 공유 전용 projection, 삭제 게시물 아카이브, 비동기 mimic의 다섯 항목을 계약에 반영했다. 이 검토가 원격 배포 검증을 의미하지는 않는다.

OpenAPI 3.1은 로컬 Swagger Parser 검증을 통과했다. 모든 `$ref`가 해결되는 계약 구조 검증이며 실제 HTTP endpoint 테스트는 아니다. DB 실행 검증 결과는 DB 설계/작업 요약을 별도로 참조한다.
