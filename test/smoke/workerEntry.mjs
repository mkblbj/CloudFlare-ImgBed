import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { SqliteD1 } from '../../deploy/server/sqliteD1.js';

// Drive the generated Worker entry with the production loader: real routes,
// middleware, Worker cache path and SQLite-backed D1. Only the Cache API and R2
// are doubles.
const worker = (await import('../../deploy/worker/index.js')).default;

const HOUR = 60 * 60 * 1000;
const entries = new Map();
globalThis.caches = { default: {
    async match(request) { return entries.get(request.url)?.clone(); },
    async put(request, response) { entries.set(request.url, response); },
    async delete(request) { return entries.delete(request.url); },
} };

const sqlite = new SqliteD1(':memory:');
sqlite.exec(await readFile(new URL('../../database/init.sql', import.meta.url), 'utf8'));
const objects = new Map();
const env = {
    img_d1: sqlite,
    img_r2: {
        async get(id) { return objects.has(id) ? { body: new Response(objects.get(id)).body, size: 1, writeHttpMetadata() {} } : null; },
        async delete(id) { objects.delete(id); },
    },
};

async function setFile(id, metadata) {
    await sqlite.prepare('INSERT OR REPLACE INTO files (id, value, metadata) VALUES (?, ?, ?)')
        .bind(id, '', JSON.stringify({ Channel: 'CloudflareR2', FileType: 'image/png', ...metadata })).run();
    objects.set(id, 'x');
}

async function call(path, method = 'GET', headers = {}) {
    const tasks = [];
    const response = await worker.fetch(new Request(`https://img.test${path}`, { method, headers }), env, {
        waitUntil: promise => tasks.push(promise),
    });
    await Promise.all(tasks);
    assert.equal(response.headers.get('X-Project'), 'CloudFlare-ImgBed');
    assert.equal(response.headers.get('X-Powered-By'), 'SanyueQi');
    return response;
}

// Responses outside the route middleware must also carry the project headers.
assert.equal((await call('/missing')).status, 404);
assert.equal((await call('/api/auth/adminLogin')).status, 405);
env.ASSETS = { fetch: async () => new Response('body { color: red; }', {
    headers: { 'Content-Type': 'text/css', 'Cache-Control': 'public, max-age=3600' },
}) };
const asset = await call('/css/app.css');
assert.equal(asset.headers.get('Content-Type'), 'text/css');
assert.equal(asset.headers.get('Cache-Control'), 'public, max-age=3600');
assert.equal(await asset.text(), 'body { color: red; }');
delete env.ASSETS;

// Staff gallery uses the upload session and keeps catalogue data out of public caches.
env.AUTH_CODE = 'test-only-staff-code';
env.BASIC_PASS = 'test-only-admin-password';
env.disable_telemetry = 'true';
const galleryPath = '/api/staff/gallery';
assert.equal((await call(galleryPath)).status, 401);
const { createSession } = await import('../../functions/utils/auth/sessionManager.js');
const { rebuildIndex } = await import('../../functions/utils/indexManager.js');
const staff = await createSession(env, 'user');
const staffHeaders = { Cookie: staff.cookie.split(';')[0] };
const photoKey = '商品/BZ-1/front #1.jpg';
const samples = [
    [photoKey, { FileType: 'application/octet-stream', FileName: 'front #1.jpg', UploadIP: 'private' }],
    ['商品/BZ-1/old.jpg', { FileType: 'image/jpeg', Directory: '商品/BZ-1' }],
    ['商品/BZ-1/parts/nested.jpg', { FileType: 'image/jpeg' }],
    ['商品/BZ-1/blocked.jpg', { FileType: 'image/jpeg', ListType: 'Block' }],
    ['商品/BZ-1/expired.jpg', { FileType: 'image/jpeg', ExpiresAt: Date.now() - HOUR }],
    ['商品/BZ-1/readme.txt', { FileType: 'text/plain' }],
    ['商品/BZ-10/other.png', { FileType: 'image/png' }],
];
for (const [id, metadata] of samples) {
    await setFile(id, { TimeStamp: Date.now(), Directory: id.slice(0, id.lastIndexOf('/') + 1), ...metadata });
}
const jobs = [];
const rebuilt = await rebuildIndex({ env, waitUntil: task => jobs.push(task) });
await Promise.all(jobs);
assert.equal(rebuilt.success, true);
const galleryResponse = await call(galleryPath + '?dir=' + encodeURIComponent('商品/BZ-1/'), 'GET', staffHeaders);
assert.match(galleryResponse.headers.get('Cache-Control'), /no-store/);
const gallery = await galleryResponse.json();
assert.deepEqual(gallery.images, [
    { name: 'front #1.jpg', url: '/file/' + photoKey.split('/').map(encodeURIComponent).join('/') },
    { name: 'old.jpg', url: '/file/' + encodeURIComponent('商品') + '/BZ-1/old.jpg' },
]);
const galleryTree = await (await call(galleryPath + '?tree=1', 'GET', staffHeaders)).json();
assert.deepEqual(galleryTree.children[0].children.map(node => node.path), ['商品/BZ-1/', '商品/BZ-10/']);
assert.equal((await call(galleryPath, 'POST', staffHeaders)).status, 405);
assert.equal((await call('/api/manage/sysConfig/page', 'GET', staffHeaders)).status, 401);
assert.equal((await call('/api/manage/delete/permission-check.png', 'DELETE', staffHeaders)).status, 401);
delete env.AUTH_CODE;
assert.equal((await call(galleryPath, 'GET', staffHeaders)).status, 401);
const adminGallerySession = await createSession(env, 'admin');
const adminGalleryHeaders = { Cookie: adminGallerySession.cookie.split(';')[0] };
assert.equal((await call(galleryPath, 'GET', adminGalleryHeaders)).status, 200);
delete env.BASIC_PASS;
assert.equal((await call(galleryPath, 'GET', adminGalleryHeaders)).status, 403);

// Permanent file: cached publicly, then given an expiry, then due
await setFile('photo.png', {});
assert.equal((await call('/file/photo.png')).headers.get('Cache-Control'), 'public, max-age=2592000');
assert.equal(entries.size, 1);
// Model a response cached before project headers were introduced.
const cached = entries.get('https://img.test/file/photo.png');
cached.headers.delete('X-Project');
cached.headers.set('X-Powered-By', 'upstream');
assert.equal(await (await call('/file/photo.png')).text(), 'x');
const head = await call('/file/photo.png', 'HEAD');
assert.equal(head.status, 200);
assert.equal(head.body, null);
assert.equal(cached.headers.has('X-Project'), false, 'do not mutate the stored cache entry');

await setFile('photo.png', { ExpiresAt: Date.now() + 7 * 24 * HOUR });
const limited = await call('/file/photo.png');
assert.equal(limited.status, 200);
assert.equal(limited.headers.get('Cache-Control'), 'private, max-age=3600');
assert.equal(entries.size, 0, 'stale public entry must be dropped');
const etag = limited.headers.get('ETag');
assert.equal((await call('/file/photo.png', 'GET', { 'If-None-Match': etag })).status, 304);

await setFile('photo.png', { ExpiresAt: Date.now() - 1 });
for (const method of ['GET', 'HEAD']) {
    assert.equal((await call('/file/photo.png', method)).status, 404, method);
}

// Some clients percent-encode a copied image URL a second time.
const name = '深蓝天幕下的星舰与发射塔 01.jpg';
const storedId = 'musk/iPhone/' + name;
const escapedName = encodeURIComponent(name);
const copiedPath = '/file/musk/iPhone/' + encodeURIComponent(escapedName);
await setFile(storedId, { FileType: 'image/jpeg' });
const copied = await call(copiedPath);
assert.equal(copied.status, 200);
assert.equal(await copied.text(), 'x');
assert.equal(copied.headers.get('Location'), null);
assert.match(copied.headers.get('Cache-Control'), /no-store/);
assert.equal((await call(copiedPath, 'HEAD')).status, 200);
await setFile(storedId, { ExpiresAt: Date.now() - HOUR });
assert.equal((await call(copiedPath)).status, 404);

// An actual file whose name contains percent escapes always takes precedence.
const literalId = 'musk/iPhone/' + escapedName;
await setFile(literalId, {});
objects.set(literalId, 'literal');
assert.equal(await (await call(copiedPath)).text(), 'literal');

// Scheduled cleanup removes files past the grace period
await setFile('old.png', { ExpiresAt: Date.now() - HOUR });
const tasks = [];
await worker.scheduled({}, env, { waitUntil: promise => tasks.push(promise) });
await Promise.all(tasks);
assert.equal(objects.has('old.png'), false);
assert.equal(await sqlite.prepare('SELECT id FROM files WHERE id = ?').bind('old.png').first(), null);

console.log('Worker entry passed: response headers, cache check, ETag revalidation and scheduled cleanup');
