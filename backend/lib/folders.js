import { authenticatedUser } from './profile.js';
import { hasOnlyKeys, readJsonObject } from './json-body.js';
import { failure } from './errors.js';
import { signMediaReads } from './media.js';
import { categorySet } from './taxonomy.js';
import { readSaved } from './outfits.js';
import { savedPostViews } from './post-saves.js';
import { okId, nullableId, invalid, broken, reply, idem, page, cursorFor, at } from './r7-common.js';
const FIELDS = 'id,name,position,version,created_at';
const ENTRY_FIELDS = 'id,folder_id,saved_outfit_id,post_id,added_at';
async function folderRows(auth,id,d) {
 const filters = [['select',FIELDS],['user_id',`eq.${auth.user.id}`],['order','position.asc,id.asc']];
 if (id) filters.push(['id',`eq.${id}`]);
 const result=await auth.client.select('outfit_folders',filters); if(result.error)return result;
 if(!Array.isArray(result.data)||result.data.some(f=>!okId(f.id)||typeof f.name!=='string'||!Number.isInteger(f.version)||!Number.isInteger(f.position)||!at(f.created_at)))return {error:broken(d)};
 if(id&&!result.data.length)return {error:failure(404,'FOLDER_NOT_FOUND',d.requestId)};
 return result;
}
const categories = categorySet();
async function outfitCover(auth, cover, d) {
 const {items, bucket, source} = cover;
 if (bucket !== 'closet-private' || source !== 'auto' || !Array.isArray(items) ||
     items.length < 1 || items.length > 10 || cover.key !== items[0]?.key) return {error:broken(d)};
 let previous = -1;
 for (const item of items) {
  if (!okId(item?.garment_id) || !categories.has(item.category) ||
      !Number.isInteger(item.position) || item.position <= previous || item.position > 9 ||
      typeof item.key !== 'string' || !item.key.startsWith(auth.user.id + '/') ||
      item.key.split('/').some(part => !part || part === '.' || part === '..')) return {error:broken(d)};
  previous = item.position;
 }
 // 한 코디의 옷 사진을 한 번에 서명한다. 읽을 수 없는 사진은 건너뛴다.
 const signed = await signMediaReads(auth.client, bucket, items.map(item => item.key), d);
 if (signed.error) return signed;
 const visible = items.flatMap(({garment_id, category, position, key}) => {
  const image = signed.data.get(key);
  return image ? [{garment_id, category, position, image}] : [];
 });
 return {data: visible.length ? {...visible[0].image, source, items:visible} : null};
}
async function folderView(auth,f,d) {
 const count=await auth.client.rpc('get_my_folder_count',{p_folder_id:f.id});if(count.error)return count;
 if(!Number.isInteger(count.data)||count.data<0)return {error:broken(d)};
 const raw=await auth.client.rpc('get_my_folder_cover',{p_folder_id:f.id});if(raw.error)return raw;
 let cover=null;
 if(raw.data?.post_id) {
  if(!okId(raw.data.post_id))return {error:broken(d)};
  const views=await savedPostViews(auth,[raw.data.post_id],d);if(views.error)return views;
  const post=views.data.get(raw.data.post_id); if(post?.status==='available'&&post.media[0])cover={...post.media[0],source:'auto'};
 } else if(raw.data?.items !== undefined) {
  const result = await outfitCover(auth, raw.data, d);
  if(result.error)return result;
  cover=result.data;
 } else if(raw.data) {
  const c=raw.data;
  if(!['profile-media','closet-private'].includes(c.bucket)||typeof c.key!=='string'||!c.key.startsWith(`${auth.user.id}/`)||!['upload','auto'].includes(c.source))return {error:broken(d)};
  const signed=await signMediaReads(auth.client,c.bucket,[c.key],d);if(signed.error)return signed;
  const img=signed.data.get(c.key);if(img)cover={...img,source:c.source};
 }
 return {data:{id:f.id,name:f.name,position:f.position,version:f.version,created_at:f.created_at,entry_count:count.data,cover}};
}
async function entryViews(auth,rows,d) {
 if(!Array.isArray(rows)||rows.some(r=>!okId(r.id)||!okId(r.folder_id)||!nullableId(r.post_id)||!nullableId(r.saved_outfit_id)||Boolean(r.post_id)===Boolean(r.saved_outfit_id)||!at(r.added_at)))return {error:broken(d)};
 const posts=await savedPostViews(auth,rows.filter(r=>r.post_id).map(r=>r.post_id),d);if(posts.error)return posts;
 const savedIds=rows.filter(r=>r.saved_outfit_id).map(r=>r.saved_outfit_id);let outfits=new Map();
 if(savedIds.length){const saved=await readSaved(auth.client,auth.user.id,[['id',`in.(${savedIds.join(',')})`]],d.requestId);if(saved.error)return saved;outfits=new Map(saved.data.map(o=>[o.id,o]));}
 return {data:rows.flatMap(r=>{const item=r.post_id?posts.data.get(r.post_id):outfits.get(r.saved_outfit_id);return item?[{id:r.id,type:r.post_id?'post':'saved_outfit',added_at:r.added_at,[r.post_id?'post':'saved_outfit']:item}]:[];})};
}
export async function foldersResponse(req,d) {
 const id=req.query?.folderId; if(id!==undefined&&!okId(id))return invalid(d);
 let body={};if(['POST','PATCH'].includes(req.method)){const parsed=readJsonObject(req);if(parsed.error)return failure(400,parsed.error,d.requestId);body=parsed.data;}
 const patch=req.method==='PATCH';
 if(['POST','PATCH'].includes(req.method)){
  const allowed=new Set(patch?['name','cover_upload_id','position','expected_version']:['name','cover_upload_id']);
  if(!hasOnlyKeys(body,allowed)||(!patch&&!Object.hasOwn(body,'name'))||(patch&&(!Number.isInteger(body.expected_version)||body.expected_version<1||Object.keys(body).length<2))||
   ('name'in body&&(typeof body.name!=='string'||[...body.name.trim()].length<1||[...body.name.trim()].length>30||body.name.includes('\0')))||
   ('cover_upload_id'in body&&!nullableId(body.cover_upload_id))||('position'in body&&(!Number.isSafeInteger(body.position)||body.position<0||body.position>2147483647))||(!patch&&!idem(req)))return invalid(d);
 }
 if ('name' in body) body = {...body, name: body.name.trim()};
 const auth=await authenticatedUser(req,d);if(auth.error)return auth.error;
 let target=id;
 if(req.method!=='GET'){
  const write=await auth.client.rpc('write_my_folder',{p_action:patch?'patch':req.method==='POST'?'create':'delete',p_folder_id:id??null,p_entry_id:null,p_body:body,p_key:idem(req)});
  if(write.error)return write.error;if(req.method==='DELETE')return reply(d,null,204);
  target=write.data?.folder_id;if(!okId(target))return broken(d);
 }
 const rows=await folderRows(auth,target,d);if(rows.error)return rows.error;
 const items=[];for(const row of rows.data){const v=await folderView(auth,row,d);if(v.error)return v.error;items.push(v.data);}
 return reply(d,target?items[0]:{items},req.method==='POST'?201:200);
}
export async function folderEntriesResponse(req,d){
 const folderId=req.query?.folderId,entryId=req.query?.entryId;if(!okId(folderId)||(entryId!==undefined&&!okId(entryId)))return invalid(d);
 const parsed=req.method==='GET'?page(req,`folder:${folderId}`,['folderId']):null;if(req.method==='GET'&&!parsed)return invalid(d);
 let body={};if(req.method==='POST'){
  const b=readJsonObject(req);if(b.error)return failure(400,b.error,d.requestId);body=b.data;
  if(!hasOnlyKeys(body,new Set(['post_id','saved_outfit_id']))||Object.keys(body).length!==1||!okId(body.post_id??body.saved_outfit_id))return invalid(d);
 }
 const auth=await authenticatedUser(req,d);if(auth.error)return auth.error;
 const parent=await folderRows(auth,folderId,d);if(parent.error)return parent.error;
 let target=entryId;let created=false;
 if(req.method!=='GET'){
  const write=await auth.client.rpc('write_my_folder',{p_action:req.method==='POST'?'add':'remove',p_folder_id:folderId,p_entry_id:entryId??null,p_body:body,p_key:null});if(write.error)return write.error;
  if(req.method==='DELETE')return reply(d,null,204);target=write.data?.entry_id;created=write.data?.created;if(!okId(target)||typeof created!=='boolean')return broken(d);
 }
 const filters=[['select',ENTRY_FIELDS],['user_id',`eq.${auth.user.id}`],['folder_id',`eq.${folderId}`],['order','added_at.desc,id.desc']];
 if(target)filters.push(['id',`eq.${target}`]);else{filters.push(['limit',String(parsed.limit+1)]);if(parsed.cursor)filters.push(['or',`(added_at.lt."${parsed.cursor.at}",and(added_at.eq."${parsed.cursor.at}",id.lt.${parsed.cursor.id}))`]);}
 const raw=await auth.client.select('outfit_folder_entries',filters);if(raw.error)return raw.error;if(!Array.isArray(raw.data))return broken(d);
 const rows=target?raw.data:raw.data.slice(0,parsed.limit);const views=await entryViews(auth,rows,d);if(views.error)return views.error;
 if(target)return views.data.length===1?reply(d,views.data[0],created?201:200):failure(409,'FOLDER_CONFLICT',d.requestId,true);
 return reply(d,{items:views.data,next_cursor:raw.data.length>parsed.limit?cursorFor(`folder:${folderId}`,rows.at(-1).id,rows.at(-1).added_at):null});
}
