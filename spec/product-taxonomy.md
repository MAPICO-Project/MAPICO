# 옷장 분류표

의류는 대분류 8종과 소분류 38종을 쓴다. 추구미는 별도 목록이다. AI는 미니멀, 캐주얼, 러블리/페미닌, 걸리시 스트릿, Y2K/빈티지, 오피스/클래식, 보헤미안에 1~7번을 쓴다. [프론트 분류 결정](https://github.com/My-Fit-Core/My-Fit-Core-Front/blob/e73f7d75d2d671ef46e0508c6daecc64d28d35bc/docs/analysis/02-design-system.md) · [AI 팀 결정](https://app.notion.com/p/42b2d7a9784380019ea2ca3451e2f518)

| 대분류 | 소분류 | 수 |
|---|---|---:|
| 상의 `top` | tshirt, shirt, blouse, knit, hoodie, sweatshirt, sleeveless | 7 |
| 하의 `bottom` | jeans, slacks, shorts, mini_skirt, midi_skirt, long_skirt | 6 |
| 원피스 `dress` | mini_dress, midi_dress, long_dress | 3 |
| 아우터 `outerwear` | jacket, blazer, coat, cardigan, padding | 5 |
| 신발 `shoes` | sneakers, flats, loafers, heels, boots, sandals | 6 |
| 가방 `bag` | shoulder_bag, tote_bag, backpack, crossbody_bag | 4 |
| 모자 `hat` | baseball_cap, bucket_hat, beanie, beret, wide_brim_hat | 5 |
| 액세서리 `accessory` | scarf, jewelry | 2 |

## 기존 기록과 AI 요청

- 기존 옷장·검수 기록의 `accessory / hat`은 `hat / null`로 옮긴다. 사용자가 세부 종류를 고른다. 기존 머플러는 `accessory / scarf`로 옮긴다.
- 목록에서 빠진 소분류는 비운다. 확정 의류에는 이전 값을 `legacy_subcategory`에 보관한다. 초안에는 원본 예측값을 보관한다. 과거 게시물의 스냅샷은 게시 당시 분류를 표시한다.
- AI는 모자 분석 결과에 `hat / 소분류`를 보낸다. 예를 들어 비니는 `hat / beanie`다. 백엔드는 이전 형식인 `accessory / hat`도 `hat / null`로 받는다. 추천을 요청할 때는 사용자가 고른 모자 소분류를 그대로 보낸다. 소분류가 없으면 `hat / null`로 보낸다. [AI 분류표](https://github.com/My-Fit-Core/My-fit-core-ai/blob/develop/configs/categories.yaml)
- 초안을 조회하거나 수정하면 `predicted_attributes.category_candidates`에 유효한 AI 후보가 최대 5개 나온다. 검수 화면은 AI의 순서대로 최대 3개를 표시한다. 사용자가 고른 분류는 `current_attributes`에 있다.

## 이름 없는 비니 등록

1. 검수 화면에서 모자와 비니를 선택한다. `PATCH /api/v1/garment-drafts/{draftId}`에 아래 본문을 보낸다. `expected_version`에는 조회한 초안의 현재 버전을 넣는다.

```json
{ "expected_version": 1, "attributes": { "category": "hat", "subcategory": "beanie" } }
```

2. `POST /api/v1/garment-batches/{batchId}/confirm`으로 확정한다. 선택한 초안 ID와 수정 응답의 버전을 사용한다. 같은 요청을 다시 보낼 때는 같은 멱등 키를 쓴다.
3. `GET /api/v1/garments?category=hat&subcategory=beanie`로 찾는다. 응답의 `attributes.name`은 null이다. 프론트는 소분류 표시명 ‘비니’를 사용한다.

## 검증 범위

로컬 DB에서 검수 초안을 수정하고 확정한 뒤 비니를 조회했다. API 필터가 보내는 조회 조건도 검사했다. 기존 모자를 옮긴 뒤 원래 옷 이름과 초안의 원본 예측이 유지되는지 확인했다.

React 공통 분류 함수는 `hat / beanie`를 ‘비니’로 표시한다. 프론트 PR #39의 상세 화면은 이름과 카테고리를 따로 표시한다. 제품 화면을 연결할 때 이름이 비어 있는 경우와 모자 소분류가 아직 null인 경우도 확인한다. 등록부터 상세 화면까지의 실기기 시험은 남아 있다. [상세 화면 코드](https://github.com/My-Fit-Core/My-Fit-Core-Front/blob/f21a97089790d86f1658a87d6a1512adc7e25005/src/pages/closet/ClosetDetailPage.tsx)
