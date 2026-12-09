import { validateSession } from '../../utils/auth/sessionManager.js';
import { fetchSecurityConfig } from '../../utils/sysConfig.js';
import { readIndex, buildTree } from '../../utils/indexManager.js';
import { isExpired } from '../../utils/fileExpiryHelpers.js';
import { resolveFileType } from '../../utils/mimeTypes.js';

const PAGE_SIZE = 80;
const headers = { 'Cache-Control': 'private, no-store', 'Vary': 'Cookie' };
const byName = new Intl.Collator('zh-CN', { numeric: true });

function folderOf({ id, metadata }) {
    const path = metadata.Directory || id.slice(0, Math.max(0, id.lastIndexOf('/')));
    return path.replace(/^\/+|\/+$/g, '');
}

export async function onRequestGet(context) {
    const { env, request } = context;
    const security = await fetchSecurityConfig(env, { throwOnError: true });
    const needsCode = !!security.auth.user.authCode;
    const needsPassword = !!security.auth.admin.adminPassword;
    // The upstream login endpoint also issues sessions on passwordless sites.
    // Only sessions for a configured credential may enter the internal gallery.
    if (!needsCode && !needsPassword) {
        return Response.json({ error: 'Gallery requires authentication to be configured' }, { status: 403, headers });
    }
    const allowed = (needsCode && (await validateSession(env, request, 'user')).valid)
        || (needsPassword && (await validateSession(env, request, 'admin')).valid);
    if (!allowed) return Response.json({ error: 'Login required' }, { status: 401, headers });

    const params = new URL(request.url).searchParams;
    const tree = params.get('tree') === '1';
    const start = Number(params.get('start') || 0);
    if (!Number.isSafeInteger(start) || start < 0) {
        return Response.json({ error: 'Invalid offset' }, { status: 400, headers });
    }
    const directory = (params.get('dir') || '').replace(/^\/+|\/+$/g, '');
    const result = await readIndex(context, {
        directory: tree ? '' : directory,
        includeSubdirFiles: true,
        accessStatus: 'normal',
        listType: security.access.whiteListMode ? ['White'] : [],
        count: -1,
    });
    if (!result.success) return Response.json({ error: 'Gallery unavailable' }, { status: 503, headers });

    const photos = result.files.filter(file => {
        const { metadata } = file;
        return (tree || folderOf(file) === directory)
            && !isExpired(metadata)
            && resolveFileType(metadata.FileName || file.id, metadata.FileType).startsWith('image/');
    });
    if (tree) {
        const paths = new Set(photos.map(folderOf));
        return Response.json(buildTree([...paths]), { headers });
    }

    const nameOf = file => file.metadata.FileName?.split('/').pop() || file.id.split('/').pop();
    photos.sort((a, b) => byName.compare(nameOf(a), nameOf(b)) || byName.compare(a.id, b.id));
    const images = photos.slice(start, start + PAGE_SIZE).map(file => ({
        name: nameOf(file),
        url: '/file/' + file.id.split('/').map(encodeURIComponent).join('/'),
    }));
    return Response.json({ images, total: photos.length }, { headers });
}
