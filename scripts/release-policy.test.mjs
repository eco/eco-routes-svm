import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { previousLine, verifyRelease } from './release-policy.mjs';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'release-policy-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
  git('init', '-b', 'main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'seed');
  git('init', '--bare', 'remote.git');
  git('remote', 'add', 'origin', './remote.git');
  git('tag', 'v2.4.7');
  git('push', 'origin', 'main', 'refs/tags/v2.4.7');
  return { cwd, git };
}

function verify(cwd, name, version, baseline = '2.4.7', env = {}) {
  return verifyRelease({}, {
    cwd, branch: { name }, lastRelease: { version: baseline }, nextRelease: { version }, env,
  });
}

test('main can patch until the exact maintenance ref exists, then can only advance lines', (t) => {
  const { cwd, git } = fixture(t);
  git('push', 'origin', 'HEAD:refs/heads/releases/2.4.x-backup', 'HEAD:refs/heads/nested/refs/heads/releases/2.4.x');
  verify(cwd, 'main', '2.4.8');
  git('push', 'origin', 'HEAD:refs/heads/releases/2.4.x');
  assert.throws(() => verify(cwd, 'main', '2.4.8'), /releases\/2\.4\.x owns/);
  verify(cwd, 'main', '2.5.0');
  verify(cwd, 'main', '3.0.0');
  git('remote', 'set-url', 'origin', './absent.git');
  assert.throws(() => verify(cwd, 'main', '2.4.8'), /ls-remote/);
});

test('maintenance can only patch a reachable baseline from its own line', (t) => {
  const { cwd } = fixture(t);
  verify(cwd, 'releases/2.4.x', '2.4.8');
  for (const [version, baseline] of [['2.5.0', '2.4.7'], ['3.0.0', '2.4.7'], ['2.4.1', '2.3.9'], ['1.0.0', null]]) {
    assert.throws(() => verify(cwd, 'releases/2.4.x', version, baseline), /requires a patch/);
  }
});

test('global version tags block collisions and real release must match the build plan', (t) => {
  const { cwd, git } = fixture(t);
  git('push', 'origin', 'HEAD:refs/tags/v2.4.8');
  assert.throws(() => verify(cwd, 'releases/2.4.x', '2.4.8'), /v2\.4\.8 already exists/);
  assert.throws(() => verify(cwd, 'main', '2.5.0', '2.4.7', {
    PLANNED_VERSION: '2.4.8', PLANNED_BASELINE: '2.4.7',
  }), /differs from the build plan/);
});

test('line promotion freezes only the prior main line and never moves an existing branch', (t) => {
  const { cwd, git } = fixture(t);
  assert.equal(previousLine(cwd, 'main', '2.4.8', '2.4.7'), undefined);
  assert.equal(previousLine(cwd, 'main', '1.0.0', ''), undefined);
  assert.equal(previousLine(cwd, 'releases/2.4.x', '2.4.8', '2.4.7'), undefined);
  const priorHead = git('rev-parse', 'v2.4.7');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'feat: promote');
  assert.deepEqual(previousLine(cwd, 'main', '2.5.0', '2.4.7'), {
    ref: 'refs/heads/releases/2.4.x', sha: priorHead,
  });
  git('push', 'origin', 'HEAD:refs/heads/releases/2.4.x');
  assert.equal(previousLine(cwd, 'main', '3.0.0', '2.4.7'), undefined);
  assert.equal(git('ls-remote', 'origin', 'refs/heads/releases/2.4.x').split('\t')[0], git('rev-parse', 'HEAD'));
});
