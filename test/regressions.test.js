'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'white-python.js');

function withTempHome(run) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-reg-'));
  const prev = process.env.WHITE_PYTHON_HOME;
  process.env.WHITE_PYTHON_HOME = home;
  for (const k of Object.keys(require.cache)) delete require.cache[k];
  try {
    return run(home);
  } finally {
    process.env.WHITE_PYTHON_HOME = prev;
    for (const k of Object.keys(require.cache)) delete require.cache[k];
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function runCli(args, { home, input, timeout } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: timeout || 8000,
    input,
    env: { ...process.env, WHITE_PYTHON_HOME: home },
  });
}

test('package main resolves instead of throwing MODULE_NOT_FOUND', () => {
  const loaded = require('..');
  assert.ok(loaded.windows, 'require("white-python") should export the window helpers');
  assert.strictEqual(typeof loaded.windows.openWindows, 'function');
});

test('a missing custom browser throws instead of crashing on an unhandled spawn error', async () => {
  await withTempHome(async (home) => {
    const { writeConfig } = require('../src/config');
    const { openWindows } = require('../src/windows');
    writeConfig({ browser: '/definitely/not/a/browser', openDelayMs: 0 });
    assert.throws(
      () => openWindows({ sessionId: 'missing-bin', reason: 'test' }),
      /Could not start browser/
    );
    // The spawn error arrives on a later tick. An unhandled listener would
    // crash this process before the assertion below.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(fs.existsSync(home));
  });
});

test('CLI open reports a missing browser without dumping an unhandled exception', () => {
  withTempHome((home) => {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ browser: '/definitely/not/a/browser', openDelayMs: 0 })
    );
    const result = runCli(['open', '--session', 'cli-missing'], { home });
    assert.notStrictEqual(result.status, 0);
    assert.match(result.stderr + result.stdout, /Could not start browser/);
    assert.doesNotMatch(result.stderr, /Unhandled 'error' event/);
  });
});

test('a delay-0 start hook still exits 0 when the browser cannot be spawned', () => {
  withTempHome((home) => {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ browser: '/definitely/not/a/browser', openDelayMs: 0 })
    );
    const result = runCli(['hook', 'start'], {
      home,
      input: '{"session_id":"hook-missing"}\n',
    });
    assert.strictEqual(result.status, 0, `hook exited ${result.status}: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /Unhandled 'error' event/);
  });
});

test('wrap still returns the child exit code when the browser cannot be spawned', () => {
  withTempHome((home) => {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ browser: '/definitely/not/a/browser', openDelayMs: 0 })
    );
    const result = runCli(['wrap', '--', process.execPath, '-e', 'process.exit(7)'], { home });
    assert.strictEqual(result.status, 7, `wrap exited ${result.status}: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /Unhandled 'error' event/);
  });
});

test('an unreadable config.json does not stop wrap from running the command', () => {
  withTempHome((home) => {
    fs.writeFileSync(path.join(home, 'config.json'), '{not json');
    const result = runCli(['wrap', '--', process.execPath, '-e', 'process.stdout.write("ran")'], {
      home,
    });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /ran/);
  });
});

test('inspectConfig reports a corrupt config file instead of throwing', () => {
  withTempHome((home) => {
    fs.writeFileSync(path.join(home, 'config.json'), '{not json');
    const { inspectConfig, readConfig } = require('../src/config');
    const inspected = inspectConfig();
    assert.ok(inspected.warnings.some((w) => /not valid JSON/.test(w)));
    assert.deepStrictEqual(readConfig().feeds, ['tiktok', 'instagram', 'youtube']);
  });
});

test('non-numeric screen and inset values never reach layout as NaN', () => {
  const { normalizeConfig, DEFAULTS } = require('../src/config');
  const { computeLayout } = require('../src/layout');

  const screen = normalizeConfig({ ...DEFAULTS, screen: { width: 'abc', height: 10 } });
  assert.strictEqual(screen.config.screen, null);
  assert.ok(screen.warnings.some((w) => w.startsWith('screen:')));

  const insets = normalizeConfig({ ...DEFAULTS, insets: { top: 'abc' } });
  assert.strictEqual(insets.config.insets, null);
  const rects = computeLayout({
    screen: { width: 1920, height: 1080 },
    count: 3,
    insets: insets.config.insets,
  });
  assert.ok(rects.every((r) => Number.isFinite(r.y) && Number.isFinite(r.height)));
});

test('closeOn values that are not booleans fall back to the defaults', () => {
  const { normalizeConfig, DEFAULTS } = require('../src/config');
  const { config, warnings } = normalizeConfig({
    ...DEFAULTS,
    closeOn: { question: 'maybe', done: 'false' },
  });
  assert.strictEqual(config.closeOn.question, true);
  assert.strictEqual(config.closeOn.done, false);
  assert.ok(warnings.some((w) => w.startsWith('closeOn.question:')));
});

test('a live pid that is not our browser does not count as an open window', () => {
  withTempHome((home) => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
      stdio: 'ignore',
    });
    try {
      const state = require('../src/state');
      const profileDir = path.join(home, 'profiles', 'tiktok');
      state.updateSession('recycled', {
        sessionId: 'recycled',
        openedAt: Date.now(),
        windows: [{ feed: 'tiktok', pid: child.pid, profileDir }],
      });

      const recorded = state.getSession('recycled').windows[0];
      if (state.commandLineOf(child.pid) !== null) {
        assert.strictEqual(state.isOurWindow(recorded), false);
      }

      const { closeWindows, openWindows } = require('../src/windows');
      const closed = closeWindows({ sessionId: 'recycled', reason: 'test' });
      assert.strictEqual(closed.closed, 0);
      assert.doesNotThrow(() => process.kill(child.pid, 0), 'close must not kill a foreign pid');

      const after = state.getSession('recycled');
      assert.deepStrictEqual((after && after.windows) || [], [], 'a recycled pid must not stay on record');

      // Reopening must not be blocked by the recycled pid. Use a missing
      // browser so the test never launches a real window.
      const { writeConfig } = require('../src/config');
      writeConfig({ browser: '/definitely/not/a/browser' });
      state.updateSession('recycled', {
        sessionId: 'recycled',
        windows: [{ feed: 'tiktok', pid: child.pid, profileDir }],
      });
      if (state.commandLineOf(child.pid) !== null) {
        assert.throws(
          () => openWindows({ sessionId: 'recycled', reason: 'test' }),
          /Could not start browser/,
          'a foreign live pid must not be treated as already-open'
        );
      }
    } finally {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
  });
});

test('timing out on the state lock does not steal it from the holder', () => {
  withTempHome((home) => {
    const state = require('../src/state');
    const lock = path.join(home, '.state.lock');
    fs.mkdirSync(lock, { recursive: true });
    state.withLock(() => 'unlocked-write', { timeoutMs: 80, staleMs: 10000 });
    assert.ok(fs.existsSync(lock), 'a waiter that timed out must leave the holder lock in place');
    fs.rmdirSync(lock);
  });
});

test('status prunes a recycled pid instead of reporting it as alive', () => {
  withTempHome((home) => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
      stdio: 'ignore',
    });
    try {
      const state = require('../src/state');
      state.updateSession('stale-status', {
        sessionId: 'stale-status',
        openedAt: Date.now(),
        windows: [{ feed: 'tiktok', pid: child.pid, profileDir: path.join(home, 'profiles', 'tiktok') }],
      });
      if (state.commandLineOf(child.pid) === null) return;
      const { status } = require('../src/windows');
      const snap = status();
      const session = snap.sessions.find((s) => s.sessionId === 'stale-status');
      assert.ok(!session || session.windows.length === 0, 'status must drop a pid that is not our browser');
    } finally {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
  });
});
