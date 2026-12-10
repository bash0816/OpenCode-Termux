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

const clock = { now: 1_700_000_000_000 };

function useClock() {
  const real = Date.now;
  Date.now = () => clock.now;
  return () => { Date.now = real; };
}

function tick(timers) {
  for (const timer of timers.callbacks.values()) timer.fn();
}

// The tarball stage reports (bytes, total) once, then never delivers more data.
function holdTarball(io, bytes, total) {
  let release;
  io.fetchWithIntegrity = (_url, _integrity, opts) => {
    opts.onProgress(bytes, total);
    return new Promise((resolve) => { release = () => resolve(Buffer.from('fake tar')); });
  };
  return () => release();
}

// Minimal terminal model: CR returns to column 0, LF starts the next row, and
// printable characters overwrite cells. A character written in the last column
// leaves the cursor pending, so the next printable character wraps. The width is
// read at write time. A shrinking resize reflows the display at once, as a real
// terminal does: rows joined by a soft wrap form one logical line, each logical
// line is re-wrapped at the new width, and the cursor moves to the end of the last
// row of its own logical line. A grow does not reflow.
function makeTerminal(getColumns) {
  const rows = [[]];
  const soft = new Set(); // rows whose end wrapped into the next row
  let row = 0;
  let col = 0;
  let pendingWrap = false;
  let cols = getColumns();
  const newRow = (wrapped) => {
    if (wrapped) soft.add(row);
    row += 1; col = 0; pendingWrap = false; rows[row] = rows[row] ?? [];
  };
  const reflow = (width) => {
    const logical = [];
    let first = 0;
    for (let r = 0; r < rows.length; r += 1) {
      if (!soft.has(r)) { logical.push([first, r]); first = r + 1; }
    }
    const newRows = [];
    const newSoft = new Set();
    let cursor = null;
    for (const [start, end] of logical) {
      const cells = [];
      for (let r = start; r <= end; r += 1) cells.push(...Array.from(rows[r], (c) => c ?? ' '));
      const chunks = [];
      for (let i = 0; i < cells.length; i += width) chunks.push(cells.slice(i, i + width));
      if (chunks.length === 0) chunks.push([]);
      chunks.forEach((chunk, k) => {
        newRows.push(chunk);
        if (k < chunks.length - 1) newSoft.add(newRows.length - 1);
      });
      if (row >= start && row <= end) {
        const last = chunks.at(-1);
        const lastIndex = newRows.length - 1;
        cursor = last.length >= width
          ? { row: lastIndex, col: width - 1, pending: true }
          : { row: lastIndex, col: last.length, pending: false };
      }
    }
    rows.splice(0, rows.length, ...newRows);
    soft.clear();
    for (const r of newSoft) soft.add(r);
    row = cursor.row; col = cursor.col; pendingWrap = cursor.pending;
  };
  return {
    write(text) {
      for (const ch of text) {
        if (ch === '\r') { col = 0; pendingWrap = false; }
        else if (ch === '\n') newRow(false);
        else {
          if (pendingWrap) newRow(true);
          rows[row][col] = ch;
          if (col + 1 >= getColumns()) pendingWrap = true; else col += 1;
        }
      }
    },
    resize(width) {
      if (width < cols) reflow(width);
      cols = width;
    },
    lines() { return rows.map((cells) => Array.from(cells, (c) => c ?? ' ').join('').trimEnd()); },
  };
}

function lastRow(terminal) {
  return terminal.lines().filter((line) => line.length > 0).at(-1) ?? '';
}

function makeIo({ failTar = false, isTTY = false, columns = 80 } = {}) {
  const output = [];
  const calls = [];
  const timers = fakeTimers();
  let width = columns;
  const terminal = makeTerminal(() => width);
  const io = {
    write: (text) => { output.push(text); terminal.write(text); },
    isTTY,
    timers,
    getColumns: () => width,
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
  return { io, output, calls, timers, terminal, setColumns: (value) => { width = value; terminal.resize(value); } };
}

test('notifies before ensure and ticks each fetch stage on stderr with progress', async () => {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  const { io, output, calls, timers } = makeIo({ isTTY: true });
  await setup('test-version', io);
  assert.deepEqual(calls, ['ensure', 'metadata', 'tarball', 'swap']);
  assert.match(output[0], /needed once per version/);
  assert.ok(output.findIndex((s) => s.includes('Fetching package information')) > 0);
  assert.ok(output.some((s) => /Info 12% idle \d+s/.test(s)));
  assert.ok(output.some((s) => s.includes('Downloading')));
  assert.ok(output.some((s) => /Download 42B idle \d+s/.test(s)));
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
    assert.ok(output.some((line) => (isTTY ? /Info 0B idle 0s/ : /no data for 0s/).test(line)));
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
    assert.ok(second.output.some((line) => (isTTY ? /Download 0B idle 0s/ : /Downloading: 0s; 0 bytes received/).test(line)));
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

test('TTY ticker fits every width for known and unknown totals', async () => {
  for (const width of [30, 40, 80, 200]) {
    for (const total of [100, null]) {
      fs.rmSync(CACHE_DIR, { recursive: true, force: true });
      const restore = useClock();
      try {
        const { io, terminal, timers } = makeIo({ isTTY: true, columns: width });
        const releaseTar = holdTarball(io, 42, total);
        const pending = setup('test-version', io);
        await new Promise((resolve) => setImmediate(resolve));
        clock.now += 1000;
        tick(timers);
        const row = lastRow(terminal);
        const label = `width=${width} total=${total} row=${JSON.stringify(row)}`;
        assert.ok(row.length <= width - 1, label);
        assert.ok(row.includes('42'), label);
        if (width <= 40) assert.match(row, /idle \d+s/, label);
        releaseTar();
        await pending;
        assert.equal(timers.callbacks.size, 0);
      } finally {
        restore();
      }
    }
  }
});

test('compact TTY ticker keeps idle seconds visible and updating at 30 and 40 columns', async () => {
  for (const width of [30, 40]) {
    fs.rmSync(CACHE_DIR, { recursive: true, force: true });
    const restore = useClock();
    try {
      const { io, terminal, timers } = makeIo({ isTTY: true, columns: width });
      const releaseTar = holdTarball(io, 42, null);
      const pending = setup('test-version', io);
      await new Promise((resolve) => setImmediate(resolve));
      clock.now += 5000;
      tick(timers);
      assert.match(lastRow(terminal), /idle 5s/, `width=${width}`);
      clock.now += 25000;
      tick(timers);
      assert.match(lastRow(terminal), /idle 30s/, `width=${width}`);
      releaseTar();
      await pending;
    } finally {
      restore();
    }
  }
});

function displayedLines(terminal) {
  const lines = terminal.lines();
  while (lines.length > 0 && lines.at(-1) === '') lines.pop();
  return lines;
}

// widths[0] is the starting width; each later width is a shrink applied after the
// previous one. After each shrink the terminal reflows, the old display is snapshotted,
// and five ticks follow. Every tick must add exactly one new line below the old display,
// keep the old rows unchanged, and leave the final line as a clean compact progress row.
function runShrinkChain(widths) {
  return async () => {
    fs.rmSync(CACHE_DIR, { recursive: true, force: true });
    const restore = useClock();
    try {
      const { io, terminal, timers, setColumns } = makeIo({ isTTY: true, columns: widths[0] });
      const releaseTar = holdTarball(io, 42, 100);
      const pending = setup('test-version', io);
      await new Promise((resolve) => setImmediate(resolve));
      tick(timers);
      for (const width of widths.slice(1)) {
        setColumns(width);
        const old = displayedLines(terminal);
        for (let step = 1; step <= 5; step += 1) {
          clock.now += 1_000_000;
          tick(timers);
          const lines = displayedLines(terminal);
          const where = `width=${width} step=${step}`;
          assert.equal(lines.length, old.length + 1, `line count grew wrongly; ${where}`);
          assert.deepEqual(lines.slice(0, old.length), old, `old display altered; ${where}`);
          const last = lastRow(terminal);
          assert.match(last, /^Download 42% idle \d+s( \d+s)?$/, where);
          assert.ok(last.length <= width, `leftover or overflow; ${where}: ${JSON.stringify(last)}`);
        }
      }
      releaseTar();
      await pending;
      // The final message wraps onto several rows at narrow widths. Rejoin the rows it
      // occupies. The terminal model trims spaces at wrap points, so compare without whitespace.
      const finalMessage = 'OpenCode test-version is ready';
      const finalRows = displayedLines(terminal).slice(-Math.ceil(finalMessage.length / widths.at(-1)));
      assert.equal(finalRows.join('').replace(/\s/g, ''), finalMessage.replace(/\s/g, ''));
    } finally {
      restore();
    }
  };
}

test('shrinking from 80 to 30 columns starts the next progress update on a new line and overwrites it in place', runShrinkChain([80, 30]));

test('shrinking from 80 to 30 to 25 columns keeps the same rules at each step', runShrinkChain([80, 30, 25]));

test('growing from 30 to 80 columns shows the full text on the next update', async () => {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  const { io, terminal, timers, setColumns } = makeIo({ isTTY: true, columns: 30 });
  const releaseTar = holdTarball(io, 42, 100);
  const pending = setup('test-version', io);
  await new Promise((resolve) => setImmediate(resolve));
  tick(timers);
  assert.match(lastRow(terminal), /idle \d+s/);
  setColumns(80);
  tick(timers);
  assert.ok(lastRow(terminal).includes('42 of 100 bytes received (42%)'), lastRow(terminal));
  releaseTar();
  await pending;
  assert.equal(lastRow(terminal), 'OpenCode test-version is ready');
});

test('download failure at 30 columns ends with the failure line and never prints ready', async () => {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  const { io, terminal, timers } = makeIo({ isTTY: true, columns: 30, failTar: true });
  await assert.rejects(setup('test-version', io), /download failed/);
  assert.equal(lastRow(terminal), 'Downloading: received 42 bytes');
  assert.ok(terminal.lines().every((line) => !line.includes('is ready')));
  assert.equal(timers.callbacks.size, 0);
});

test('non-TTY output at 30 columns contains no carriage returns', async () => {
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  const { io, output } = makeIo({ isTTY: false, columns: 30 });
  await setup('test-version', io);
  assert.ok(output.length > 0);
  assert.ok(output.every((s) => !s.includes('\r')));
  assert.ok(output.at(-1).includes('is ready'));
});
