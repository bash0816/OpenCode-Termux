'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-progress-'));
const previousHome = process.env.HOME;
process.env.HOME = home;
const { setup, CACHE_DIR } = require('../lib/setup');

after(() => {
  process.env.HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function fakeTimers() {
  const callbacks = new Map();
  let next = 0;
  return {
    callbacks,
    setInterval(fn, ms) { const id = ++next; callbacks.set(id, { fn, ms }); return id; },
    clearInterval(id) { callbacks.delete(id); },
  };
}

function makeIo({ failTar = false, isTTY = false } = {}) {
  const output = [];
  const calls = [];
  const timers = fakeTimers();
  const io = {
    write: (text) => output.push(text),
    isTTY,
    timers,
    resolveValidCurrent: () => null,
    ensurePrerequisites: async () => calls.push('ensure'),
    fetchPackageMetadata: async (version, opts) => {
      calls.push('metadata');
      assert.equal(version, 'test-version');
      assert.equal(typeof opts.onProgress, 'function');
      opts.onProgress(12, 100);
      for (const timer of timers.callbacks.values()) timer.fn();
      return { dist: { tarball: 'https://example.invalid/pkg.tgz', integrity: 'unused' } };
    },
    fetchWithIntegrity: async (_url, _integrity, opts) => {
      calls.push('tarball');
      assert.equal(typeof opts.onProgress, 'function');
      opts.onProgress(42, null);
      for (const timer of timers.callbacks.values()) timer.fn();
      if (failTar) throw new Error('download failed');
      return Buffer.from('fake tar');
    },
    execFileSync: (_cmd, args) => {
      fs.mkdirSync(path.join(args[3], 'bin'), { recursive: true });
      fs.writeFileSync(path.join(args[3], 'bin', 'opencode'), 'fake');
    },
    applyPatchelf: () => {},
    verifyLocal: () => {},
    swapCurrent: () => calls.push('swap'),
  };
  return { io, output, calls, timers };
}

test('notifies before ensure and ticks each fetch stage on stderr with progress', async () => {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  const { io, output, calls, timers } = makeIo({ isTTY: true });
  await setup('test-version', io);
  assert.deepEqual(calls, ['ensure', 'metadata', 'tarball', 'swap']);
  assert.match(output[0], /needed once per version/);
  assert.ok(output.findIndex((s) => s.includes('Fetching package information')) > 0);
  assert.ok(output.some((s) => s.includes('12 of 100 bytes received (12%)')));
  assert.ok(output.some((s) => s.includes('Downloading')));
  assert.ok(output.some((s) => s.includes('42 bytes received; total size unknown')));
  assert.ok(output.some((s) => s.includes('received 42 bytes')));
  assert.ok(output.at(-1).includes('is ready'));
  assert.ok(output.filter((s) => s.startsWith('\r')).length >= 4);
  assert.equal(timers.callbacks.size, 0);
});

test('non-TTY ticker is newline based and download failure never prints ready', async () => {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  const { io, output, timers } = makeIo({ failTar: true });
  await assert.rejects(setup('test-version', io), /download failed/);
  assert.ok(output.some((s) => s.includes('Fetching package information:')));
  assert.ok(output.some((s) => s.includes('Downloading:')));
  assert.ok(output.every((s) => !s.startsWith('\r')));
  assert.ok(output.every((s) => !s.includes('is ready')));
  assert.equal(timers.callbacks.size, 0);
});

test('ticker continues while metadata and tarball deliver no data on TTY and non-TTY', async () => {
  for (const isTTY of [true, false]) {
    fs.rmSync(CACHE_DIR, { recursive: true, force: true });
    const { io, output, timers } = makeIo({ isTTY });
    let release;
    io.fetchPackageMetadata = () => new Promise((resolve) => { release = resolve; });
    const pending = setup('test-version', io);
    await new Promise((resolve) => setImmediate(resolve));
    const timer = [...timers.callbacks.values()][0];
    assert.equal(timer.ms, isTTY ? 1000 : 30000);
    timer.fn();
    assert.ok(output.some((line) => line.includes('no data for 0s')));
    release({ dist: { tarball: 'https://example.invalid/pkg.tgz', integrity: 'unused' } });
    await pending;

    fs.rmSync(CACHE_DIR, { recursive: true, force: true });
    const second = makeIo({ isTTY });
    let releaseTar;
    second.io.fetchWithIntegrity = () => new Promise((resolve) => { releaseTar = resolve; });
    const secondPending = setup('test-version', second.io);
    await new Promise((resolve) => setImmediate(resolve));
    const tarTimer = [...second.timers.callbacks.values()][0];
    tarTimer.fn();
    assert.ok(second.output.some((line) => line.includes('Downloading:')));
    releaseTar(Buffer.from('fake tar'));
    await secondPending;
    assert.equal(second.timers.callbacks.size, 0);
  }
});

test('ensure runs after notice and before any ticker starts', async () => {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  const { io, output, timers, calls } = makeIo();
  let continueEnsure;
  io.ensurePrerequisites = () => new Promise((resolve) => { calls.push('ensure-start'); continueEnsure = resolve; });
  const pending = setup('test-version', io);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(output[0], /needed once per version/);
  assert.deepEqual(calls, ['ensure-start']);
  assert.equal(timers.callbacks.size, 0);
  continueEnsure();
  await pending;
});

test('content-length present and absent are both rendered correctly', async () => {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  const withLength = makeIo();
  await setup('test-version', withLength.io);
  assert.ok(withLength.output.some((line) => line.includes('12 of 100 bytes received (12%)')));
  assert.ok(withLength.output.some((line) => line.includes('42 bytes received; total size unknown')));
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  const withoutLength = makeIo();
  withoutLength.io.fetchPackageMetadata = async (_version, opts) => {
    opts.onProgress(12, null);
    for (const timer of withoutLength.timers.callbacks.values()) timer.fn();
    return { dist: { tarball: 'https://example.invalid/pkg.tgz', integrity: 'unused' } };
  };
  await setup('test-version', withoutLength.io);
  assert.ok(withoutLength.output.some((line) => line.includes('12 bytes received; total size unknown')));
});

test('extract, patch, verify, and swap failures stop tickers and never print ready', async (t) => {
  const stages = [
    ['extract', (io) => { io.execFileSync = () => { throw new Error('extract failed'); }; }],
    ['patch', (io) => { io.applyPatchelf = () => { throw new Error('patch failed'); }; }],
    ['verify', (io) => { io.verifyLocal = () => { throw new Error('verify failed'); }; }],
    ['swap', (io) => { io.swapCurrent = () => { throw new Error('swap failed'); }; }],
  ];
  for (const [stage, configure] of stages) await t.test(stage, async () => {
    fs.rmSync(CACHE_DIR, { recursive: true, force: true });
    const { io, output, timers } = makeIo();
    configure(io);
    await assert.rejects(setup('test-version', io), new RegExp(`${stage} failed`));
    assert.equal(timers.callbacks.size, 0);
    assert.ok(output.every((line) => !line.includes('is ready')));
  });
});

test('setup progress is written only to stderr and never to stdout', async () => {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  const { io, output } = makeIo();
  const stdout = [];
  const original = process.stdout.write;
  process.stdout.write = function (chunk) { stdout.push(String(chunk)); return true; };
  try { await setup('test-version', io); } finally { process.stdout.write = original; }
  assert.deepEqual(stdout, []);
  assert.ok(output.length > 0);
});

test('valid current returns without any notification or ticker', async () => {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  const { io, output, calls, timers } = makeIo();
  io.resolveValidCurrent = () => '/existing/valid';
  assert.equal(await setup('test-version', io), '/existing/valid');
  assert.deepEqual(output, []);
  assert.deepEqual(calls, []);
  assert.equal(timers.callbacks.size, 0);
});

test('invalid current emits notice and proceeds with setup', async () => {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  const { io, output, calls } = makeIo();
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.symlinkSync(path.join(CACHE_DIR, 'missing-install'), path.join(CACHE_DIR, 'current'));
  await setup('test-version', io);
  assert.match(output[0], /needed once per version/);
  assert.ok(calls.includes('ensure'));
});

test('download failure cleans tmp and dst, launcher explains retry, and same HOME succeeds on retry', async () => {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  const { io, timers } = makeIo({ failTar: true });
  const failed = await setup('test-version', io).catch((error) => error);
  assert.match(failed.message, /download failed/);
  assert.equal(timers.callbacks.size, 0);
  const installs = path.join(CACHE_DIR, 'installs');
  assert.deepEqual(fs.readdirSync(installs), []);

  const { main } = require('../bin/opencode-termux');
  const launcherOutput = [];
  const exitCodes = [];
  await main({ args: ['--version'], setup: async () => { throw failed; }, write: (s) => launcherOutput.push(s), exit: (c) => exitCodes.push(c) });
  assert.deepEqual(exitCodes, [1]);
  assert.match(launcherOutput.join(''), /download failed/);
  assert.match(launcherOutput.join(''), /Try running the command again/);

  const retry = makeIo();
  await setup('test-version', retry.io);
  assert.ok(retry.output.at(-1).includes('is ready'));
});
