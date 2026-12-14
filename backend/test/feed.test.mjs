import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler as feedCollection } from '../api/v1/feed/index.js';
import { createHandler as feedItem } from '../api/v1/feed/[postId]/index.js';
import { createHandler as feedMedia } from '../api/v1/feed/[postId]/media/index.js';
import { createHandler as completeMedia } from '../api/v1/feed/[postId]/media/[mediaId]/complete-upload.js';
import { createHandler as feedLike } from '../api/v1/feed/[postId]/like.js';
import { createHandler as likedPosts } from '../api/v1/me/likes.js';
import { createHandler as myPosts } from '../api/v1/me/posts.js';

const requestId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const authorId = '33333333-3333-4333-8333-333333333333';
const postId = '44444444-4444-4444-8444-444444444444';
const mediaId = '55555555-5555-4555-8555-555555555555';
const storageId = '88888888-8888-4888-8888-888888888888';
const aestheticId = '66666666-6666-4666-8666-666666666666';
const objectKey = `${userId}/${postId}/${mediaId}.png`;
const garmentId = '99999999-9999-4999-8999-999999999999';
const linkId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const env = { SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'publishable-test',
  SUPABASE_SECRET_KEY: 'service-role-secret-key-for-tests' };
const rawPost = { id: postId, author: { id: authorId, display_name: 'A' }, caption: 'look', aesthetic_id: aestheticId,
  weather_code: 'unknown', weather_tag: null, temperature_c: null, visibility: 'public', saved_by_me: false, liked_by_me: false, like_count: 2,
  created_at: '2026-10-01T03:00:00.000Z', media: [{ bucket_id: 'feed-private', object_key: objectKey, position: 0 }],
  linked_items: [{ id: linkId, position: 0, category: 'top' }] };
const privatePost = { ...rawPost, author: { id: userId, display_name: null }, visibility: 'private', media: [] };

function response(status, body, headers = {}, bytes) {
  return { status, headers: { get: name => headers[name.toLowerCase()] ?? null }, async json() { return body; },
    async arrayBuffer() { return (bytes ?? new Uint8Array()).buffer; } };
}
function invoke(create, request, { method = 'GET', query = {}, body, headers = {} } = {}) {
  const out = { headers: {} }; const reqHeaders = { authorization: 'Bearer header.payload.signature', ...headers };
  if (body !== undefined) reqHeaders['content-type'] = 'application/json';
  const req = { method, query, body, headers: reqHeaders }; const res = { setHeader(k, v) { out.headers[k] = v; }, status(v) { out.statusCode = v; return this; },
    json(v) { out.body = v; return out; }, end() { out.ended = true; return out; } };
  return create({ env, request, now: () => new Date('2026-10-01T03:05:00.000Z'), createRequestId: () => requestId })(req, res);
}
function auth(url) { return String(url).includes('/auth/v1/user') ? response(200, { id: userId }) : null; }
function projection(url, post = rawPost) {
  return String(url).includes('/rpc/project_feed_posts') ? response(200, [post]) : null;
}
function sign(url) {
  return String(url).includes('/storage/v1/object/sign/feed-private') ? response(200, [{ path: objectKey,
    signedURL: `/storage/v1/object/sign/feed-private/${objectKey}?token=read-token` }]) : null;
}

test('public feed uses bound keyset pagination and never exposes raw feed paths', async () => {
  const second = '77777777-7777-4777-8777-777777777777';
  const request = async url => auth(url) ?? projection(url) ?? sign(url) ??
    (String(url).includes('/rest/v1/feed_posts') ? response(200, [{ id: postId, created_at: rawPost.created_at },
      { id: second, created_at: '2026-10-01T02:00:00.000Z' }]) : assert.fail(`unexpected ${url}`));
  const page = await invoke(feedCollection, request, { query: { limit: '1', weather_tag: 'hot' } });
  assert.equal(page.statusCode, 200); assert.equal(page.body.items.length, 1); assert.equal(typeof page.body.next_cursor, 'string');
  assert.equal(JSON.stringify(page.body).includes('object_key'), false); assert.match(page.body.items[0].media[0].url, /token=read-token/);
  const rebound = await invoke(feedCollection, async () => assert.fail('network'), { query: { limit: '1', weather_tag: 'rain', cursor: page.body.next_cursor } });
  assert.equal(rebound.statusCode, 400);
});

test('private post create, detail, update and delete use narrow RPCs and safe projection', async () => {
  const calls = [];
  const request = async (url, options = {}) => { const value = String(url); const a = auth(url); if (a) return a;
    if (value.includes('/rpc/project_feed_posts')) return response(200, [privatePost]);
    if (value.includes('/rest/v1/feed_posts')) return response(200, [{ id: postId }]);
    if (value.includes('/rpc/create_my_feed_post')) { calls.push(JSON.parse(options.body)); return response(200, { post_id: postId }); }
    if (value.includes('/rpc/update_my_feed_post')) { calls.push(JSON.parse(options.body)); return response(200, { post_id: postId }); }
    if (value.includes('/rpc/delete_my_feed_post')) return response(200, { id: postId, status: 'deletion_pending' });
    assert.fail(`unexpected ${value}`); };
  const created = await invoke(feedCollection, request, { method: 'POST', headers: { 'idempotency-key': 'feed-post-one' },
    body: { caption: 'look', aesthetic_id: aestheticId, visibility: 'private', garment_ids: [garmentId.toUpperCase()] } });
  assert.equal(created.statusCode, 201); assert.equal(calls[0].p_weather_code, null); assert.equal(created.body.author.id, userId);
  assert.deepEqual(calls[0].p_garment_ids, [garmentId]); assert.deepEqual(created.body.linked_items, [{ id: linkId, position: 0, category: 'top', image: null }]);
  const detail = await invoke(feedItem, request, { query: { postId } }); assert.equal(detail.statusCode, 200);
  const updated = await invoke(feedItem, request, { method: 'PATCH', query: { postId }, body: { caption: 'new' } });
  assert.equal(updated.statusCode, 200); assert.equal(calls[1].p_has_caption, true); assert.equal(calls[1].p_has_visibility, false);
  assert.equal(calls[1].p_has_garment_ids, false); assert.equal(calls[1].p_garment_ids, null);
  const deleted = await invoke(feedItem, request, { method: 'DELETE', query: { postId } });
  assert.deepEqual(deleted.body, { id: postId, status: 'deletion_pending' });
});

test('feed media reservation returns only a signed canonical upload and fences replay state', async () => {
  const fencePost = { id: postId, user_id: userId, visibility: 'private', deleted_at: null, updated_at: '2026-10-01T03:00:00.000Z' };
  const fenceMedia = { id: mediaId, user_id: userId, post_id: postId, bucket_id: 'feed-private', object_key: objectKey,
    content_type: 'image/png', byte_size: 128, verified_at: null, deleted_at: null, position: 0 };
  const fence = { post: fencePost, media: fenceMedia, storage: null };
  const request = async (url, options = {}) => { const value = String(url); const a = auth(url); if (a) return a;
    if (value.includes('/rpc/create_my_feed_media')) return response(200, { media_id: mediaId });
    if (value.includes('/rpc/get_feed_media_fence')) return response(200, fence);
    if (value.includes('/storage/v1/object/upload/sign/')) return response(200, { url: `/object/upload/sign/feed-private/${objectKey}?token=upload-token` });
    assert.fail(`unexpected ${value} ${options.method ?? ''}`); };
  const result = await invoke(feedMedia, request, { method: 'POST', query: { postId }, headers: { 'idempotency-key': 'feed-media-one' },
    body: { content_type: 'image/png', file_size: 128 } });
  assert.equal(result.statusCode, 201); assert.equal(result.body.media_id, mediaId); assert.equal(result.body.upload.method, 'PUT');
  assert.deepEqual(result.body.upload.headers, { 'Content-Type': 'image/png' }); assert.equal(JSON.stringify(result.body).includes(objectKey), true);
  assert.equal(Object.hasOwn(result.body, 'object_key'), false);
});

test('invalid uploaded bytes persist completion outcome and return 422 without publishing', async () => {
  const fencePost = { id: postId, user_id: userId, visibility: 'private', deleted_at: null, updated_at: '2026-10-01T03:00:00.000Z' };
  const fenceMedia = { id: mediaId, user_id: userId, post_id: postId, bucket_id: 'feed-private', object_key: objectKey,
    content_type: 'image/png', byte_size: 128, verified_at: null, deleted_at: null, position: 0 };
  const storage = { id: storageId, bucket_id: 'feed-private', name: objectKey, owner_id: userId,
    metadata: { mimetype: 'image/png', size: 128 }, updated_at: '2026-10-01T03:04:00.000Z' };
  let outcome; let completed = false;
  const request = async (url, options = {}) => { const value = String(url); const a = auth(url); if (a) return a;
    if (value.includes('/rpc/get_feed_media_fence')) return response(200,
      { post: fencePost, media: { ...fenceMedia, deleted_at: completed ? '2026-10-01T03:06:00.000Z' : null }, storage });
    if (value.includes('/storage/v1/object/authenticated/')) return response(206, null,
      { 'content-type': 'image/png', 'content-range': 'bytes 0-2/128' }, new Uint8Array([1, 2, 3]));
    if (value.includes('/rpc/complete_my_feed_media')) { outcome = JSON.parse(options.body).p_outcome; completed = true; return response(200, { invalid: true }); }
    assert.fail(`unexpected ${value}`); };
  const result = await invoke(completeMedia, request, { method: 'POST', query: { postId, mediaId },
    headers: { 'idempotency-key': 'feed-complete-one' } });
  assert.equal(result.statusCode, 422); assert.equal(outcome, 'invalid');
  const replay = await invoke(completeMedia, request, { method: 'POST', query: { postId, mediaId }, headers: { 'idempotency-key': 'feed-complete-one' } });
  assert.equal(replay.statusCode, 422);
});

test('like and unlike are bodyless 204 and archive/list projections stay visibility-gated', async () => {
  const request = async (url) => { const value = String(url); const a = auth(url); if (a) return a;
    if (value.includes('/rpc/like_my_feed_post') || value.includes('/rpc/unlike_my_feed_post')) return response(204, null);
    if (value.includes('/rpc/get_my_post_states')) return response(200, [{ post_id: postId, status: 'available' }]);
    if (value.includes('/rpc/get_my_archive')) return response(200, [{ post_id: postId, created_at: rawPost.created_at }]);
    if (value.includes('/rest/v1/feed_posts')) return response(200, [{ id: postId, created_at: rawPost.created_at }]);
    return projection(url) ?? sign(url) ?? assert.fail(`unexpected ${value}`); };
  for (const method of ['PUT', 'DELETE']) {
    const result = await invoke(feedLike, request, { method, query: { postId } });
    assert.equal(result.statusCode, 204); assert.equal(result.ended, true); assert.equal('body' in result, false);
  }
  const liked = await invoke(likedPosts, request); const mine = await invoke(myPosts, request);
  assert.equal(liked.statusCode, 200); assert.equal(mine.statusCode, 200); assert.equal(liked.body.items[0].id, postId);
  assert.equal(liked.body.items[0].post_id, postId); assert.equal(liked.body.items[0].status, 'available');
  assert.equal(liked.body.items[0].saved_by_me, false); assert.equal('post' in liked.body.items[0], false);
});

test('linked items: >=1 own item required, OOTD import may omit them, edits never empty, projection hides closet ids', async () => {
  const calls = [];
  const request = async (url, options = {}) => { const value = String(url); const a = auth(url); if (a) return a;
    if (value.includes('/rpc/create_my_feed_post') || value.includes('/rpc/update_my_feed_post')) { calls.push(JSON.parse(options.body)); return response(200, { post_id: postId }); }
    if (value.includes('/rpc/project_feed_posts')) return response(200, [privatePost]);
    assert.fail(`unexpected ${value}`); };
  const base = { caption: 'x', aesthetic_id: aestheticId, visibility: 'private' };
  for (const body of [base, { ...base, garment_ids: [] }, { ...base, garment_ids: [garmentId, garmentId] },
    { ...base, garment_ids: Array.from({ length: 11 }, (_, i) => `99999999-9999-4999-8999-${String(i).padStart(12, '0')}`) },
    { ...base, garment_ids: ['not-a-uuid'] }, { ...base, source_ootd_id: null }]) {
    const rejected = await invoke(feedCollection, async () => assert.fail('network'), { method: 'POST', headers: { 'idempotency-key': 'feed-link-bad' }, body });
    assert.equal(rejected.statusCode, 422, JSON.stringify(body));
  }
  const fromOotd = await invoke(feedCollection, request, { method: 'POST', headers: { 'idempotency-key': 'feed-link-ootd' },
    body: { ...base, source_ootd_id: mediaId } });
  assert.equal(fromOotd.statusCode, 201); assert.equal(calls[0].p_garment_ids, null); assert.equal(calls[0].p_source_ootd_id, mediaId);
  for (const garment_ids of [[], null]) {
    const rejected = await invoke(feedItem, async () => assert.fail('network'), { method: 'PATCH', query: { postId }, body: { garment_ids } });
    assert.equal(rejected.statusCode, 422);
  }
  const relinked = await invoke(feedItem, request, { method: 'PATCH', query: { postId }, body: { garment_ids: [garmentId] } });
  assert.equal(relinked.statusCode, 200); assert.equal(calls[1].p_has_garment_ids, true); assert.deepEqual(calls[1].p_garment_ids, [garmentId]);
  assert.equal(JSON.stringify(relinked.body).includes(garmentId), false);
  for (const [upstream, status, code] of [[{ code: 'P0002', message: 'garment_not_found' }, 404, 'GARMENT_NOT_FOUND'],
    [{ code: '22023', message: 'invalid_garment_ids' }, 422, 'VALIDATION_ERROR'], [{ code: 'P0001', message: 'invalid_feed_state' }, 409, 'FEED_CONFLICT']]) {
    const result = await invoke(feedCollection, async url => auth(url) ?? response(400, upstream), { method: 'POST',
      headers: { 'idempotency-key': 'feed-link-err' }, body: { ...base, garment_ids: [garmentId] } });
    assert.equal(result.statusCode, status); assert.equal(result.body.error.code, code);
  }
  for (const linked_items of [undefined, [{ id: linkId, position: 0, category: 'other' }], [{ id: linkId, position: 10, category: 'top' }]]) {
    const bad = { ...privatePost, linked_items }; if (linked_items === undefined) delete bad.linked_items;
    const result = await invoke(feedItem, async url => auth(url) ?? (String(url).includes('/rest/v1/feed_posts') ? response(200, [{ id: postId }]) : response(200, [bad])), { query: { postId } });
    assert.equal(result.statusCode, 500);
  }
});


test('v0.5 feed tags accept seven labels, bind filters, preserve legacy response and reject old requests', async () => {
  for (const tag of ['hot', 'rain', 'cloudy', 'clear', 'cold', 'humid', 'snow']) {
    let args; let filter;
    const request = async (url, options = {}) => auth(url) ??
      (String(url).includes('/rpc/create_my_feed_post') ? (args = JSON.parse(options.body), response(200, { post_id: postId })) :
       String(url).includes('/rpc/project_feed_posts') ? response(200, [{ ...privatePost, weather_tag: tag, weather_code: 'wind' }]) :
       String(url).includes('/rest/v1/feed_posts') ? (filter = new URL(url).searchParams.get('weather_tag'), response(200, [{ id: postId, created_at: rawPost.created_at }])) : assert.fail(String(url)));
    const created = await invoke(feedCollection, request, { method: 'POST', headers: { 'idempotency-key': 'tag-create-test' },
      body: { caption: 'x', aesthetic_id: aestheticId, visibility: 'private', garment_ids: [garmentId], weather_tag: tag } });
    assert.equal(created.statusCode, 201); assert.equal(args.p_weather_tag, tag); assert.equal(args.p_has_weather_tag, true);
    assert.equal(created.body.weather_tag, tag); assert.equal(created.body.weather_code, 'wind');
    const page = await invoke(feedCollection, request, { query: { weather_tag: tag } });
    assert.equal(page.statusCode, 200); assert.equal(filter, `eq.${tag}`);
  }
  for (const query of [{ weather_code: 'clear' }, { temperature_min: '1' }, { temperature_max: '30' }]) {
    const result = await invoke(feedCollection, async () => assert.fail('network'), { query });
    assert.equal(result.statusCode, 422); assert.equal(result.body.error.code, 'UNSUPPORTED_FIELD');
  }
  for (const method of ['POST', 'PATCH']) {
    const result = await invoke(method === 'POST' ? feedCollection : feedItem, async () => assert.fail('network'),
      { method, query: { postId }, body: { weather_code: 'wind' } });
    assert.equal(result.statusCode, 422); assert.equal(result.body.error.code, 'UNSUPPORTED_FIELD');
  }
  for (const weather_tag of ['wind', 'unknown', [], 1]) {
    const result = await invoke(feedItem, async () => assert.fail('network'), { method: 'PATCH', query: { postId }, body: { weather_tag } });
    assert.equal(result.statusCode, 422);
  }
});

test('v0.5 feed source copy passes presence flags and refuses explicit null aesthetic', async () => {
  const calls = [];
  const request = async (url, options = {}) => auth(url) ??
    (String(url).includes('/rpc/create_my_feed_post') || String(url).includes('/rpc/update_my_feed_post')
      ? (calls.push(JSON.parse(options.body)), response(200, { post_id: postId })) : projection(url, privatePost));
  const base = { source_ootd_id: mediaId, caption: 'source', visibility: 'private' };
  for (const extra of [{}, { weather_tag: null }, { weather_tag: 'hot', aesthetic_id: aestheticId }]) {
    const result = await invoke(feedCollection, request, { method: 'POST', headers: { 'idempotency-key': 'source-copy-test' }, body: { ...base, ...extra } });
    assert.equal(result.statusCode, 201);
  }
  assert.equal(calls[0].p_has_weather_tag, false); assert.equal(calls[0].p_has_aesthetic_id, false);
  assert.equal(calls[1].p_has_weather_tag, true); assert.equal(calls[1].p_weather_tag, null);
  assert.equal(calls[2].p_has_aesthetic_id, true); assert.equal(calls[2].p_aesthetic_id, aestheticId);
  const cleared = await invoke(feedItem, request, { method: 'PATCH', query: { postId }, body: { weather_tag: null } });
  assert.equal(cleared.statusCode, 200); assert.equal(calls[3].p_has_weather_tag, true); assert.equal(calls[3].p_weather_tag, null);
  for (const body of [{ ...base, aesthetic_id: null }, { source_ootd_id: mediaId }, { ...base, visibility: 'public' }]) {
    const result = await invoke(feedCollection, async () => assert.fail('network'), { method: 'POST', body, headers: { 'idempotency-key': 'source-bad-test' } });
    assert.equal(result.statusCode, 422);
  }
  const missingSourceAesthetic = await invoke(feedCollection, async url => auth(url) ?? response(400, { code: '22023', message: 'invalid_feed_post' }),
    { method: 'POST', body: base, headers: { 'idempotency-key': 'source-null-test' } });
  assert.equal(missingSourceAesthetic.statusCode, 422);
});

test('피드의 복수 조건은 같은 항목 안에서 OR, 두 항목 사이에서 AND로 조회하고 커서에 묶는다', async () => {
  const queries = [];
  const request = async url => auth(url) ?? projection(url) ?? sign(url) ?? (() => {
    queries.push(new URL(url).searchParams);
    return response(200, [{ id: postId, created_at: rawPost.created_at }, { id: authorId, created_at: rawPost.created_at }]);
  })();
  const query = { limit: '1', weather_tag: 'rain,clear,rain', aesthetic_id: linkId.toUpperCase() + ',' + aestheticId };
  const page = await invoke(feedCollection, request, { query });
  assert.equal(page.statusCode, 200);
  assert.equal(queries[0].get('weather_tag'), 'in.(clear,rain)');
  assert.equal(queries[0].get('aesthetic_id'), 'in.(' + aestheticId + ',' + linkId + ')');
  const cursor = page.body.next_cursor;
  const next = await invoke(feedCollection, request, { query: { ...query, cursor,
    weather_tag: 'clear,rain', aesthetic_id: aestheticId + ',' + linkId } });
  assert.equal(next.statusCode, 200);
  assert.ok(queries[1].get('or').includes(postId));
  for (const invalid of [{ weather_tag: 'hot', cursor }, { aesthetic_id: aestheticId, cursor },
    { weather_tag: 'clear,' }, { aesthetic_id: linkId + ',x' }, { aesthetic_id: [linkId, aestheticId] }]) {
    const result = await invoke(feedCollection, request, { query: { ...query, ...invalid } });
    assert.ok([400,422].includes(result.statusCode));
  }
  assert.equal(queries.length, 2);
});

for (const ext of ['png', 'jpg']) {
  test(ext + ' 공개를 선택한 경우에만 피드 복사본을 서명하고 누끼 원본은 노출하지 않는다', async () => {
    const source = userId + '/' + garmentId + '/cutouts/item-0.' + ext;
    const destination = userId + '/' + postId + '/items/' + linkId + '/' + mediaId + '.' + ext;
    const post = { ...rawPost, author: { ...rawPost.author, id: userId }, linked_items: [{ ...rawPost.linked_items[0], image_key: destination }] };
    const changes = ext === 'jpg' ? { garment_ids: [garmentId], caption: '최종 내용', aesthetic_id: aestheticId, weather_tag: 'rain' } : {};
    const opts = { method: 'PATCH', query: { postId }, body: { ...changes, visibility: 'public', share_item_images: true } };
    for (const available of [true, false]) {
      let published;
      const result = await invoke(feedItem, async (url, options) => {
        if (auth(url)) return auth(url);
        const body = JSON.parse(options.body);
        const path = new URL(url).pathname;
        if (path.endsWith(ext === 'jpg' ? '/edit_and_prepare_my_feed_images' : '/prepare_my_feed_images')) {
          assert.deepEqual(body, ext === 'jpg' ? { p_post_id: postId, p_changes: changes } : { p_post_id: postId });
          return response(200, { batch: mediaId, items: [{ id: linkId, source, destination }] });
        }
        if (path.endsWith('/object/copy')) {
          assert.equal(body.sourceKey, source); assert.equal(body.destinationBucket, 'feed-private');
          assert.equal(body.destinationKey, destination);
          return response(available ? 200 : 500, {});
        }
        if (path.endsWith('/finish_my_feed_images')) { published = body.p_publish; return response(200, {}); }
        if (path.endsWith('/sign/feed-private')) return response(200, body.paths.map(p =>
          ({ path: p, signedURL: '/object/sign/feed-private/' + p + '?token=t' })));
        return projection(url, post) ?? assert.fail(path);
      }, opts);
      assert.equal(published, available);
      assert.equal(result.statusCode, available ? 200 : 503);
      assert.equal(JSON.stringify(result.body).includes(source), false);
      if (available) assert.ok(result.body.linked_items[0].image.url.includes(destination));
    }
    for (const body of [{ visibility: 'private', share_item_images: true }, { ...opts.body, garment_ids: [] }, { ...opts.body, share_item_images: false }]) {
      assert.equal((await invoke(feedItem, async () => assert.fail('network'), { ...opts, body })).statusCode, 422);
    }
  });
}

test('사진 서명 중 연결된 옷이 바뀌면 이전 사진을 반환하지 않는다', async () => {
  let count = 0;
  const result = await invoke(feedCollection, async url => {
    if (auth(url)) return auth(url);
    if (sign(url)) return sign(url);
    if (String(url).includes('/rpc/project_feed_posts')) {
      count++;
      return response(200, [count === 1 ? rawPost : { ...rawPost, linked_items: [] }]);
    }
    return response(200, [{ id: postId, created_at: rawPost.created_at }]);
  });
  assert.equal(result.statusCode, 409);
  assert.equal(result.body.error.code, 'FEED_CONFLICT');
});
