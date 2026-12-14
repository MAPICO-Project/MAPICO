import { readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { failure } from '../lib/errors.js';
import { installFetchTiming, measure } from '../lib/timing.js';

installFetchTiming();

// The bundle contains the same file-based handlers used by the local server.
const apiRoot = new URL('../api/', import.meta.url);
function discover(directory, prefix = []) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = new URL(encodeURIComponent(entry.name), directory);
    if (entry.isDirectory()) return discover(new URL(file.href + '/'), [...prefix, entry.name]);
    if (!entry.name.endsWith('.js')) return [];
    const name = entry.name.slice(0, -3);
    const parts = name === 'index' ? prefix : [...prefix, name];
    return [{ parts, file, dynamic: parts.filter(p => p.startsWith('[')).length }];
  });
}
const routes = discover(apiRoot).sort((a, b) => a.dynamic - b.dynamic);

function match(parts) {
  return routes.find(route => route.parts.length === parts.length &&
    route.parts.every((pattern, i) => pattern.startsWith('[') || pattern === parts[i]));
}

function reject(res, status, code) {
  const result = failure(status, code, randomUUID());
  for (const [key, value] of Object.entries(result.headers)) res.setHeader(key, value);
  return res.status(status).json(result.body);
}

export default async function dispatch(req, res) {
  res.status = status => { res.statusCode = status; return res; };
  res.json = value => { res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify(value)); };
  const url = new URL(req.url, 'http://localhost');
  // Vercel supplies the capture in the rewritten URL. Local HTTP uses the original URL.
  const original = url.pathname.startsWith('/api/');
  const path = original ? url.pathname.slice(5) : url.searchParams.get('__mafico_path');
  if (!path) return reject(res, 404, 'NOT_FOUND');
  url.searchParams.delete('__mafico_path');
  let parts;
  try {
    parts = path.replace(/\/$/, '').split('/').map(part => decodeURIComponent(part));
  } catch {
    return reject(res, 400, 'VALIDATION_ERROR');
  }
  const route = match(parts);
  if (!route) return reject(res, 404, 'NOT_FOUND');
  const query = Object.create(null);
  for (const key of new Set(url.searchParams.keys())) {
    const values = url.searchParams.getAll(key);
    query[key] = values.length === 1 ? values[0] : values;
  }
  route.parts.forEach((pattern, i) => {
    if (pattern.startsWith('[')) query[pattern.slice(1, -1)] = parts[i];
  });
  req.query = query;
  // 경로 형태(ID 제외)로 처리 시간과 바깥 호출 시간을 남긴다(lib/timing.js).
  return measure(route.parts.join('/'), res, () => run(route, req, res));
}

async function run(route, req, res) {
  const handler = await import(route.file);
  // Callbacks authenticate the original byte stream, including whitespace.
  if (handler.config?.api?.bodyParser !== false) {
    const chunks = [];
    const maxBytes = 16 * 1024;
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes <= maxBytes) chunks.push(chunk);
    }
    // Let the route return its standard validation envelope and CORS headers.
    if (bytes) req.body = bytes > maxBytes ? Buffer.alloc(maxBytes + 1) : Buffer.concat(chunks);
  }
  return handler.default(req, res);
}
