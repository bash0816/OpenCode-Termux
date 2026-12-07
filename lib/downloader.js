'use strict';
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');

const REGISTRY = 'https://registry.npmjs.org';
const UPSTREAM_PACKAGE = '@opencode/cli-linux-arm64';
const DEFAULT_IDLE_TIMEOUT_MS = 120000;
const METADATA_TOTAL_TIMEOUT_MS = 60000;
const MAX_REDIRECTS = 5;

function formatMs(ms) {
  return ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`;
}

function httpsGet(url, headers, opts = {}) {
  // リダイレクト追従つきのGET。Promiseでbufferを返す。
  // opts:
  //   idleTimeoutMs  無通信の上限(既定 120000)。接続開始・レスポンス・チャンクごとに再設定する。
  //   totalTimeoutMs 全体の上限(リダイレクトをまたいで1つのタイマー)。未指定なら無効。
  //   onProgress     (received, total|null) をチャンクごとに呼ぶ。total は content-length がなければ null。
  //   request        既定 https.get。テスト用に http.get 等を渡せる。
  //   timers         { setTimeout, clearTimeout }。既定は組み込み。
  //   stage          エラー文に出すラベル。
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const totalTimeoutMs = opts.totalTimeoutMs;
  const onProgress = opts.onProgress;
  const request = opts.request || https.get;
  const timers = opts.timers || { setTimeout, clearTimeout };
  const stage = opts.stage || 'download';

  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    let settled = false;
    let generation = 0;
    let currentReq = null;
    let idleTimer = null;
    let totalTimer = null;
    let received = 0;

    // 現在の世代(=最新のリクエスト)以外、または確定済みのイベントは無視する。
    const isStale = (gen) => settled || gen !== generation;

    const clearTimers = () => {
      if (idleTimer !== null) {
        timers.clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (totalTimer !== null) {
        timers.clearTimeout(totalTimer);
        totalTimer = null;
      }
    };

    const fail = (reason, base) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (currentReq) currentReq.destroy();
      reject(new Error(
        `${base} [stage ${stage}, reason ${reason}, ${received} bytes received]. ` +
        'The next run downloads from the beginning.'
      ));
    };

    const finish = (buf) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(buf);
    };

    const armIdle = () => {
      if (idleTimer !== null) timers.clearTimeout(idleTimer);
      idleTimer = timers.setTimeout(() => {
        idleTimer = null;
        fail('idle-timeout', `no data for ${formatMs(idleTimeoutMs)}: ${url}`);
      }, idleTimeoutMs);
    };

    const makeRequest = (currentUrl, redirects) => {
      generation += 1;
      const gen = generation;
      const currentUrlObj = new URL(currentUrl);
      const options = {
        hostname: currentUrlObj.hostname,
        port: currentUrlObj.port || undefined,
        path: currentUrlObj.pathname + currentUrlObj.search,
        method: 'GET',
        headers: headers || {},
      };

      const req = request(options, (res) => {
        if (isStale(gen)) {
          res.resume();
          req.destroy();
          return;
        }
        const status = res.statusCode;

        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          req.destroy();
          if (redirects >= MAX_REDIRECTS) {
            fail('redirect-limit', `too many redirects: ${url}`);
            return;
          }
          let next;
          try {
            next = new URL(res.headers.location, currentUrl).toString();
          } catch (err) {
            fail('network-error', `invalid redirect location (${err.message}): ${url}`);
            return;
          }
          startRequest(next, redirects + 1);
          return;
        }

        if (status !== 200) {
          res.resume();
          req.destroy();
          fail(`http-${status}`, `HTTP ${status}: ${url}`);
          return;
        }

        armIdle();
        const declared = Number.parseInt(res.headers['content-length'], 10);
        const total = Number.isFinite(declared) ? declared : null;
        const chunks = [];

        res.on('data', (chunk) => {
          if (isStale(gen)) return;
          chunks.push(chunk);
          received += chunk.length;
          armIdle();
          if (onProgress) onProgress(received, total);
        });
        res.on('end', () => {
          if (isStale(gen)) return;
          if (res.complete === false) {
            fail('incomplete', `response ended before it was complete: ${url}`);
            return;
          }
          finish(Buffer.concat(chunks));
        });
        res.on('aborted', () => {
          if (!isStale(gen)) fail('aborted', `response aborted: ${url}`);
        });
        res.on('error', (err) => {
          if (!isStale(gen)) fail('aborted', `response error (${err.message}): ${url}`);
        });
        res.on('close', () => {
          if (!isStale(gen) && res.complete === false) {
            fail('incomplete', `connection closed before the response completed: ${url}`);
          }
        });
      });

      req.on('error', (err) => {
        if (isStale(gen)) return;
        fail('network-error', `${err.message}: ${url}`);
      });
      currentReq = req;
      armIdle();
    };

    // makeRequest の同期例外(不正なオプション等)も確定させ、タイマーを残さない。
    const startRequest = (u, redirects) => {
      try {
        makeRequest(u, redirects);
      } catch (err) {
        fail('network-error', `${err.message}: ${url}`);
      }
    };

    if (totalTimeoutMs > 0) {
      totalTimer = timers.setTimeout(() => {
        totalTimer = null;
        fail('total-timeout', `total time limit ${formatMs(totalTimeoutMs)} exceeded: ${url}`);
      }, totalTimeoutMs);
    }

    startRequest(urlObj.toString(), 0);
  });
}

async function fetchPackageMetadata(version, opts = {}) {
  // `${REGISTRY}/${encodeURIComponent(UPSTREAM_PACKAGE)}/${version}` にGETし、
  // JSON.parseした結果を返す(dist.tarball, dist.integrityを含む)。
  const url = `${REGISTRY}/${encodeURIComponent(UPSTREAM_PACKAGE)}/${version}`;
  const buf = await httpsGet(url, undefined, {
    totalTimeoutMs: METADATA_TOTAL_TIMEOUT_MS,
    stage: 'metadata',
    ...opts,
  });
  return JSON.parse(buf.toString('utf-8'));
}

async function fetchWithIntegrity(url, expectedIntegrity, opts = {}) {
  // expectedIntegrityは "sha512-xxxxx==" のようなSRI形式。
  // algo(sha512等)とbase64値に分解し、ダウンロードしたbufferのハッシュを計算、
  // crypto.timingSafeEqualで比較する。長さが異なる場合は先にlengthチェックしてから比較
  // (timingSafeEqualは長さが違うと例外を投げるため)。不一致なら例外を投げる。
  const buf = await httpsGet(url, undefined, { stage: 'tarball', ...opts });

  // SRI形式をパース: "algo-hashvalue" または "algo-hashvalue==" (padding含む)
  const [algo, hashWithPadding] = expectedIntegrity.split('-');
  if (!algo || !hashWithPadding) {
    throw new Error(`Invalid SRI format: ${expectedIntegrity}`);
  }

  // base64文字列をBufferに変換
  const expectedHash = Buffer.from(hashWithPadding, 'base64');

  // ダウンロードしたデータのハッシュを計算
  const hash = crypto.createHash(algo);
  hash.update(buf);
  const actualHash = hash.digest();

  // 長さが異なる場合は先にチェック
  if (expectedHash.length !== actualHash.length) {
    throw new Error(`Integrity check failed for ${url}: hash length mismatch (expected ${expectedHash.length}, got ${actualHash.length})`);
  }

  // タイミング攻撃耐性のある比較
  if (!crypto.timingSafeEqual(expectedHash, actualHash)) {
    throw new Error(`Integrity check failed for ${url}: hash mismatch`);
  }

  return buf;
}

module.exports = { httpsGet, fetchPackageMetadata, fetchWithIntegrity, UPSTREAM_PACKAGE };
