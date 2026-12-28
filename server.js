import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(__dirname, 'dist');
const PORT = Number.parseInt(process.env.PORT || '8080', 10);
const IS_CLOUD_RUN = Boolean(process.env.K_SERVICE);
const HOST = IS_CLOUD_RUN ? '0.0.0.0' : '127.0.0.1';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.webp', '.png']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.m4v', '.webm']);

function isMediaFile(filename) {
  const ext = path.extname(filename).toLowerCase();
  return PHOTO_EXTS.has(ext) || VIDEO_EXTS.has(ext);
}

function getMediaKind(filename) {
  const ext = path.extname(filename).toLowerCase();
  return VIDEO_EXTS.has(ext) ? 'video' : 'photo';
}

function extractDateFromFile(filename, mtimeMs) {
  const m = filename.match(/(?:^|[^0-9])(20\d{2})(\d{2})(\d{2})(?:[^0-9]|$)/);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (year >= 2015 && year <= 2035 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${m[1]}-${m[2]}-${m[3]}`;
    }
  }
  return new Date(mtimeMs).toISOString().slice(0, 10);
}

function extractSortTimeKey(filename, mtimeMs) {
  const m = filename.match(/(?:^|[^0-9])(20\d{2})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})(\d{1,3})?/);
  if (m) {
    const ms = (m[7] ?? '000').padEnd(3, '0').slice(0, 3);
    const parsed = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${ms}Z`);
    if (Number.isFinite(parsed)) return parsed;
  }
  return mtimeMs;
}

async function resolveLocalMediaDir() {
  if (IS_CLOUD_RUN) return null;

  const home = os.homedir();
  const candidates = [
    process.env.PEAKPAN_MEDIA_DIR,
    path.join(home, 'storage', 'dcim', 'Camera'),
    path.join(home, 'storage', 'shared', 'DCIM', 'Camera'),
    '/sdcard/DCIM/Camera',
    '/storage/emulated/0/DCIM/Camera',
    path.join(home, 'storage', 'dcim'),
  ].filter(Boolean);

  for (const dir of candidates) {
    try {
      const resolved = await fs.realpath(dir);
      const st = await fs.stat(resolved);
      if (st.isDirectory()) return resolved;
    } catch {
      // candidate not present or not accessible
    }
  }
  return null;
}

function isTermuxEnv() {
  return Boolean(
    process.env.TERMUX_VERSION ||
      (process.env.PREFIX && process.env.PREFIX.includes('com.termux'))
  );
}

async function scanLocalMedia(mediaDir) {
  const collected = [];

  async function scanFolder(absDir, relPrefix, depth) {
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const absPath = path.join(absDir, entry.name);
      const relName = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        // Scan at most 1 subfolder level (e.g. DCIM/Camera/GranCanaria)
        if (depth < 1 && !entry.name.toLowerCase().includes('thumbnail')) {
          await scanFolder(absPath, relName, depth + 1);
        }
        continue;
      }

      if (!entry.isFile() || !isMediaFile(entry.name)) continue;

      try {
        const st = await fs.stat(absPath);
        if (st.size <= 0) continue;
        const date = extractDateFromFile(entry.name, st.mtimeMs);
        collected.push({
          name: relName,
          displayName: entry.name,
          kind: getMediaKind(entry.name),
          size: st.size,
          mtimeMs: Math.round(st.mtimeMs),
          date,
        });
      } catch {
        // skip unreadable file
      }
    }
  }

  await scanFolder(mediaDir, '', 0);

  // Group by date descending, sorted chronologically within each day
  const byDate = new Map();
  for (const item of collected) {
    let arr = byDate.get(item.date);
    if (!arr) {
      arr = [];
      byDate.set(item.date, arr);
    }
    arr.push(item);
  }

  const groups = Array.from(byDate.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .slice(0, 30)
    .map(([date, files]) => {
      files.sort((a, b) => {
        const ta = extractSortTimeKey(a.displayName, a.mtimeMs);
        const tb = extractSortTimeKey(b.displayName, b.mtimeMs);
        if (ta !== tb) return ta - tb;
        return a.displayName.localeCompare(b.displayName);
      });
      const trimmed = files.slice(0, 250);
      let photos = 0;
      let videos = 0;
      for (const f of trimmed) {
        if (f.kind === 'video') videos++;
        else photos++;
      }
      return {
        date,
        count: trimmed.length,
        photos,
        videos,
        files: trimmed,
      };
    });

  return {
    totalFiles: collected.length,
    groups,
  };
}

async function handleLocalMediaIndex(res) {
  const mediaDir = await resolveLocalMediaDir();
  if (!mediaDir) {
    const body = JSON.stringify({
      available: false,
      needsTermuxSetup: isTermuxEnv(),
      dir: null,
      totalFiles: 0,
      groups: [],
    });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(body);
    return;
  }

  const { totalFiles, groups } = await scanLocalMedia(mediaDir);
  const body = JSON.stringify({
    available: true,
    needsTermuxSetup: false,
    dir: mediaDir,
    totalFiles,
    groups,
  });
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function handleLocalMediaFile(req, res, reqUrl) {
  const mediaDir = await resolveLocalMediaDir();
  if (!mediaDir) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Local media folder unavailable');
    return;
  }

  const relParam = reqUrl.searchParams.get('name');
  if (!relParam || relParam.includes('\0')) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Missing file name');
    return;
  }

  const candidate = path.resolve(mediaDir, relParam);
  const prefix = mediaDir.endsWith(path.sep) ? mediaDir : `${mediaDir}${path.sep}`;
  if (!candidate.startsWith(prefix) || !isMediaFile(candidate)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  let realTarget;
  let st;
  try {
    realTarget = await fs.realpath(candidate);
    if (!realTarget.startsWith(prefix)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    st = await fs.stat(realTarget);
    if (!st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('File Not Found');
    return;
  }

  const ext = path.extname(realTarget).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const total = st.size;
  const rangeHeader = req.headers.range;

  if (req.method === 'HEAD') {
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=300',
    });
    res.end();
    return;
  }

  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!m) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }

    let start;
    let end;
    if (m[1] === '' && m[2] !== '') {
      // Suffix byte range: bytes=-524288
      const suffix = Number.parseInt(m[2], 10);
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = m[1] === '' ? 0 : Number.parseInt(m[1], 10);
      end = m[2] === '' ? total - 1 : Math.min(total - 1, Number.parseInt(m[2], 10));
    }

    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }

    const chunkLen = end - start + 1;
    res.writeHead(206, {
      'Content-Type': contentType,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': chunkLen,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=300',
    });
    createReadStream(realTarget, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': total,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=300',
  });
  createReadStream(realTarget).pipe(res);
}

/**
 * Extracts the small (~10-25KB) embedded EXIF IFD1 JPEG thumbnail from the first
 * 128KB of a JPEG file so 40+ Pixel photos render instantaneously in the grid.
 */
function extractEmbeddedJpegThumbnail(buf) {
  if (buf.length < 16 || buf.readUInt16BE(0) !== 0xffd8) return null;

  let offset = 2;
  let tiffStart = -1;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) break;
    const marker = buf[offset + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const segLen = buf.readUInt16BE(offset + 2);
    if (segLen < 2 || offset + 2 + segLen > buf.length) break;
    if (
      marker === 0xe1 &&
      segLen >= 10 &&
      buf.toString('ascii', offset + 4, offset + 10) === 'Exif\0\0'
    ) {
      tiffStart = offset + 10;
      break;
    }
    offset += 2 + segLen;
  }

  if (tiffStart < 0 || tiffStart + 8 > buf.length) return null;
  const bo = buf.readUInt16BE(tiffStart);
  const le = bo === 0x4949;
  if (!le && bo !== 0x4d4d) return null;

  const u16 = (off) => (le ? buf.readUInt16LE(off) : buf.readUInt16BE(off));
  const u32 = (off) => (le ? buf.readUInt32LE(off) : buf.readUInt32BE(off));

  const ifd0Rel = u32(tiffStart + 4);
  const ifd0 = tiffStart + ifd0Rel;
  if (ifd0 + 2 > buf.length) return null;
  const n0 = u16(ifd0);
  const nextIfdPtr = ifd0 + 2 + n0 * 12;
  if (nextIfdPtr + 4 > buf.length) return null;

  const ifd1Rel = u32(nextIfdPtr);
  if (!ifd1Rel) return null;
  const ifd1 = tiffStart + ifd1Rel;
  if (ifd1 + 2 > buf.length) return null;
  const n1 = u16(ifd1);

  let thumbOff = 0;
  let thumbLen = 0;
  for (let i = 0; i < n1; i++) {
    const ent = ifd1 + 2 + i * 12;
    if (ent + 12 > buf.length) break;
    const tag = u16(ent);
    if (tag === 0x0201) thumbOff = u32(ent + 8);
    else if (tag === 0x0202) thumbLen = u32(ent + 8);
  }

  if (!thumbOff || !thumbLen || thumbLen < 256) return null;
  const absStart = tiffStart + thumbOff;
  const absEnd = absStart + thumbLen;
  if (absStart < 0 || absEnd > buf.length) return null;
  if (buf[absStart] !== 0xff || buf[absStart + 1] !== 0xd8) return null;

  return buf.subarray(absStart, absEnd);
}

async function handleLocalMediaThumb(req, res, reqUrl) {
  const mediaDir = await resolveLocalMediaDir();
  if (!mediaDir) {
    res.writeHead(404);
    res.end();
    return;
  }

  const relParam = reqUrl.searchParams.get('name');
  if (!relParam || relParam.includes('\0')) {
    res.writeHead(400);
    res.end();
    return;
  }

  const candidate = path.resolve(mediaDir, relParam);
  const prefix = mediaDir.endsWith(path.sep) ? mediaDir : `${mediaDir}${path.sep}`;
  if (!candidate.startsWith(prefix) || !isMediaFile(candidate)) {
    res.writeHead(403);
    res.end();
    return;
  }

  let realTarget;
  try {
    realTarget = await fs.realpath(candidate);
    if (!realTarget.startsWith(prefix)) {
      res.writeHead(403);
      res.end();
      return;
    }
  } catch {
    res.writeHead(404);
    res.end();
    return;
  }

  const ext = path.extname(realTarget).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') {
    let fh;
    try {
      fh = await fs.open(realTarget, 'r');
      const head = Buffer.alloc(131072);
      const { bytesRead } = await fh.read(head, 0, head.length, 0);
      const thumb = extractEmbeddedJpegThumbnail(head.subarray(0, bytesRead));
      if (thumb) {
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': thumb.byteLength,
          'Cache-Control': 'private, max-age=86400',
        });
        res.end(thumb);
        return;
      }
    } catch {
      // fall through to streaming full image
    } finally {
      if (fh) await fh.close().catch(() => {});
    }
  }

  // Fallback for PNG/WebP or JPEGs without embedded EXIF thumbnail
  await handleLocalMediaFile(req, res, reqUrl);
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', `http://localhost:${PORT}`);

    if (!IS_CLOUD_RUN && reqUrl.pathname === '/api/local-media') {
      await handleLocalMediaIndex(res);
      return;
    }

    if (!IS_CLOUD_RUN && reqUrl.pathname === '/api/local-media/thumb') {
      await handleLocalMediaThumb(req, res, reqUrl);
      return;
    }

    if (!IS_CLOUD_RUN && reqUrl.pathname === '/api/local-media/file') {
      await handleLocalMediaFile(req, res, reqUrl);
      return;
    }

    const safePath = path.normalize(decodeURIComponent(reqUrl.pathname)).replace(/^(\.\.[/\\])+/, '');
    let filePath = path.join(DIST_DIR, safePath === '/' ? 'index.html' : safePath);

    let stat = await fs.stat(filePath).catch(() => null);
    if (!stat || stat.isDirectory()) {
      if (safePath.startsWith('/assets/')) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Asset Not Found');
        return;
      }
      filePath = path.join(DIST_DIR, 'index.html');
      stat = await fs.stat(filePath);
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const isHashedAsset = filePath.includes(`${path.sep}assets${path.sep}`);

    const data = await fs.readFile(filePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': data.byteLength,
      'Cache-Control': isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(data);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Internal Server Error');
    console.error('Request error:', err);
  }
});

server.listen(PORT, HOST, async () => {
  const mediaDir = await resolveLocalMediaDir();
  console.log(`PeakPan server listening at http://localhost:${PORT}`);
  if (mediaDir) {
    console.log(`Local camera folder ready: ${mediaDir}`);
  } else if (isTermuxEnv()) {
    console.log('Tip: Run "termux-setup-storage" once so PeakPan can read DCIM/Camera with raw GPS & compass.');
  }
});
