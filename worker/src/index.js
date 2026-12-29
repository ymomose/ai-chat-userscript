// AI Chat Overlay — conversation storage Worker.
//
// Keeps each user's conversation transcripts out of the userscript
// manager's storage (which is loaded into every page in full) so the
// userscript can fetch a conversation only when it is opened.
//
//   D1  users            who may use the Worker (token stored as SHA-256)
//       conversations    per-user index: host, title, timestamps, sizes
//       settings         per-user settings, one row per setting
//       artifacts        per-user index of the HTML the AI made in chats
//       shares           artifacts opened up to other users
//       share_users      who a share is for (or who has opened it)
//   R2  u/<user>/c/<conversation>/conv.json      the conversation
//       u/<user>/c/<conversation>/a/<attachment> an attachment body
//       u/<user>/h/<artifact>.html               an artifact's HTML
//
// Users register themselves with the invite code (secret INVITE_CODE) and
// get an access token; every other API route takes `Authorization: Bearer
// <token>` and only ever touches that user's data — except shares, which
// let the users they are for read one artifact, and the list of users'
// names a share is addressed with.
//
// A share's URL, /s/<id>, is a page without any data in it. A browser
// opening a link sends no token, so the page can't show the HTML itself:
// the userscript of the person opening it sees the URL, asks the API for
// the share with that person's token and shows the HTML over the page.
//
// The userscript calls this through GM_xmlhttpRequest, which is not bound
// by CORS, so no CORS headers are sent: a page's own scripts can't call
// the API with a stolen token from the browser.

const VERSION = '1.3.0';
const MAX_CONVERSATION_BYTES = 20 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;
const LIST_LIMIT_DEFAULT = 50;
const LIST_LIMIT_MAX = 200;
const SWEEP_BATCH = 100;
const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const SEEN_EVERY_MS = 3600_000;
const SETTINGS_MAX_BYTES = 4 * 1024 * 1024;
const SETTING_KEY_MAX = 300;
const SETTINGS_BATCH = 50;
const USERS_LIMIT = 500;

class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, headers)
});

const log = (level, fields) => {
  const line = JSON.stringify(Object.assign({ at: new Date().toISOString() }, fields));
  if (level === 'error') console.error(line); else console.log(line);
};

// ---------------------------------------------------------------------------
// Crypto helpers
// ---------------------------------------------------------------------------
const enc = new TextEncoder();

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Constant-time comparison of two strings (hashed first so the length of
// the secret does not leak either).
async function secretEquals(provided, expected) {
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(String(provided))),
    crypto.subtle.digest('SHA-256', enc.encode(String(expected)))
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

// `n` random bytes as URL-safe base64.
function randomId(n) {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const newToken = () => 'aicx_' + randomId(32);

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------
async function readBody(request, max) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) throw new HttpError(413, 'too_large', `本文が大きすぎます (上限 ${max} バイト)`);
  const buf = await request.arrayBuffer();
  if (buf.byteLength > max) throw new HttpError(413, 'too_large', `本文が大きすぎます (上限 ${max} バイト)`);
  return buf;
}

// The request body as something R2 can store, without reading it into
// this Worker when its length is declared (the usual case): R2 takes the
// stream as it comes, so a large body costs neither memory nor CPU time
// here. A body of undeclared length is buffered (bounded by `max`).
async function bodyForR2(request, max) {
  const declared = request.headers.get('content-length');
  const n = declared == null ? NaN : Number(declared);
  if (Number.isFinite(n) && n > max) throw new HttpError(413, 'too_large', `本文が大きすぎます (上限 ${max} バイト)`);
  if (Number.isFinite(n) && n >= 0 && request.body) return { body: request.body, bytes: n };
  const buf = await readBody(request, max);
  return { body: buf, bytes: buf.byteLength };
}

async function readJson(request, max) {
  const buf = await readBody(request, max);
  try {
    return { buf, value: JSON.parse(new TextDecoder().decode(buf)) };
  } catch {
    throw new HttpError(400, 'bad_json', 'JSON を解析できません');
  }
}

const str = (v, max) => (v == null ? null : String(v).slice(0, max));
const int = (v) => (Number.isFinite(Number(v)) ? Math.floor(Number(v)) : null);

function checkId(id, what) {
  if (!ID_RE.test(id || '')) throw new HttpError(400, 'bad_id', `${what}の ID が不正です`);
  return id;
}

const convPrefix = (userId, convId) => `u/${userId}/c/${convId}/`;

// Deletes every R2 object under `prefix` (1000 keys per call).
async function deletePrefix(bucket, prefix) {
  let cursor;
  let n = 0;
  do {
    const page = await bucket.list({ prefix, cursor });
    const keys = page.objects.map((o) => o.key);
    if (keys.length) {
      await bucket.delete(keys);
      n += keys.length;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return n;
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
async function authenticate(request, env, ctx) {
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') || '');
  if (!m) throw new HttpError(401, 'unauthorized', 'アクセストークンがありません');
  const hash = await sha256Hex(m[1]);
  const user = await env.DB.prepare('SELECT id, name, created_at, last_seen_at FROM users WHERE token_hash = ?1')
    .bind(hash).first();
  if (!user) throw new HttpError(401, 'unauthorized', 'アクセストークンが無効です');
  const now = Date.now();
  if (!user.last_seen_at || now - user.last_seen_at > SEEN_EVERY_MS) {
    ctx.waitUntil(env.DB.prepare('UPDATE users SET last_seen_at = ?1 WHERE id = ?2').bind(now, user.id).run()
      .catch((e) => log('error', { message: 'last_seen update failed', error: String(e) })));
  }
  return user;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
async function register(request, env) {
  if (!env.INVITE_CODE) throw new HttpError(503, 'not_configured', '招待コードが設定されていません (wrangler secret put INVITE_CODE)');
  const { value } = await readJson(request, 16 * 1024);
  const invite = value && typeof value.invite === 'string' ? value.invite : '';
  const name = str(value && value.name, 60) || '';
  if (!(await secretEquals(invite, env.INVITE_CODE))) {
    log('info', { message: 'register rejected' });
    throw new HttpError(403, 'bad_invite', '招待コードが違います');
  }
  if (!name.trim()) throw new HttpError(400, 'bad_name', '名前を入力してください');
  const id = crypto.randomUUID();
  const token = newToken();
  await env.DB.prepare('INSERT INTO users (id, name, token_hash, created_at) VALUES (?1, ?2, ?3, ?4)')
    .bind(id, name.trim(), await sha256Hex(token), Date.now()).run();
  log('info', { message: 'user registered', user: id });
  return json({ token, user: { id, name: name.trim() } }, 201);
}

const metaOf = (row) => ({
  id: row.id,
  host: row.host,
  title: row.title || '',
  mode: row.mode || undefined,
  pageUrl: row.page_url || undefined,
  pageTitle: row.page_title || undefined,
  msgCount: row.msg_count || 0,
  bytes: row.bytes || 0,
  createdAt: row.created_at || row.updated_at,
  updatedAt: row.updated_at
});

async function listConversations(url, env, user) {
  const host = url.searchParams.get('host');
  const before = int(url.searchParams.get('before'));
  const limit = Math.max(1, Math.min(LIST_LIMIT_MAX, int(url.searchParams.get('limit')) || LIST_LIMIT_DEFAULT));
  const where = ['user_id = ?1'];
  const args = [user.id];
  if (host) { args.push(host); where.push(`host = ?${args.length}`); }
  if (before) { args.push(before); where.push(`updated_at < ?${args.length}`); }
  args.push(limit + 1);
  const { results } = await env.DB.prepare(
    `SELECT id, host, title, mode, page_url, page_title, msg_count, bytes, created_at, updated_at
       FROM conversations WHERE ${where.join(' AND ')}
      ORDER BY updated_at DESC LIMIT ?${args.length}`
  ).bind(...args).all();
  const more = results.length > limit;
  const items = results.slice(0, limit).map(metaOf);
  return json({ items, next: more ? items[items.length - 1].updatedAt : null });
}

async function getConversation(env, user, convId) {
  const obj = await env.BUCKET.get(convPrefix(user.id, convId) + 'conv.json');
  if (!obj) throw new HttpError(404, 'not_found', '会話が見つかりません');
  return new Response(obj.body, {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}

// The index fields of a conversation being stored. Clients send them in the
// `X-Aicx-Meta` header (URL-encoded JSON) so the body never has to be
// parsed here: a transcript of several MB would take longer to parse than
// the Free plan's CPU time per request allows. Bodies from clients that
// send no header (userscript 3.2.0 and older) are parsed as before.
const META_HEADER = 'x-aicx-meta';
function metaFromHeader(request) {
  const raw = request.headers.get(META_HEADER);
  if (!raw) return null;
  try {
    const m = JSON.parse(decodeURIComponent(raw));
    if (m && typeof m === 'object') return m;
  } catch { /* fall through */ }
  throw new HttpError(400, 'bad_meta', `${META_HEADER} ヘッダーを解析できません`);
}

// Stores a conversation unless the stored one is newer (last writer by
// `updatedAt` wins, so a tab holding a stale copy can't roll it back).
async function putConversation(request, env, user, convId) {
  let c = metaFromHeader(request);
  let body;
  let bytes;
  let msgCount;
  if (c) {
    ({ body, bytes } = await bodyForR2(request, MAX_CONVERSATION_BYTES));
    msgCount = Math.max(0, int(c.msgCount) || 0);
  } else {
    const parsed = await readJson(request, MAX_CONVERSATION_BYTES);
    c = parsed.value;
    body = parsed.buf;
    bytes = parsed.buf.byteLength;
    const msgs = c && Array.isArray(c.messages) ? c.messages : [];
    msgCount = msgs.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && !m._synthetic && !m._tool).length;
  }
  if (!c || typeof c !== 'object' || c.id !== convId) throw new HttpError(400, 'bad_body', '会話の ID が URL と一致しません');
  const host = str(c.host, 255);
  const updatedAt = int(c.updatedAt);
  if (!host || !updatedAt) throw new HttpError(400, 'bad_body', 'host と updatedAt は必須です');
  const cur = await env.DB.prepare('SELECT updated_at FROM conversations WHERE user_id = ?1 AND id = ?2')
    .bind(user.id, convId).first();
  if (cur && cur.updated_at > updatedAt) {
    return json({ error: 'conflict', message: 'サーバーにより新しい会話があります', updatedAt: cur.updated_at }, 409);
  }
  await env.BUCKET.put(convPrefix(user.id, convId) + 'conv.json', body, {
    httpMetadata: { contentType: 'application/json' }
  });
  await env.DB.prepare(
    `INSERT INTO conversations (user_id, id, host, title, mode, page_url, page_title, msg_count, bytes, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
     ON CONFLICT (user_id, id) DO UPDATE SET
       host = excluded.host, title = excluded.title, mode = excluded.mode,
       page_url = excluded.page_url, page_title = excluded.page_title,
       msg_count = excluded.msg_count, bytes = excluded.bytes,
       created_at = COALESCE(conversations.created_at, excluded.created_at),
       updated_at = excluded.updated_at
     WHERE excluded.updated_at >= conversations.updated_at`
  ).bind(
    user.id, convId, host, str(c.title, 300), str(c.mode, 40), str(c.pageUrl, 2000), str(c.pageTitle, 300),
    msgCount, bytes, int(c.createdAt), updatedAt
  ).run();
  return json({ ok: true, updatedAt });
}

async function deleteConversation(env, user, convId) {
  await deletePrefix(env.BUCKET, convPrefix(user.id, convId));
  await env.DB.prepare('DELETE FROM conversations WHERE user_id = ?1 AND id = ?2').bind(user.id, convId).run();
  return json({ ok: true });
}

// Bulk delete: conversations last updated before `updatedBefore` (the
// retention sweep), optionally of one `host` only, except the ids in
// `keep`. One batch per call; `more` says whether to call again.
async function sweep(request, env, user) {
  const { value } = await readJson(request, 64 * 1024);
  const before = int(value && value.updatedBefore);
  if (!before) throw new HttpError(400, 'bad_body', 'updatedBefore は必須です');
  const host = value.host ? str(value.host, 255) : null;
  const keep = new Set(Array.isArray(value.keep) ? value.keep.map(String) : []);
  const args = [user.id, before];
  let sql = 'SELECT id FROM conversations WHERE user_id = ?1 AND updated_at < ?2';
  if (host) { args.push(host); sql += ` AND host = ?${args.length}`; }
  args.push(SWEEP_BATCH + keep.size + 1);
  sql += ` ORDER BY updated_at LIMIT ?${args.length}`;
  const { results } = await env.DB.prepare(sql).bind(...args).all();
  const ids = results.map((r) => r.id).filter((id) => !keep.has(id)).slice(0, SWEEP_BATCH);
  for (const id of ids) await deleteConversation(env, user, id);
  return json({ deleted: ids, more: results.length > SWEEP_BATCH + keep.size });
}

// What the user has stored: totals and per-host counts.
async function stats(env, user) {
  const { results } = await env.DB.prepare(
    'SELECT host, COUNT(*) AS count, SUM(bytes) AS bytes, MAX(updated_at) AS updated_at FROM conversations WHERE user_id = ?1 GROUP BY host ORDER BY updated_at DESC'
  ).bind(user.id).all();
  const hosts = results.map((r) => ({ host: r.host, count: r.count, bytes: r.bytes || 0, updatedAt: r.updated_at }));
  return json({
    conversations: hosts.reduce((n, h) => n + h.count, 0),
    bytes: hosts.reduce((n, h) => n + h.bytes, 0),
    hosts
  });
}

async function putAttachment(request, env, user, convId, attId) {
  const { body, bytes } = await bodyForR2(request, MAX_ATTACHMENT_BYTES);
  await env.BUCKET.put(convPrefix(user.id, convId) + 'a/' + attId, body, {
    httpMetadata: { contentType: request.headers.get('content-type') || 'application/json' }
  });
  return json({ ok: true, bytes });
}

async function getAttachment(env, user, convId, attId) {
  const obj = await env.BUCKET.get(convPrefix(user.id, convId) + 'a/' + attId);
  if (!obj) throw new HttpError(404, 'not_found', '添付ファイルが見つかりません');
  return new Response(obj.body, {
    headers: { 'content-type': obj.httpMetadata && obj.httpMetadata.contentType || 'application/json', 'cache-control': 'no-store' }
  });
}

// ---------------------------------------------------------------------------
// Settings: one row per setting, last writer (by updatedAt) wins per row.
// ---------------------------------------------------------------------------
const settingsOf = (results) => results.map((r) => {
  let value = null;
  try { value = r.value == null ? null : JSON.parse(r.value); } catch { value = null; }
  return { key: r.key, value, updatedAt: r.updated_at };
});

async function getSettings(env, user) {
  const { results } = await env.DB.prepare('SELECT key, value, updated_at FROM settings WHERE user_id = ?1').bind(user.id).all();
  return json({ entries: settingsOf(results) });
}

// Takes { entries: [{ key, value, updatedAt }] }; a row is only replaced by
// an entry at least as new. Answers with every stored setting, so the
// client merges the result in the same round trip.
async function putSettings(request, env, user) {
  const { value } = await readJson(request, SETTINGS_MAX_BYTES);
  const entries = value && Array.isArray(value.entries) ? value.entries : null;
  if (!entries) throw new HttpError(400, 'bad_body', 'entries は必須です');
  const stmts = [];
  for (const e of entries) {
    const key = e && typeof e.key === 'string' ? e.key : '';
    const at = int(e && e.updatedAt);
    if (!key || key.length > SETTING_KEY_MAX || !at) throw new HttpError(400, 'bad_entry', '設定の key / updatedAt が不正です');
    stmts.push(env.DB.prepare(
      `INSERT INTO settings (user_id, key, value, updated_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
       WHERE excluded.updated_at >= settings.updated_at`
    ).bind(user.id, key, e.value === undefined || e.value === null ? null : JSON.stringify(e.value), at));
  }
  for (let i = 0; i < stmts.length; i += SETTINGS_BATCH) await env.DB.batch(stmts.slice(i, i + SETTINGS_BATCH));
  return getSettings(env, user);
}

// ---------------------------------------------------------------------------
// Artifacts: HTML the AI made in a chat
// ---------------------------------------------------------------------------
const artifactKey = (userId, id) => `u/${userId}/h/${id}.html`;

// `limit` and `before` of a list request.
function pageOf(url) {
  return {
    limit: Math.max(1, Math.min(LIST_LIMIT_MAX, int(url.searchParams.get('limit')) || LIST_LIMIT_DEFAULT)),
    before: int(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER
  };
}

// An artifact's HTML, as text: it is only ever read by the userscript, which
// shows it in a sandboxed frame. It must never run as a page of this origin.
async function htmlResponse(env, userId, id) {
  const obj = await env.BUCKET.get(artifactKey(userId, id));
  if (!obj) throw new HttpError(404, 'artifact_not_found', 'HTML が見つかりません');
  return new Response(obj.body, {
    headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' }
  });
}

async function listArtifacts(url, env, user) {
  const { limit, before } = pageOf(url);
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.title, a.host, a.bytes, a.created_at, s.id AS share_id, s.audience,
            (SELECT COUNT(*) FROM share_users su JOIN users u ON u.id = su.user_id WHERE su.share_id = s.id) AS share_count
       FROM artifacts a LEFT JOIN shares s ON s.owner_id = a.user_id AND s.artifact_id = a.id
      WHERE a.user_id = ?1 AND a.created_at < ?2
      ORDER BY a.created_at DESC LIMIT ?3`
  ).bind(user.id, before, limit + 1).all();
  const items = results.slice(0, limit).map((r) => ({
    id: r.id, title: r.title, host: r.host || '', bytes: r.bytes, createdAt: r.created_at,
    share: r.share_id ? { id: r.share_id, audience: r.audience, count: r.audience === 'users' ? r.share_count : undefined } : null
  }));
  return json({ items, next: results.length > limit ? items[items.length - 1].createdAt : null });
}

// The body is the HTML; title, host and createdAt come in the header.
async function putArtifact(request, env, user, id) {
  const m = metaFromHeader(request);
  const createdAt = int(m && m.createdAt);
  if (!m || !createdAt) throw new HttpError(400, 'bad_meta', `${META_HEADER} ヘッダーに createdAt が必要です`);
  const { body, bytes } = await bodyForR2(request, MAX_ARTIFACT_BYTES);
  await env.BUCKET.put(artifactKey(user.id, id), body, { httpMetadata: { contentType: 'text/plain; charset=utf-8' } });
  await env.DB.prepare(
    `INSERT INTO artifacts (user_id, id, title, host, bytes, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT (user_id, id) DO UPDATE SET title = excluded.title, host = excluded.host, bytes = excluded.bytes`
  ).bind(user.id, id, str(m.title, 200) || 'HTML', str(m.host, 255), bytes, createdAt).run();
  return json({ ok: true, bytes });
}

// The index goes first: from then on nobody can open it any more.
async function deleteArtifact(env, user, id) {
  await env.DB.batch([
    ...unshare(env, user, id),
    env.DB.prepare('DELETE FROM artifacts WHERE user_id = ?1 AND id = ?2').bind(user.id, id)
  ]);
  await env.BUCKET.delete(artifactKey(user.id, id));
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// Shares: an artifact opened up to other users of this Worker
// ---------------------------------------------------------------------------
const unshare = (env, user, id) => [
  env.DB.prepare('DELETE FROM share_users WHERE share_id IN (SELECT id FROM shares WHERE owner_id = ?1 AND artifact_id = ?2)').bind(user.id, id),
  env.DB.prepare('DELETE FROM shares WHERE owner_id = ?1 AND artifact_id = ?2').bind(user.id, id)
];

// Whom a share can be addressed to: every other registered user.
async function listUsers(env, user) {
  const { results } = await env.DB.prepare('SELECT id, name, created_at FROM users WHERE id <> ?1 ORDER BY name, created_at LIMIT ?2')
    .bind(user.id, USERS_LIMIT).all();
  return json({ users: results.map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at })) });
}

async function getArtifactShare(env, user, id) {
  const row = await env.DB.prepare(
    `SELECT s.id, s.audience FROM artifacts a LEFT JOIN shares s ON s.owner_id = a.user_id AND s.artifact_id = a.id
      WHERE a.user_id = ?1 AND a.id = ?2`
  ).bind(user.id, id).first();
  if (!row) throw new HttpError(404, 'artifact_not_found', 'HTML が見つかりません');
  if (!row.id) return json({ share: null });
  let users = [];
  if (row.audience === 'users') {
    const { results } = await env.DB.prepare('SELECT u.id FROM share_users su JOIN users u ON u.id = su.user_id WHERE su.share_id = ?1').bind(row.id).all();
    users = results.map((r) => r.id);
  }
  return json({ share: { id: row.id, audience: row.audience, users } });
}

// Takes { audience: 'users', users: [ids] } or { audience: 'all' } and
// replaces whom the artifact was shared with before.
async function putArtifactShare(request, env, user, id) {
  const { value } = await readJson(request, 64 * 1024);
  const audience = value && value.audience;
  if (audience !== 'users' && audience !== 'all') throw new HttpError(400, 'bad_body', 'audience は users か all を指定してください');
  let ids = [];
  if (audience === 'users') {
    const asked = JSON.stringify(Array.isArray(value.users) ? value.users.map(String) : []);
    const { results } = await env.DB.prepare('SELECT id FROM users WHERE id <> ?1 AND id IN (SELECT value FROM json_each(?2))')
      .bind(user.id, asked).all();
    ids = results.map((r) => r.id);
    if (!ids.length) throw new HttpError(400, 'no_users', '共有する相手を選んでください');
  }
  const now = Date.now();
  // Looked up by owner and artifact: when two requests create the share at
  // the same time, both go on with the one that got in first.
  const shareId = '(SELECT id FROM shares WHERE owner_id = ?1 AND artifact_id = ?2)';
  const stmts = [
    env.DB.prepare(
      `INSERT INTO shares (id, owner_id, artifact_id, audience, created_at)
       SELECT ?3, a.user_id, a.id, ?4, ?5 FROM artifacts a WHERE a.user_id = ?1 AND a.id = ?2
       ON CONFLICT (owner_id, artifact_id) DO UPDATE SET audience = excluded.audience`
    ).bind(user.id, id, randomId(16), audience, now)
  ];
  if (audience === 'users') {
    const list = JSON.stringify(ids);
    stmts.push(
      env.DB.prepare(`DELETE FROM share_users WHERE share_id = ${shareId} AND user_id NOT IN (SELECT value FROM json_each(?3))`)
        .bind(user.id, id, list),
      env.DB.prepare(
        `INSERT INTO share_users (share_id, user_id, created_at)
         SELECT s.id, j.value, ?4 FROM shares s, json_each(?3) j WHERE s.owner_id = ?1 AND s.artifact_id = ?2
         ON CONFLICT (share_id, user_id) DO NOTHING`
      ).bind(user.id, id, list, now)
    );
  }
  await env.DB.batch(stmts);
  const res = await getArtifactShare(env, user, id);
  log('info', { message: 'artifact shared', user: user.id, audience, users: ids.length });
  return res;
}

async function deleteArtifactShare(env, user, id) {
  await env.DB.batch(unshare(env, user, id));
  return json({ ok: true });
}

// What others have shared with the user, newest first.
async function listShares(url, env, user) {
  const { limit, before } = pageOf(url);
  const { results } = await env.DB.prepare(
    `SELECT s.id, a.title, a.bytes, o.name AS owner, su.created_at AS shared_at
       FROM share_users su
       JOIN shares s ON s.id = su.share_id
       JOIN artifacts a ON a.user_id = s.owner_id AND a.id = s.artifact_id
       JOIN users o ON o.id = s.owner_id
      WHERE su.user_id = ?1 AND su.hidden = 0 AND su.created_at < ?2
      ORDER BY su.created_at DESC LIMIT ?3`
  ).bind(user.id, before, limit + 1).all();
  const items = results.slice(0, limit).map((r) => ({ id: r.id, title: r.title, bytes: r.bytes, owner: r.owner, sharedAt: r.shared_at }));
  return json({ items, next: results.length > limit ? items[items.length - 1].sharedAt : null });
}

// The share `id` if the user may open it. A share that does not exist and
// one that is not for them give the same answer.
async function findShare(env, user, id) {
  const row = await env.DB.prepare(
    `SELECT s.id, s.owner_id, s.artifact_id, s.audience, a.title, a.bytes, o.name AS owner, su.user_id AS listed
       FROM shares s
       JOIN artifacts a ON a.user_id = s.owner_id AND a.id = s.artifact_id
       JOIN users o ON o.id = s.owner_id
       LEFT JOIN share_users su ON su.share_id = s.id AND su.user_id = ?2
      WHERE s.id = ?1`
  ).bind(id, user.id).first();
  if (!row || !(row.owner_id === user.id || row.audience === 'all' || row.listed)) {
    throw new HttpError(404, 'share_not_found', '共有が見つからないか、あなたには共有されていません');
  }
  return row;
}

async function getShare(env, user, id) {
  const row = await findShare(env, user, id);
  const own = row.owner_id === user.id;
  if (!own) {
    // Opening a share puts it on the user's list (again). A row counts as
    // permission once the share is for chosen users, so a new one is only
    // added if the share is, at this very moment, for everybody.
    await env.DB.batch([
      env.DB.prepare('UPDATE share_users SET hidden = 0 WHERE share_id = ?1 AND user_id = ?2 AND hidden = 1').bind(id, user.id),
      env.DB.prepare(
        `INSERT INTO share_users (share_id, user_id, created_at)
         SELECT s.id, ?2, ?3 FROM shares s WHERE s.id = ?1 AND s.audience = 'all'
         ON CONFLICT (share_id, user_id) DO NOTHING`
      ).bind(id, user.id, Date.now())
    ]);
  }
  return json({ share: { id: row.id, title: row.title, bytes: row.bytes, owner: row.owner, own } });
}

async function getShareContent(env, user, id) {
  const row = await findShare(env, user, id);
  return htmlResponse(env, row.owner_id, row.artifact_id);
}

async function hideShare(env, user, id) {
  await env.DB.prepare('UPDATE share_users SET hidden = 1 WHERE share_id = ?1 AND user_id = ?2').bind(id, user.id).run();
  return json({ ok: true });
}

// The page behind a share's URL: the same for every id, so it does not tell
// whether a share exists. The userscript recognizes it by the URL (and, when
// it is signed in elsewhere or not at all, by the meta tag). No
// Content-Security-Policy: the HTML the userscript shows here would inherit
// it and could no longer load libraries from a CDN.
const SHARE_PAGE = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="aicx-page" content="share">
<title>共有された HTML</title>
<style>
:root { color-scheme: light dark; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 16px/1.7 system-ui, -apple-system, sans-serif; }
main { box-sizing: border-box; max-width: 34em; padding: 24px; }
h1 { font-size: 20px; margin: 0 0 12px; }
</style>
</head>
<body>
<main>
<h1>共有された HTML</h1>
<p>AI Chat Overlay (UserScript) を入れたブラウザでは、このページを開くと HTML が自動で表示されます。</p>
<p>数秒たっても表示されないときは、次の点を確認してください。</p>
<ul>
<li>UserScript マネージャー (Tampermonkey など) と AI Chat Overlay が、このブラウザで有効になっている</li>
<li>AI Chat Overlay が最新版で、設定の「クラウド保存」でこのサーバーにログインしている</li>
</ul>
</main>
</body>
</html>
`;
const sharePage = () => new Response(SHARE_PAGE, {
  headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY'
  }
});

// Deletes the user and everything they stored.
async function deleteMe(env, user) {
  const removed = await deletePrefix(env.BUCKET, `u/${user.id}/`);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM share_users WHERE user_id = ?1 OR share_id IN (SELECT id FROM shares WHERE owner_id = ?1)').bind(user.id),
    env.DB.prepare('DELETE FROM shares WHERE owner_id = ?1').bind(user.id),
    env.DB.prepare('DELETE FROM artifacts WHERE user_id = ?1').bind(user.id),
    env.DB.prepare('DELETE FROM conversations WHERE user_id = ?1').bind(user.id),
    env.DB.prepare('DELETE FROM settings WHERE user_id = ?1').bind(user.id),
    env.DB.prepare('DELETE FROM users WHERE id = ?1').bind(user.id)
  ]);
  log('info', { message: 'user deleted', user: user.id, objects: removed });
  return json({ ok: true });
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const parts = url.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  const method = request.method;
  if (parts[0] === 's' && parts.length === 2 && ID_RE.test(parts[1]) && (method === 'GET' || method === 'HEAD')) return sharePage();
  if (parts[0] !== 'v1') throw new HttpError(404, 'not_found', 'Not found');
  const [, res, id, sub, subId] = parts;

  if (res === 'health' && method === 'GET') return json({ ok: true, version: VERSION });
  if (res === 'register' && method === 'POST') return register(request, env);

  const user = await authenticate(request, env, ctx);
  if (res === 'me') {
    if (method === 'GET' && !id) return json({ user: { id: user.id, name: user.name, createdAt: user.created_at } });
    if (method === 'DELETE' && !id) return deleteMe(env, user);
  }
  if (res === 'stats' && method === 'GET' && !id) return stats(env, user);
  if (res === 'settings' && !id) {
    if (method === 'GET') return getSettings(env, user);
    if (method === 'PUT') return putSettings(request, env, user);
  }
  if (res === 'users' && method === 'GET' && !id) return listUsers(env, user);
  if (res === 'artifacts') {
    if (!id) {
      if (method === 'GET') return listArtifacts(url, env, user);
    } else {
      checkId(id, 'HTML ');
      if (!sub) {
        if (method === 'GET') return htmlResponse(env, user.id, id);
        if (method === 'PUT') return putArtifact(request, env, user, id);
        if (method === 'DELETE') return deleteArtifact(env, user, id);
      } else if (sub === 'share' && !subId) {
        if (method === 'GET') return getArtifactShare(env, user, id);
        if (method === 'PUT') return putArtifactShare(request, env, user, id);
        if (method === 'DELETE') return deleteArtifactShare(env, user, id);
      }
    }
  }
  if (res === 'shares') {
    if (!id) {
      if (method === 'GET') return listShares(url, env, user);
    } else {
      checkId(id, '共有');
      if (!sub) {
        if (method === 'GET') return getShare(env, user, id);
        if (method === 'DELETE') return hideShare(env, user, id);
      } else if (sub === 'content' && !subId && method === 'GET') {
        return getShareContent(env, user, id);
      }
    }
  }
  if (res === 'conversations') {
    if (!id) {
      if (method === 'GET') return listConversations(url, env, user);
    } else if (id === 'sweep' && !sub) {
      if (method === 'POST') return sweep(request, env, user);
    } else {
      checkId(id, '会話');
      if (!sub) {
        if (method === 'GET') return getConversation(env, user, id);
        if (method === 'PUT') return putConversation(request, env, user, id);
        if (method === 'DELETE') return deleteConversation(env, user, id);
      } else if (sub === 'attachments' && subId) {
        checkId(subId, '添付ファイル');
        if (method === 'GET') return getAttachment(env, user, id, subId);
        if (method === 'PUT') return putAttachment(request, env, user, id, subId);
      }
    }
  }
  throw new HttpError(404, 'not_found', 'Not found');
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (e) {
      if (e instanceof HttpError) return json(Object.assign({ error: e.code, message: e.message }, e.extra || {}), e.status);
      // Deployed without the migration that adds the tables it needs.
      if (/no such table/i.test(String(e && e.message))) {
        log('error', { message: 'missing table', error: e.message });
        return json({ error: 'not_migrated', message: 'サーバーのデータベースが古いままです。管理者は npx wrangler d1 migrations apply aicx-storage --remote を実行してください' }, 503);
      }
      log('error', { message: 'unhandled error', error: e instanceof Error ? e.message : String(e), path: new URL(request.url).pathname, method: request.method });
      return json({ error: 'internal', message: 'サーバーでエラーが発生しました' }, 500);
    }
  }
};
