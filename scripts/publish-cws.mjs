import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CWS_SCOPE = 'https://www.googleapis.com/auth/chromewebstore';
export const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
export const CWS_API_BASE = 'https://chromewebstore.googleapis.com';

const ACTIVE_REVISION_STATES = new Set([
  'PUBLISHED',
  'PENDING_REVIEW',
  'STAGED',
  'PUBLISHED_TO_TESTERS'
]);

const IN_PROGRESS_UPLOAD_STATES = new Set(['IN_PROGRESS', 'UPLOAD_IN_PROGRESS']);

function base64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

export function parseServiceAccount(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('缺少 CHROME_SERVICE_ACCOUNT_JSON');

  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 兼容把 Service Account JSON 做过 Base64 编码后填入 Secret 的情况。
    try {
      const decoded = Buffer.from(text, 'base64').toString('utf8');
      parsed = JSON.parse(decoded);
    } catch {
      throw new Error('CHROME_SERVICE_ACCOUNT_JSON 不是有效的 JSON（或 Base64 编码 JSON）');
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('CHROME_SERVICE_ACCOUNT_JSON 格式无效');
  }
  const clientEmail = String(parsed.client_email || '').trim();
  const privateKey = String(parsed.private_key || '').replace(/\\n/g, '\n').trim();
  const tokenUri = String(parsed.token_uri || DEFAULT_TOKEN_URI).trim();

  if (!clientEmail || !privateKey) {
    throw new Error('Service Account JSON 缺少 client_email 或 private_key');
  }
  return { clientEmail, privateKey, tokenUri };
}

export function createServiceAccountJwt(account, { nowSec = Math.floor(Date.now() / 1000), scope = CWS_SCOPE } = {}) {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimSet = base64url(JSON.stringify({
    iss: account.clientEmail,
    scope,
    aud: account.tokenUri,
    iat: nowSec,
    exp: nowSec + 3600
  }));
  const signingInput = `${header}.${claimSet}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64url(signer.sign(account.privateKey));
  return `${signingInput}.${signature}`;
}

async function readJsonResponse(response, label) {
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch {}
  }
  if (!response.ok) {
    const detail = data?.error?.message || data?.error_description || text.slice(0, 400) || response.statusText;
    throw new Error(`${label} 失败（HTTP ${response.status}）：${detail}`);
  }
  return data ?? {};
}

export async function fetchAccessToken(account, { fetcher = fetch, nowSec } = {}) {
  const assertion = createServiceAccountJwt(account, { nowSec });
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion
  });
  const response = await fetcher(account.tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });
  const data = await readJsonResponse(response, '获取 Google OAuth Access Token');
  if (!data.access_token) throw new Error('获取 Google OAuth Access Token 失败：响应缺少 access_token');
  return data.access_token;
}

export function findMatchingVersionState(status, version) {
  if (!status || !version) return null;
  const check = (rev, kind) => {
    if (!rev || !ACTIVE_REVISION_STATES.has(rev.state)) return null;
    const channels = Array.isArray(rev.distributionChannels) ? rev.distributionChannels : [];
    if (channels.some(ch => String(ch?.crxVersion || '').trim() === version)) {
      return { kind, state: rev.state };
    }
    return null;
  };
  return check(status.publishedItemRevisionStatus, 'published')
    || check(status.submittedItemRevisionStatus, 'submitted');
}

export async function fetchItemStatus({ publisherId, extensionId, accessToken, fetcher = fetch, apiBase = CWS_API_BASE }) {
  const url = `${apiBase}/v2/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}:fetchStatus`;
  const response = await fetcher(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  return readJsonResponse(response, '查询 Chrome Web Store 扩展状态');
}

export async function uploadPackage({ publisherId, extensionId, zipBuffer, accessToken, fetcher = fetch, apiBase = CWS_API_BASE }) {
  const url = `${apiBase}/upload/v2/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}:upload`;
  const response = await fetcher(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/zip'
    },
    body: zipBuffer
  });
  return readJsonResponse(response, '上传 Chrome Web Store 扩展包');
}

export async function publishItem({ publisherId, extensionId, accessToken, fetcher = fetch, apiBase = CWS_API_BASE }) {
  const url = `${apiBase}/v2/publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}:publish`;
  const response = await fetcher(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: '{}'
  });
  return readJsonResponse(response, '提交 Chrome Web Store 发布审核');
}

export async function publishToChromeWebStore({
  publisherId,
  extensionId,
  serviceAccountJson,
  zipBuffer,
  version,
  fetcher = fetch,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  pollIntervalMs = 5000,
  maxPollAttempts = 24,
  apiBase = CWS_API_BASE,
  log = console.log
}) {
  const pubId = String(publisherId || '').trim();
  const itemId = String(extensionId || '').trim();
  if (!pubId || !itemId || !String(serviceAccountJson || '').trim()) {
    return { skipped: true, reason: 'missing_credentials' };
  }

  const account = parseServiceAccount(serviceAccountJson);
  const accessToken = await fetchAccessToken(account, { fetcher });

  // 幂等检查：避免同一版本因 tag push + GitHub Release 双重事件而重复提交报错。
  const currentStatus = await fetchItemStatus({ publisherId: pubId, extensionId: itemId, accessToken, fetcher, apiBase });
  const existing = findMatchingVersionState(currentStatus, version);
  if (existing) {
    log(`Chrome Web Store 已存在版本 ${version}（${existing.kind}: ${existing.state}），跳过重复发布。`);
    return { skipped: true, reason: 'already_submitted', state: existing.state, kind: existing.kind };
  }

  const uploadRes = await uploadPackage({ publisherId: pubId, extensionId: itemId, zipBuffer, accessToken, fetcher, apiBase });
  let uploadState = uploadRes.uploadState;
  log(`上传响应：uploadState=${uploadState || 'UNKNOWN'}${uploadRes.crxVersion ? `, crxVersion=${uploadRes.crxVersion}` : ''}`);

  if (IN_PROGRESS_UPLOAD_STATES.has(uploadState)) {
    for (let attempt = 1; attempt <= maxPollAttempts; attempt++) {
      await sleep(pollIntervalMs);
      const poll = await fetchItemStatus({ publisherId: pubId, extensionId: itemId, accessToken, fetcher, apiBase });
      uploadState = poll.lastAsyncUploadState;
      log(`异步上传处理中（第 ${attempt}/${maxPollAttempts} 次轮询）：lastAsyncUploadState=${uploadState || 'UNKNOWN'}`);
      if (!IN_PROGRESS_UPLOAD_STATES.has(uploadState)) break;
    }
  }

  if (uploadState !== 'SUCCEEDED') {
    throw new Error(`Chrome Web Store 扩展包上传未成功（uploadState=${uploadState || 'UNKNOWN'}）`);
  }

  const publishRes = await publishItem({ publisherId: pubId, extensionId: itemId, accessToken, fetcher, apiBase });
  log(`Chrome Web Store 已提交发布：state=${publishRes.state || 'SUBMITTED'}`);
  return {
    skipped: false,
    uploadState,
    publishState: publishRes.state || 'SUBMITTED',
    itemId,
    storeUrl: `https://chromewebstore.google.com/detail/${itemId}`
  };
}

async function main() {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const zipPath = resolve(root, process.env.CWS_ZIP_PATH || 'paraline.zip');
  const manifestPath = resolve(root, 'extension/manifest.json');
  const version = process.env.CWS_VERSION || JSON.parse(readFileSync(manifestPath, 'utf8')).version;

  const publisherId = process.env.CHROME_PUBLISHER_ID || '';
  const extensionId = process.env.CHROME_EXTENSION_ID || '';
  const serviceAccountJson = process.env.CHROME_SERVICE_ACCOUNT_JSON || '';

  if (!publisherId.trim() || !extensionId.trim() || !serviceAccountJson.trim()) {
    const missing = [
      !publisherId.trim() && 'CHROME_PUBLISHER_ID',
      !extensionId.trim() && 'CHROME_EXTENSION_ID',
      !serviceAccountJson.trim() && 'CHROME_SERVICE_ACCOUNT_JSON'
    ].filter(Boolean);
    console.log(`未配置 Chrome Web Store Secrets（缺少 ${missing.join(', ')}），已跳过自动发布。`);
    return;
  }

  const zipBuffer = readFileSync(zipPath);
  const result = await publishToChromeWebStore({
    publisherId,
    extensionId,
    serviceAccountJson,
    zipBuffer,
    version
  });
  if (!result.skipped) {
    console.log(`Chrome Web Store 地址：${result.storeUrl}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err.message || err);
    process.exit(1);
  });
}
