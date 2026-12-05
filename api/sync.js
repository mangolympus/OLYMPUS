// api/sync.js
// Reads and writes files in the same shared Drive folder the app has always used — just
// through the service account instead of whichever person's personal Google session was
// active. Folder ID copied directly from the existing client-side sync code
// (SHARED_DRIVE_FOLDER_ID in index.html) so this targets the exact same folder, not a new one.
//
// Handles three different files by name, not just the main one — the frontend also keeps
// chat photos and an archive in two separate files in this same folder (see
// PHOTOS_FILE_NAME/ARCHIVE_FILE_NAME in index.html), both read/written through this same
// endpoint via the ?file= query param (GET) or file body field (POST). Defaults to the main
// data file when omitted, so the primary sync call site doesn't need to specify anything.
//
// *** REWRITTEN to drop the `googleapis` npm package ***
// This was the ONLY api/*.js file in this project importing it, and it was the direct cause
// of persistent "Sync timed out" errors: `googleapis` is a huge meta-package, and parsing it
// on a cold Vercel function start can eat several seconds on its own (Vercel's own guidance:
// "large dependencies... parsing and evaluating JavaScript code can take 3-5 seconds or
// longer" — vercel.com/guides/how-can-i-improve-serverless-function-lambda-cold-start-
// performance-on-vercel). check-reminders.js already proved raw REST calls + a hand-signed
// service-account JWT talk to Drive just fine without it, so that's the pattern here too —
// same external behavior (request/response shapes below are byte-for-byte unchanged, so
// nothing on the client needs to know this changed), just a much lighter dependency footprint.
//
// The token-verification logic below is intentionally duplicated from api/auth.js rather
// than imported from a shared api/_lib/session.js file — an earlier version shared it via
// that file, but Vercel's deployment bundle wasn't picking it up (ERR_MODULE_NOT_FOUND at
// runtime despite the file existing in the repo). Duplicating ~25 lines across two small
// functions is a reasonable trade to sidestep that entire class of deploy issue. If either
// file's session logic ever needs to change, remember to update both copies.
//
// Required env vars (already present if the Vercel dashboard already lists them — this app
// likely already had these for another purpose):
//   GOOGLE_SERVICE_ACCOUNT_EMAIL
//   GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY
//   SESSION_SECRET   — same value as api/auth.js uses to sign tokens; this file only verifies.
//
// One-time manual setup step, separate from env vars: the service account is its own distinct
// Google identity, so it needs to be individually invited to the Drive folder — open the
// "Olympus CA Tracker" folder in Drive → Share → paste GOOGLE_SERVICE_ACCOUNT_EMAIL's address
// → Editor. Skipping this means every request below fails with a 404/403 from Drive, not
// because the code is wrong but because the service account genuinely can't see the folder yet.
//
// No third-party Drive package needed — just built-in fetch and crypto.
//
// *** v130: FEWER GOOGLE ROUND TRIPS PER REQUEST ***
// Every request used to do three Google calls one after another: (1) exchange the service-account JWT for an access token,
// (2) list the folder to find the file's id, (3) download / upload the file. The app does two requests per save (a read to merge,
// then the write) and one before it can draw the first screen, so a save cost six sequential Google calls. Now, on a warm function
// instance: the access token is reused until it is about to expire (it is valid for an hour), the file id is remembered per file name
// (re-looked-up every 10 minutes, and straight away if Drive says it is gone), and a read fetches the file's modifiedTime and its
// content at the same time. That is ONE Google call for a read and one for a write. A cold start still pays the full price once.
// Response shapes are unchanged; POST additionally returns modifiedTime.
//
// *** v131: LESS DATA ON THE WIRE ***
//  * GET ?since=<modifiedTime>: when the file has not changed since that moment the answer is { unchanged:true, modifiedTime } and the (large)
//    content is never sent -- polls, post-save checks and re-opens become one tiny call. A client that does not send `since` gets the old answer.
//  * POST may send { file, payloadGz: <base64 of gzip(JSON)> } instead of { file, payload }: the whole shared file used to be uploaded as plain text on
//    every save, which on a mobile uplink is most of the time a save takes. Both forms are accepted.
//
// *** v144: PRIVATE MONEY FILES ***
// Each person's Money (transactions, invoices, balances) lives in its OWN file, olympus-money-<profile>.json, and this endpoint
// only ever serves / accepts that file to the profile it belongs to -- a token for the other profile gets 403, whatever it asks for.
// Money is no longer part of the shared olympus-data.json that both phones download:
//   * GET of the main file strips the `money` key for everyone except Umang (his copy is only there so his phone can move the OLD
//     in-file Money into his own file once -- after that the key is gone from the file);
//   * POST of the main file from Chetna can neither write nor remove it: whatever Money the file currently holds is carried over untouched.
// File names are compared case-insensitively on purpose -- Drive's `name =` search ignores case, so `OLYMPUS-MONEY-UMANG.JSON` would
// otherwise reach the very same file.
//
// Auth: every request needs `Authorization: Bearer <token>` from a prior /api/auth call.
// GET  /api/sync?file=<name>  → 200 { data: <JSON, or null if the file doesn't exist yet>, modifiedTime }
// POST /api/sync              → body { file?: <name>, payload: <JSON to save> }; 200 { ok: true }
//   (file defaults to the main data file on both GET and POST when omitted)

import { createHmac, timingSafeEqual, createSign } from 'crypto';
import { gunzipSync } from 'zlib';

const FOLDER_ID = '1Wr2t2KJUw5vEi0Vbi2290m09kacBdM0s';
const DEFAULT_FILE_NAME = 'olympus-data.json';

function sign(payload) {
  return createHmac('sha256', process.env.SESSION_SECRET).update(payload).digest('hex');
}

function safeEqual(a, b) {
  const bufA = Buffer.from(a || '', 'utf8');
  const bufB = Buffer.from(b || '', 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

// Returns 'umang' | 'chetna' if the token is validly signed and unexpired, otherwise null —
// the entire access-control boundary for this endpoint. Every failure mode (bad format, bad
// signature, expired, unrecognized profile) returns the same null rather than a specific
// reason, so a caller probing the endpoint can't learn which part failed.
function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encodedPayload, signature] = parts;
  let payload;
  try {
    payload = Buffer.from(encodedPayload, 'base64url').toString('utf8');
  } catch (e) {
    return null;
  }
  if (!safeEqual(signature, sign(payload))) return null;
  const [profile, expiresAtStr] = payload.split('.');
  const expiresAt = Number(expiresAtStr);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) return null;
  if (profile !== 'umang' && profile !== 'chetna') return null;
  return profile;
}

// ── Service-account auth + raw Drive REST calls (same pattern as check-reminders.js) ──────
function base64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(JSON.stringify(input));
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

let _tokenCache = { token: null, expiresAt: 0 };
async function getServiceAccountAccessToken() {
  if (_tokenCache.token && Date.now() < _tokenCache.expiresAt - 5 * 60 * 1000) return _tokenCache.token;
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  // Vercel env vars are single-line — the PEM key's real newlines get stored as the literal
  // two characters "\n", which need converting back before the key will parse.
  const rawKey = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY || '';
  const privateKey = rawKey.includes('\\n') ? rawKey.replace(/\\n/g, '\n') : rawKey;
  if (!email || !privateKey) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY not set correctly');
  }
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url({
    iss: email,
    scope: 'https://www.googleapis.com/auth/drive',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })}`;
  const signature = createSign('RSA-SHA256')
    .update(unsigned)
    .sign(privateKey)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const jwt = `${unsigned}.${signature}`;

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  if (!resp.ok) throw new Error(`Google token exchange failed: ${resp.status} ${await resp.text()}`);
  const tokenJson = await resp.json();
  _tokenCache = { token: tokenJson.access_token, expiresAt: Date.now() + (Number(tokenJson.expires_in) || 3600) * 1000 };
  return tokenJson.access_token;
}

// Runs fn(accessToken); if Google rejects a REUSED token (revoked / clock skew), drops it and tries once more with a fresh one.
async function withDriveToken(fn) {
  const first = await getServiceAccountAccessToken();
  try {
    return await fn(first);
  } catch (err) {
    if (err && err.status === 401) {
      _tokenCache = { token: null, expiresAt: 0 };
      return await fn(await getServiceAccountAccessToken());
    }
    throw err;
  }
}

function driveError(message, status) {
  const e = new Error(message);
  e.status = status;
  return e;
}

async function findFile(accessToken, fileName) {
  const q = encodeURIComponent(`name='${fileName}' and '${FOLDER_ID}' in parents and trashed=false`);
  // orderBy is the important part here, not just a nicety: if a same-named file was ever
  // accidentally duplicated (e.g. two POSTs racing to create it the very first time, before
  // either had seen the other exist), Drive's list order for otherwise-tied files isn't
  // guaranteed to put the newest one first. Without this, findFile() could nondeterministically
  // return whichever copy Drive feels like on a given call — meaning reads AND writes silently
  // flip between the two files from request to request, which looks exactly like "data
  // randomly reverts, unrelated to anything I tapped." Sorting newest-first means every call
  // consistently resolves to the most-recently-written copy even if a duplicate exists.
  const resp = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=${encodeURIComponent('files(id,name,modifiedTime)')}&orderBy=modifiedTime%20desc`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!resp.ok) throw driveError(`Drive search failed: ${resp.status} ${await resp.text()}`, resp.status);
  const { files } = await resp.json();
  if (files && files.length > 1) {
    // Not fatal — we still proceed with the newest one — but worth surfacing loudly, since
    // this means a duplicate exists and should be cleaned up by hand in Drive (the extra
    // file is dead weight that can only cause confusion, never gets read once this sorting
    // is in place, but isn't automatically deleted here to avoid destroying data on a guess).
    console.warn(`Found ${files.length} files named '${fileName}' in the shared folder — using the most recently modified one (${files[0].modifiedTime}). Consider deleting the older duplicate(s) manually.`);
  }
  return (files && files[0]) || null;
}

async function readFileContent(accessToken, fileId) {
  const resp = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!resp.ok) throw driveError(`Drive download failed: ${resp.status} ${await resp.text()}`, resp.status);
  return resp.text();
}

async function updateFileContent(accessToken, fileId, jsonString) {
  const resp = await fetch(
    `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media&fields=id,modifiedTime`,
    {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: jsonString,
    }
  );
  if (!resp.ok) throw driveError(`Drive write failed: ${resp.status} ${await resp.text()}`, resp.status);
  return resp.json().catch(() => ({}));
}

// Only reachable the first time a file (main data / photos / archive) is ever written — needs
// a multipart body since, unlike an update, a brand-new file has to set its name and parent
// folder (metadata) AND its content in the same request.
async function createFile(accessToken, fileName, jsonString) {
  const boundary = `olympus-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const metadata = JSON.stringify({ name: fileName, parents: [FOLDER_ID] });
  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json\r\n\r\n${jsonString}\r\n` +
    `--${boundary}--`;
  const resp = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });
  if (!resp.ok) throw driveError(`Drive create failed: ${resp.status} ${await resp.text()}`, resp.status);
  return resp.json().catch(() => ({}));
}

// ── file-id memory + combined read ────────────────────────────────────────────────────────
const FILE_ID_TTL_MS = 10 * 60 * 1000;
const _fileIdCache = new Map(); // fileName -> { id, at }
function rememberFileId(fileName, id) { if (id) _fileIdCache.set(fileName, { id, at: Date.now() }); }
function forgetFileId(fileName) { _fileIdCache.delete(fileName); }
async function resolveFile(accessToken, fileName) {
  const hit = _fileIdCache.get(fileName);
  if (hit && Date.now() - hit.at < FILE_ID_TTL_MS) return { id: hit.id, cached: true };
  const found = await findFile(accessToken, fileName);
  if (found) rememberFileId(fileName, found.id);
  return found ? { id: found.id, modifiedTime: found.modifiedTime, cached: false } : null;
}
// Content and modifiedTime in parallel (one round trip instead of two in a row). Both requests are started before either is awaited,
// and Promise.all attaches handlers to both, so a failure of the one that is not awaited first can never become an unhandled rejection.
async function fetchModifiedTime(accessToken, fileId) {
  const metaResp = await fetch(
    `https://www.googleapis.com/drive/v3/files/${fileId}?fields=modifiedTime`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!metaResp.ok) throw driveError(`Drive metadata failed: ${metaResp.status} ${await metaResp.text()}`, metaResp.status);
  return (await metaResp.json()).modifiedTime || null;
}
async function readFileWithMeta(accessToken, file) {
  const contentPromise = readFileContent(accessToken, file.id);
  const metaPromise = file.modifiedTime !== undefined ? Promise.resolve(file.modifiedTime) : fetchModifiedTime(accessToken, file.id);
  const [raw, modifiedTime] = await Promise.all([contentPromise, metaPromise]);
  return { raw, modifiedTime };
}

// Only letters, digits, dots, hyphens, underscores — every filename this endpoint actually
// uses (olympus-data.json, olympus-chat-photos.json, olympus-archive.json) fits this, and it
// keeps an arbitrary ?file= value from being usable to inject anything into the Drive query
// string built above.
function isValidFileName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(name);
}

// v144: who may touch which file. Any file whose name mentions "money" is private to the profile named in it (exact, lower-case name);
// everyone else gets 403. Returns { allowed, isMain } -- isMain = the shared data file, in any capitalisation.
function fileAccess(fileName, profile) {
  const lower = String(fileName).toLowerCase();
  if (lower.includes('money')) {
    return { allowed: fileName === `olympus-money-${profile}.json`, isMain: false };
  }
  return { allowed: true, isMain: lower === DEFAULT_FILE_NAME };
}
// Instance-local hint (valid for 5 minutes): the main file was seen holding no Money, so Chetna's saves can skip the extra read below.
let _mainNoMoneyAt = 0;
const MAIN_NO_MONEY_TTL_MS = 5 * 60 * 1000;
function mainKnownMoneyFree() { return _mainNoMoneyAt > 0 && Date.now() - _mainNoMoneyAt < MAIN_NO_MONEY_TTL_MS; }


// ═══ v192: HISTORY PROTECTION + RECOVERY ═══════════════════════════════════════════════════════════════════════════════
// Everything older than 30 days lives in olympus-archive.json. Two ways it could silently shrink or be replaced:
//  * a phone read it back as "missing" (a Drive search that momentarily came back empty) and then wrote a nearly empty archive over it;
//  * a write that found no file (same empty search) created a SECOND file of the same name and every later read followed the newer one.
// So: (1) an archive upload that would hold FEWER sessions / habit days / chat messages than the file it replaces is refused (409) unless the
// phone says it is a deliberate removal (allowShrink); (2) before creating the archive or main file, the search is repeated once; and
// (3) ?recover=list / ?recover=get let the app look through every same-named file and Drive's own saved versions of them and merge what is
// missing back in (the app only ever ADDS, never removes).
const ARCHIVE_FILE_NAME = 'olympus-archive.json';
const RECOVERY_NAMES = [ARCHIVE_FILE_NAME, DEFAULT_FILE_NAME];
function histCounts(o) {
  let logs = 0, habit = 0, chat = 0;
  if (o && typeof o === 'object') {
    if (o.logs && typeof o.logs === 'object') Object.values(o.logs).forEach((a) => { if (Array.isArray(a)) logs += a.length; });
    if (o.habitLog && typeof o.habitLog === 'object') Object.values(o.habitLog).forEach((m) => { if (m && typeof m === 'object') habit += Object.keys(m).length; });
    const c = Array.isArray(o.chat) ? o.chat : (o.chat && Array.isArray(o.chat.messages) ? o.chat.messages : []);
    chat = c.length;
  }
  return { logs, habit, chat };
}
async function listAllFiles(accessToken, fileName, retried) {
  const q = encodeURIComponent(`name='${fileName}' and '${FOLDER_ID}' in parents and trashed=false`);
  const resp = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=${encodeURIComponent('files(id,name,modifiedTime,size)')}&orderBy=modifiedTime%20desc&pageSize=20`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!resp.ok) throw driveError(`Drive search failed: ${resp.status}`, resp.status);
  const files = (await resp.json()).files || [];
  if (!files.length && !retried) { await new Promise((r) => setTimeout(r, 800)); return listAllFiles(accessToken, fileName, true); } // an empty answer is looked at twice
  return files;
}
async function listRevisions(accessToken, fileId) {
  try {
    const resp = await fetch(
      `https://www.googleapis.com/drive/v3/files/${fileId}/revisions?fields=${encodeURIComponent('revisions(id,modifiedTime,size)')}&pageSize=200`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!resp.ok) return [];
    return (await resp.json()).revisions || [];
  } catch (e) { return []; }
}
// What a candidate holds, reduced to the parts the app can merge (no photos), so the answer stays small.
function extractHistory(o) {
  const out = { counts: histCounts(o), logs: {}, habitLog: {}, chat: [], tasks: {} };
  if (!o || typeof o !== 'object') return out;
  if (o.logs && typeof o.logs === 'object') Object.keys(o.logs).forEach((k) => { if (Array.isArray(o.logs[k])) out.logs[k] = o.logs[k]; });
  if (o.habitLog && typeof o.habitLog === 'object') Object.keys(o.habitLog).forEach((k) => { if (o.habitLog[k] && typeof o.habitLog[k] === 'object') out.habitLog[k] = o.habitLog[k]; });
  const c = Array.isArray(o.chat) ? o.chat : (o.chat && Array.isArray(o.chat.messages) ? o.chat.messages : []);
  out.chat = c.map((m) => { if (!m || typeof m !== 'object') return m; const { imageData, thumbData, ...rest } = m; return rest; });
  if (o.tasks && typeof o.tasks === 'object' && !Array.isArray(o.tasks)) Object.keys(o.tasks).forEach((k) => { if (Array.isArray(o.tasks[k])) out.tasks[k] = o.tasks[k].filter((t) => t && t.done); });
  return out;
}
async function handleRecover(req, res) {
  const mode = req.query.recover;
  try {
    if (mode === 'list') {
      const candidates = await withDriveToken(async (accessToken) => {
        const list = [];
        for (const name of RECOVERY_NAMES) {
          const files = await listAllFiles(accessToken, name);
          for (const f of files) {
            list.push({ name, fileId: f.id, rev: null, modifiedTime: f.modifiedTime, size: Number(f.size) || 0, current: f === files[0] });
            const revs = await listRevisions(accessToken, f.id);
            revs.forEach((r) => list.push({ name, fileId: f.id, rev: r.id, modifiedTime: r.modifiedTime, size: Number(r.size) || 0, current: false }));
          }
        }
        return list;
      });
      res.status(200).json({ candidates });
      return;
    }
    if (mode === 'get') {
      const fileId = String(req.query.fileId || ''), rev = req.query.rev ? String(req.query.rev) : '';
      if (!/^[A-Za-z0-9_-]{10,80}$/.test(fileId) || (rev && !/^[A-Za-z0-9_.~-]{1,120}$/.test(rev))) { res.status(400).json({ error: 'Bad request' }); return; }
      const raw = await withDriveToken(async (accessToken) => {
        let known = false;
        for (const name of RECOVERY_NAMES) { if ((await listAllFiles(accessToken, name)).some((f) => f.id === fileId)) { known = true; break; } }
        if (!known) return null;
        const url = rev ? `https://www.googleapis.com/drive/v3/files/${fileId}/revisions/${encodeURIComponent(rev)}?alt=media` : `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`;
        const resp = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
        if (!resp.ok) throw driveError(`Drive download failed: ${resp.status}`, resp.status);
        return resp.text();
      });
      if (raw === null) { res.status(404).json({ error: 'Not one of the app files' }); return; }
      let data; try { data = JSON.parse(raw); } catch (e) { res.status(200).json({ unreadable: true }); return; }
      res.status(200).json(extractHistory(data));
      return;
    }
    res.status(400).json({ error: 'Bad request' });
  } catch (err) {
    console.error('recover failed:', err);
    res.status(500).json({ error: 'Recovery lookup failed' });
  }
}

export default async function handler(req, res) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const profile = verifyToken(token);
  if (!profile) {
    res.status(401).json({ error: 'Not signed in' });
    return;
  }

  try {
    await getServiceAccountAccessToken(); // fails fast (and says why) if the credentials are wrong; free when a token is already cached
  } catch (err) {
    console.error('Service account credentials not configured correctly:', err);
    res.status(500).json({ error: 'Server misconfigured — check GOOGLE_SERVICE_ACCOUNT_* env vars' });
    return;
  }

  if (req.method === 'GET' && req.query && req.query.recover) { await handleRecover(req, res); return; }

  if (req.method === 'GET') {
    const fileName = req.query && req.query.file ? req.query.file : DEFAULT_FILE_NAME;
    if (!isValidFileName(fileName)) {
      res.status(400).json({ error: 'Invalid file name' });
      return;
    }
    const access = fileAccess(fileName, profile);
    if (!access.allowed) {
      res.status(403).json({ error: 'Not allowed' });
      return;
    }
    const since = req.query && typeof req.query.since === 'string' && req.query.since.length < 64 ? req.query.since : null;
    try {
      const result = await withDriveToken(async (accessToken) => {
        let file = await resolveFile(accessToken, fileName);
        if (!file && (fileName === ARCHIVE_FILE_NAME || fileName.toLowerCase() === DEFAULT_FILE_NAME)) {
          // v192: a momentarily empty search must not read as "no file" (the phone would then treat the archive as empty) -- look once more
          await new Promise((r) => setTimeout(r, 1200));
          file = await resolveFile(accessToken, fileName);
        }
        if (!file) return null;
        try {
          if (since) {
            // Ask for the modifiedTime and the content together; if the file is unchanged, answer as soon as the (fast) metadata is back.
            const metaPromise = file.modifiedTime !== undefined ? Promise.resolve(file.modifiedTime) : fetchModifiedTime(accessToken, file.id);
            const contentPromise = readFileContent(accessToken, file.id);
            contentPromise.catch(() => {});
            const mt = await metaPromise;
            if (mt && mt === since) return { unchanged: true, modifiedTime: mt };
            return { raw: await contentPromise, modifiedTime: mt };
          }
          return await readFileWithMeta(accessToken, file);
        } catch (err) {
          // A remembered id that Drive no longer serves (file deleted / replaced by hand): forget it and look the file up again.
          if (file.cached && (err.status === 404 || err.status === 403)) {
            forgetFileId(fileName);
            file = await findFile(accessToken, fileName);
            if (!file) return null;
            rememberFileId(fileName, file.id);
            return await readFileWithMeta(accessToken, file);
          }
          throw err;
        }
      });
      if (!result) {
        res.status(200).json({ data: null, modifiedTime: null });
        return;
      }
      if (result.unchanged) {
        res.status(200).json({ unchanged: true, modifiedTime: result.modifiedTime });
        return;
      }
      let data;
      try {
        data = JSON.parse(result.raw);
      } catch (e) {
        console.error('Shared file content was not valid JSON:', e);
        res.status(500).json({ error: 'Shared data file is corrupted' });
        return;
      }
      if (access.isMain && profile !== 'umang' && data && typeof data === 'object') delete data.money; // v144: never leaves the server for Chetna
      if (access.isMain && data && typeof data === 'object') _mainNoMoneyAt = data.money ? 0 : Date.now();
      res.status(200).json({ data, modifiedTime: result.modifiedTime });
    } catch (err) {
      console.error('sync GET failed:', err);
      res.status(500).json({ error: 'Failed to read shared data' });
    }
    return;
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    const fileName = body.file || DEFAULT_FILE_NAME;
    let payload = body.payload;
    let jsonString = null;
    if (!isValidFileName(fileName)) {
      res.status(400).json({ error: 'Invalid file name' });
      return;
    }
    const access = fileAccess(fileName, profile);
    if (!access.allowed) {
      res.status(403).json({ error: 'Not allowed' });
      return;
    }
    if (typeof body.payloadGz === 'string' && payload === undefined) {
      try {
        jsonString = gunzipSync(Buffer.from(body.payloadGz, 'base64')).toString('utf8');
        payload = JSON.parse(jsonString);
      } catch (e) {
        res.status(400).json({ error: 'Missing or invalid payload' });
        return;
      }
    }
    if (!payload || typeof payload !== 'object') {
      res.status(400).json({ error: 'Missing or invalid payload' });
      return;
    }
    try {
      if (access.isMain) {
        if (profile === 'umang') {
          _mainNoMoneyAt = payload.money ? 0 : Date.now(); // his phone dropping the key = the old in-file Money has been moved out
        } else {
          // Chetna's phone must not write or erase Money in the shared file: put back exactly what the file holds now (or nothing).
          delete payload.money;
          if (!mainKnownMoneyFree()) {
            const existing = await withDriveToken(async (accessToken) => {
              const f = await resolveFile(accessToken, fileName);
              if (!f) return null;
              try { return JSON.parse(await readFileContent(accessToken, f.id)); } catch (e) { return null; }
            });
            if (existing && existing.money) { payload.money = existing.money; _mainNoMoneyAt = 0; } else _mainNoMoneyAt = Date.now();
          }
          jsonString = JSON.stringify(payload);
        }
      }
      if (jsonString === null) jsonString = JSON.stringify(payload);
      // v197: the 30-day archive is retired -- the main file holds everything. The archive file stays on Drive untouched (still readable), but
      // nothing may write to it any more, so a phone still running an older version cannot move history out of the main file into it again.
      if (fileName === ARCHIVE_FILE_NAME) {
        res.status(409).json({ error: 'Archive is retired: history now lives in the main data file' });
        return;
      }
      if (fileName === ARCHIVE_FILE_NAME && body.allowShrink !== true) {
        const existing = await withDriveToken(async (accessToken) => {
          const f = await resolveFile(accessToken, fileName);
          if (!f) return null;
          try { return JSON.parse(await readFileContent(accessToken, f.id)); } catch (e) { return null; }
        });
        if (existing) {
          const ec = histCounts(existing), nc = histCounts(payload);
          if (nc.logs < ec.logs || nc.habit < ec.habit || nc.chat < ec.chat) {
            console.warn('Archive upload refused: it would hold less than the stored archive', { stored: ec, incoming: nc });
            res.status(409).json({ error: 'Archive would shrink', stored: ec, incoming: nc });
            return;
          }
        }
      }
      const saved = await withDriveToken(async (accessToken) => {
        let file = await resolveFile(accessToken, fileName);
        if (file) {
          try {
            const r = await updateFileContent(accessToken, file.id, jsonString);
            return { modifiedTime: (r && r.modifiedTime) || null };
          } catch (err) {
            if (!(file.cached && (err.status === 404 || err.status === 403))) throw err;
            forgetFileId(fileName); // remembered id no longer valid -- look again, and fall through to create if the file is really gone
            file = await findFile(accessToken, fileName);
            if (file) {
              rememberFileId(fileName, file.id);
              const r = await updateFileContent(accessToken, file.id, jsonString);
              return { modifiedTime: (r && r.modifiedTime) || null };
            }
          }
        }
        // Only reachable if the file genuinely doesn't exist yet — for the main data file,
        // if this fires on what should already exist, it almost always means the Drive-
        // sharing setup step above wasn't done. For the photos/archive files, it's normal
        // the first time either feature is ever used.
        if (fileName === ARCHIVE_FILE_NAME || fileName.toLowerCase() === DEFAULT_FILE_NAME) {
          // v192: "not found" can be a search that momentarily came back empty -- look once more before creating a second copy.
          await new Promise((r) => setTimeout(r, 1500));
          const again = await findFile(accessToken, fileName);
          if (again) {
            rememberFileId(fileName, again.id);
            const r = await updateFileContent(accessToken, again.id, jsonString);
            return { modifiedTime: (r && r.modifiedTime) || null };
          }
        }
        const created = await createFile(accessToken, fileName, jsonString);
        rememberFileId(fileName, created && created.id);
        return { modifiedTime: (created && created.modifiedTime) || null };
      });
      res.status(200).json({ ok: true, modifiedTime: saved.modifiedTime });
    } catch (err) {
      console.error('sync POST failed:', err);
      res.status(500).json({ error: 'Failed to save shared data' });
    }
    return;
  }

  res.status(405).json({ error: 'Method not allowed' });
}
