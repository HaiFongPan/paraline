import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import {
  parseServiceAccount,
  createServiceAccountJwt,
  findMatchingVersionState,
  publishToChromeWebStore
} from '../scripts/publish-cws.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});

const SAMPLE_SA = JSON.stringify({
  client_email: 'cws-bot@demo-project.iam.gserviceaccount.com',
  private_key: privateKey,
  token_uri: 'https://oauth2.googleapis.com/token'
});

test('解析 Service Account JSON（支持原文与 Base64）并生成可验签的 RS256 JWT', () => {
  const plain = parseServiceAccount(SAMPLE_SA);
  assert.equal(plain.clientEmail, 'cws-bot@demo-project.iam.gserviceaccount.com');

  const encoded = Buffer.from(SAMPLE_SA, 'utf8').toString('base64');
  const fromB64 = parseServiceAccount(encoded);
  assert.equal(fromB64.clientEmail, plain.clientEmail);

  const jwt = createServiceAccountJwt(plain, { nowSec: 1700000000 });
  const [headerB64, payloadB64, sigB64] = jwt.split('.');
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  assert.equal(verifier.verify(publicKey, Buffer.from(sigB64, 'base64url')), true);

  const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  assert.equal(payload.iss, plain.clientEmail);
  assert.equal(payload.scope, 'https://www.googleapis.com/auth/chromewebstore');
  assert.equal(payload.exp, 1700003600);

  assert.throws(() => parseServiceAccount('not-json'), /不是有效的 JSON/);
  assert.throws(() => parseServiceAccount('{}'), /缺少 client_email/);
});

test('版本幂等判断：已发布或审核中的同版本跳过，被拒绝的同版本允许重提', () => {
  assert.deepEqual(
    findMatchingVersionState({
      publishedItemRevisionStatus: {
        state: 'PUBLISHED',
        distributionChannels: [{ crxVersion: '1.6.2', deployPercentage: 100 }]
      }
    }, '1.6.2'),
    { kind: 'published', state: 'PUBLISHED' }
  );

  assert.deepEqual(
    findMatchingVersionState({
      submittedItemRevisionStatus: {
        state: 'PENDING_REVIEW',
        distributionChannels: [{ crxVersion: '1.7.0', deployPercentage: 100 }]
      }
    }, '1.7.0'),
    { kind: 'submitted', state: 'PENDING_REVIEW' }
  );

  assert.equal(
    findMatchingVersionState({
      submittedItemRevisionStatus: {
        state: 'REJECTED',
        distributionChannels: [{ crxVersion: '1.7.0', deployPercentage: 100 }]
      }
    }, '1.7.0'),
    null
  );
});

test('Chrome Web Store API v2 同步上传与提交发布完整流程', async () => {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers });
    if (url === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: 'tok-123' });
    }
    if (url.endsWith(':fetchStatus')) {
      return Response.json({
        publishedItemRevisionStatus: {
          state: 'PUBLISHED',
          distributionChannels: [{ crxVersion: '1.6.2', deployPercentage: 100 }]
        }
      });
    }
    if (url.endsWith(':upload')) {
      return Response.json({ uploadState: 'SUCCEEDED', crxVersion: '1.7.0' });
    }
    if (url.endsWith(':publish')) {
      return Response.json({ state: 'PENDING_REVIEW' });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await publishToChromeWebStore({
    publisherId: 'pub-001',
    extensionId: 'ext-abc',
    serviceAccountJson: SAMPLE_SA,
    zipBuffer: Buffer.from('PK-zip-bytes'),
    version: '1.7.0',
    fetcher,
    log: () => {}
  });

  assert.equal(result.skipped, false);
  assert.equal(result.uploadState, 'SUCCEEDED');
  assert.equal(result.publishState, 'PENDING_REVIEW');
  assert.equal(result.storeUrl, 'https://chromewebstore.google.com/detail/ext-abc');
  assert.deepEqual(
    calls.map(c => `${c.method} ${c.url}`),
    [
      'POST https://oauth2.googleapis.com/token',
      'GET https://chromewebstore.googleapis.com/v2/publishers/pub-001/items/ext-abc:fetchStatus',
      'POST https://chromewebstore.googleapis.com/upload/v2/publishers/pub-001/items/ext-abc:upload',
      'POST https://chromewebstore.googleapis.com/v2/publishers/pub-001/items/ext-abc:publish'
    ]
  );
});

test('Chrome Web Store API v2 异步上传轮询与重复触发幂等跳过', async () => {
  let statusChecks = 0;
  const fetcher = async url => {
    if (url === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: 'tok-async' });
    }
    if (url.endsWith(':fetchStatus')) {
      statusChecks++;
      if (statusChecks === 1) return Response.json({});
      if (statusChecks === 2) return Response.json({ lastAsyncUploadState: 'IN_PROGRESS' });
      return Response.json({ lastAsyncUploadState: 'SUCCEEDED' });
    }
    if (url.endsWith(':upload')) {
      return Response.json({ uploadState: 'IN_PROGRESS' });
    }
    if (url.endsWith(':publish')) {
      return Response.json({ state: 'PENDING_REVIEW' });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const res = await publishToChromeWebStore({
    publisherId: 'pub-001',
    extensionId: 'ext-abc',
    serviceAccountJson: SAMPLE_SA,
    zipBuffer: Buffer.from('PK-zip-bytes'),
    version: '1.7.0',
    fetcher,
    sleep: async () => {},
    log: () => {}
  });
  assert.equal(res.skipped, false);
  assert.equal(statusChecks, 3);

  // 同版本已在审核中时直接跳过，不触发上传或发布。
  let uploadCalled = false;
  const skipped = await publishToChromeWebStore({
    publisherId: 'pub-001',
    extensionId: 'ext-abc',
    serviceAccountJson: SAMPLE_SA,
    zipBuffer: Buffer.from('PK-zip-bytes'),
    version: '1.7.0',
    fetcher: async url => {
      if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'tok' });
      if (url.endsWith(':fetchStatus')) {
        return Response.json({
          submittedItemRevisionStatus: {
            state: 'PENDING_REVIEW',
            distributionChannels: [{ crxVersion: '1.7.0' }]
          }
        });
      }
      uploadCalled = true;
      return Response.json({});
    },
    log: () => {}
  });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'already_submitted');
  assert.equal(uploadCalled, false);

  // 缺少凭据时安全跳过。
  const missing = await publishToChromeWebStore({
    publisherId: '',
    extensionId: 'ext-abc',
    serviceAccountJson: '',
    zipBuffer: Buffer.from('PK'),
    version: '1.7.0',
    log: () => {}
  });
  assert.equal(missing.skipped, true);
  assert.equal(missing.reason, 'missing_credentials');
});
