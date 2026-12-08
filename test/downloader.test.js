'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const {
  httpsGet,
  fetchPackageMetadata,
  fetchWithIntegrity,
} = require('../lib/downloader.js');

const URL_FAKE = 'http://fake.invalid/pkg.tgz';

// ---- helpers ----------------------------------------------------------------

// Resolves to { value } or { error } so a rejection never goes unhandled.
const outcome = (p) => p.then((value) => ({ value }), (error) => ({ error }));

// Manual clock: records every delay passed to setTimeout and fires timers on advance().
function fakeTimers() {
  let now = 0;
  let nextTimerId = 1;
  const pending = new Map();
  const delays = [];
  return {
    delays,
    setTimeout(fn, ms) {
      const id = nextTimerId;
      nextTimerId += 1;
      delays.push(ms);
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    count() {
      return pending.size;
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let dueId = null;
        let due = null;
        for (const [id, t] of pending) {
          if (t.at <= target && (due === null || t.at < due.at)) {
            due = t;
            dueId = id;
          }
        }
        if (due === null) break;
        pending.delete(dueId);
        now = due.at;
        due.fn();
      }
      now = target;
    },
  };
}

// Fake request function. Each call records { options, req }; the test drives the
// response with req.respond(statusCode, headers), which returns the fake response.
function fakeRequest() {
  const made = [];
  const request = (options, cb) => {
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = () => {
      req.destroyed = true;
    };
    req.respond = (statusCode, headers = {}) => {
      const res = new EventEmitter();
      res.statusCode = statusCode;
      res.headers = headers;
      res.complete = false;
      res.resume = () => {};
      cb(res);
      return res;
    };
    made.push({ options, req });
    return req;
  };
  return { request, made };
}

// Emits the given body chunks and then a clean end on a fake response.
function finishBody(res, chunks) {
  for (const c of chunks) res.emit('data', c);
  res.complete = true;
  res.emit('end');
}

// ---- fake layer: httpsGet -----------------------------------------------------

test('fake: 200 with content-length resolves, reports progress, leaves no timers', async () => {
  const timers = fakeTimers();
  const fake = fakeRequest();
  const progress = [];
  const p = outcome(httpsGet(URL_FAKE, undefined, {
    request: fake.request,
    timers,
    onProgress: (received, total) => progress.push([received, total]),
  }));
  const res = fake.made[0].req.respond(200, { 'content-length': '5' });
  res.emit('data', Buffer.from('he'));
  res.emit('data', Buffer.from('llo'));
  res.complete = true;
  res.emit('end');
  const r = await p;
  assert.equal(r.value.toString(), 'hello');
  assert.deepEqual(progress, [[2, 5], [5, 5]]);
  assert.equal(timers.count(), 0);
});

test('fake: without content-length, progress total is null', async () => {
  const timers = fakeTimers();
  const fake = fakeRequest();
  const progress = [];
  const p = outcome(httpsGet(URL_FAKE, undefined, {
    request: fake.request,
    timers,
    onProgress: (received, total) => progress.push([received, total]),
  }));
  finishBody(fake.made[0].req.respond(200, {}), [Buffer.from('abc')]);
  const r = await p;
  assert.equal(r.value.toString(), 'abc');
  assert.deepEqual(progress, [[3, null]]);
  assert.equal(timers.count(), 0);
});

test('fake: idle timer is pending before any response (stall before headers)', async () => {
  const timers = fakeTimers();
  const fake = fakeRequest();
  const p = outcome(httpsGet(URL_FAKE, undefined, {
    request: fake.request,
    timers,
    idleTimeoutMs: 1000,
  }));
  assert.equal(timers.count(), 1);
  timers.advance(999);
  assert.equal(fake.made[0].req.destroyed, false);
  timers.advance(1);
  const r = await p;
  assert.match(r.error.message, /^no data for 1 s: http:\/\/fake\.invalid\/pkg\.tgz \[stage download, reason idle-timeout, 0 bytes received\]\. The next run downloads from the beginning\.$/);
  assert.equal(fake.made[0].req.destroyed, true);
  assert.equal(timers.count(), 0);
});

test('fake: idle timer fires mid-body, and each chunk re-arms it', async () => {
  const timers = fakeTimers();
  const fake = fakeRequest();
  const p = outcome(httpsGet(URL_FAKE, undefined, {
    request: fake.request,
    timers,
    idleTimeoutMs: 1000,
  }));
  const res = fake.made[0].req.respond(200, { 'content-length': '10' });
  res.emit('data', Buffer.from('abc'));
  timers.advance(900);
  res.emit('data', Buffer.from('de'));
  timers.advance(900);
  assert.equal(fake.made[0].req.destroyed, false);
  timers.advance(100);
  const r = await p;
  assert.match(r.error.message, /reason idle-timeout, 5 bytes received\]/);
  assert.equal(timers.count(), 0);
});

test('fake: total timer spans a redirect and is not restarted', async () => {
  const timers = fakeTimers();
  const fake = fakeRequest();
  const p = outcome(httpsGet(URL_FAKE, undefined, {
    request: fake.request,
    timers,
    totalTimeoutMs: 1000,
    idleTimeoutMs: 5000,
  }));
  timers.advance(400);
  fake.made[0].req.respond(302, { location: '/next' });
  assert.equal(fake.made.length, 2);
  assert.equal(timers.delays.filter((d) => d === 1000).length, 1);
  timers.advance(599);
  assert.equal(fake.made[1].req.destroyed, false);
  timers.advance(1);
  const r = await p;
  assert.match(r.error.message, /total time limit 1 s exceeded: http:\/\/fake\.invalid\/pkg\.tgz \[stage download, reason total-timeout, 0 bytes received\]/);
  assert.equal(fake.made[1].req.destroyed, true);
  assert.equal(timers.count(), 0);
});

test('fake: redirect then success ignores events from the superseded request', async () => {
  const timers = fakeTimers();
  const fake = fakeRequest();
  const progress = [];
  const p = outcome(httpsGet(URL_FAKE, undefined, {
    request: fake.request,
    timers,
    onProgress: (received, total) => progress.push([received, total]),
  }));
  const first = fake.made[0].req;
  first.respond(302, { location: 'http://fake.invalid/final.tgz' });
  assert.equal(first.destroyed, true);
  // A socket error from the destroyed first request must not reject the promise.
  first.emit('error', new Error('socket hang up'));
  finishBody(fake.made[1].req.respond(200, { 'content-length': '2' }), [Buffer.from('ok')]);
  const r = await p;
  assert.equal(r.value.toString(), 'ok');
  assert.deepEqual(progress, [[2, 2]]);
  assert.equal(fake.made[1].options.path, '/final.tgz');
  assert.equal(timers.count(), 0);
});

test('fake: exceeding the redirect limit rejects', async () => {
  const timers = fakeTimers();
  const fake = fakeRequest();
  const p = outcome(httpsGet(URL_FAKE, undefined, { request: fake.request, timers }));
  for (let i = 0; i < 6; i += 1) {
    fake.made[i].req.respond(302, { location: `/r${i + 1}` });
  }
  assert.equal(fake.made.length, 6);
  const r = await p;
  assert.match(r.error.message, /^too many redirects: http:\/\/fake\.invalid\/pkg\.tgz \[stage download, reason redirect-limit/);
  assert.equal(timers.count(), 0);
});

test('fake: non-200 status rejects with the HTTP prefix kept and no timers left', async () => {
  const timers = fakeTimers();
  const fake = fakeRequest();
  const p = outcome(httpsGet(URL_FAKE, undefined, { request: fake.request, timers }));
  fake.made[0].req.respond(404, {});
  const r = await p;
  assert.equal(
    r.error.message,
    'HTTP 404: http://fake.invalid/pkg.tgz [stage download, reason http-404, 0 bytes received]. The next run downloads from the beginning.'
  );
  assert.equal(fake.made[0].req.destroyed, true);
  assert.equal(timers.count(), 0);
});

test('fake: response aborted mid-body rejects as aborted', async () => {
  const timers = fakeTimers();
  const fake = fakeRequest();
  const p = outcome(httpsGet(URL_FAKE, undefined, { request: fake.request, timers }));
  const res = fake.made[0].req.respond(200, { 'content-length': '10' });
  res.emit('data', Buffer.from('abc'));
  res.emit('aborted');
  const r = await p;
  assert.match(r.error.message, /reason aborted, 3 bytes received\]/);
  assert.equal(timers.count(), 0);
});

test('fake: response error mid-body is classified as aborted', async () => {
  const timers = fakeTimers();
  const fake = fakeRequest();
  const p = outcome(httpsGet(URL_FAKE, undefined, { request: fake.request, timers }));
  const res = fake.made[0].req.respond(200, { 'content-length': '10' });
  res.emit('data', Buffer.from('abc'));
  res.emit('error', new Error('aborted'));
  const r = await p;
  assert.match(r.error.message, /reason aborted, 3 bytes received\]/);
  assert.equal(timers.count(), 0);
});

test('fake: end before the response is complete rejects as incomplete', async () => {
  const timers = fakeTimers();
  const fake = fakeRequest();
  const p = outcome(httpsGet(URL_FAKE, undefined, { request: fake.request, timers }));
  const res = fake.made[0].req.respond(200, { 'content-length': '10' });
  res.emit('data', Buffer.from('abc'));
  res.emit('end');
  const r = await p;
  assert.match(r.error.message, /reason incomplete, 3 bytes received\]/);
  assert.equal(timers.count(), 0);
});

test('fake: close before the response is complete rejects as incomplete', async () => {
  const timers = fakeTimers();
  const fake = fakeRequest();
  const p = outcome(httpsGet(URL_FAKE, undefined, { request: fake.request, timers }));
  const res = fake.made[0].req.respond(200, { 'content-length': '10' });
  res.emit('data', Buffer.from('abc'));
  res.emit('close');
  const r = await p;
  assert.match(r.error.message, /reason incomplete, 3 bytes received\]/);
  assert.equal(timers.count(), 0);
});

test('fake: request error before a response rejects as network-error', async () => {
  const timers = fakeTimers();
  const fake = fakeRequest();
  const p = outcome(httpsGet(URL_FAKE, undefined, { request: fake.request, timers }));
  fake.made[0].req.emit('error', new Error('getaddrinfo ENOTFOUND'));
  const r = await p;
  assert.match(r.error.message, /^getaddrinfo ENOTFOUND: http:\/\/fake\.invalid\/pkg\.tgz \[stage download, reason network-error, 0 bytes received\]/);
  assert.equal(timers.count(), 0);
});

// ---- fake layer: public entry points -----------------------------------------

test('fake: fetchPackageMetadata uses a 60 s total timeout and the metadata stage', async () => {
  const timers = fakeTimers();
  const fake = fakeRequest();
  const p = outcome(fetchPackageMetadata('1.2.3', { request: fake.request, timers }));
  assert.equal(timers.delays.includes(60000), true);
  const json = JSON.stringify({ version: '1.2.3', dist: { tarball: 'x', integrity: 'sha512-y' } });
  finishBody(fake.made[0].req.respond(200, {}), [Buffer.from(json)]);
  const r = await p;
  assert.deepEqual(r.value, { version: '1.2.3', dist: { tarball: 'x', integrity: 'sha512-y' } });
  assert.equal(fake.made[0].options.path, '/%40opencode%2Fcli-linux-arm64/1.2.3');
  assert.equal(timers.count(), 0);
});

test('fake: fetchPackageMetadata stall reports the metadata stage', async () => {
  const timers = fakeTimers();
  const fake = fakeRequest();
  const p = outcome(fetchPackageMetadata('1.2.3', { request: fake.request, timers }));
  timers.advance(60000);
  const r = await p;
  assert.match(r.error.message, /total time limit 60 s exceeded/);
  assert.match(r.error.message, /\[stage metadata, reason total-timeout, 0 bytes received\]/);
  assert.equal(timers.count(), 0);
});

test('fake: fetchWithIntegrity resolves when the sha512 matches', async () => {
  const body = Buffer.from('tarball-bytes');
  const integrity = 'sha512-' + crypto.createHash('sha512').update(body).digest('base64');
  const timers = fakeTimers();
  const fake = fakeRequest();
  const p = outcome(fetchWithIntegrity(URL_FAKE, integrity, { request: fake.request, timers }));
  finishBody(fake.made[0].req.respond(200, {}), [body]);
  const r = await p;
  assert.equal(r.value.toString(), 'tarball-bytes');
  assert.equal(timers.count(), 0);
});

test('fake: fetchWithIntegrity rejects on mismatch and on a malformed SRI string', async () => {
  const timers = fakeTimers();
  const fake = fakeRequest();
  const wrong = 'sha512-' + crypto.createHash('sha512').update('other').digest('base64');
  const p1 = outcome(fetchWithIntegrity(URL_FAKE, wrong, { request: fake.request, timers }));
  finishBody(fake.made[0].req.respond(200, {}), [Buffer.from('tarball-bytes')]);
  const r1 = await p1;
  assert.match(r1.error.message, /Integrity check failed for http:\/\/fake\.invalid\/pkg\.tgz: hash mismatch/);

  const fake2 = fakeRequest();
  const p2 = outcome(fetchWithIntegrity(URL_FAKE, 'nodash', { request: fake2.request, timers }));
  finishBody(fake2.made[0].req.respond(200, {}), [Buffer.from('tarball-bytes')]);
  const r2 = await p2;
  assert.match(r2.error.message, /^Invalid SRI format: nodash$/);
});

// ---- real Node over 127.0.0.1 -------------------------------------------------

function startServer(handler) {
  return new Promise((resolve) => {
    const sockets = new Set();
    const server = http.createServer(handler);
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: (p) => `http://127.0.0.1:${port}${p}`,
        close: () => new Promise((done) => {
          for (const s of sockets) s.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}

// Real request function: no keep-alive agent, so no pooled sockets outlive a test.
const realRequest = (options, cb) => http.get({ ...options, agent: false }, cb);

test('real: full body over 127.0.0.1 resolves', async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'content-length': '5' });
    res.end('hello');
  });
  try {
    const body = await httpsGet(srv.url('/a'), undefined, { request: realRequest });
    assert.equal(body.toString(), 'hello');
  } finally {
    await srv.close();
  }
});

test('real: content-length body destroyed mid-body rejects as aborted or incomplete', async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'content-length': '100' });
    res.write('partial');
    setTimeout(() => res.socket.destroy(), 50);
  });
  try {
    const r = await outcome(httpsGet(srv.url('/b'), undefined, { request: realRequest }));
    assert.ok(r.error, 'expected a rejection');
    assert.match(r.error.message, /reason (aborted|incomplete), 7 bytes received\]/);
  } finally {
    await srv.close();
  }
});

test('real: chunked body destroyed mid-body rejects as aborted or incomplete', async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.write('partial');
    setTimeout(() => res.socket.destroy(), 50);
  });
  try {
    const r = await outcome(httpsGet(srv.url('/c'), undefined, { request: realRequest }));
    assert.ok(r.error, 'expected a rejection');
    assert.match(r.error.message, /reason (aborted|incomplete), 7 bytes received\]/);
  } finally {
    await srv.close();
  }
});

test('real: headers sent but no body rejects with idle-timeout', async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'content-length': '10' });
    res.flushHeaders();
  });
  try {
    const r = await outcome(httpsGet(srv.url('/d'), undefined, {
      request: realRequest,
      idleTimeoutMs: 200,
    }));
    assert.ok(r.error, 'expected a rejection');
    assert.match(r.error.message, /reason idle-timeout, 0 bytes received\]/);
  } finally {
    await srv.close();
  }
});

test('real: redirect is followed and the final body resolves', async () => {
  const srv = await startServer((req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, { location: '/final' });
      res.end();
    } else {
      res.writeHead(200, { 'content-length': '4' });
      res.end('done');
    }
  });
  try {
    const body = await httpsGet(srv.url('/start'), undefined, { request: realRequest });
    assert.equal(body.toString(), 'done');
  } finally {
    await srv.close();
  }
});
