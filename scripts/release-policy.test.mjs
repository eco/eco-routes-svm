import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { verifyRelease } from './release-policy.mjs';

const policy = fileURLToPath(new URL('./release-policy.mjs', import.meta.url));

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

function releaseApi(cwd, pages) {
  writeFileSync(join(cwd, 'gh'), `#!/bin/sh
set -eu
case "$*" in
  "api --paginate repos/test/repo/releases?per_page=100 --jq "*)
    [ "$RELEASE_PAGES" != null ] || { echo "API unavailable" >&2; exit 69; }
    printf "%s" "$RELEASE_PAGES" | jq -c '.[]' | jq -r 'map({draft: false, prerelease: false} + .) | '"$5"
    ;;
  "api --method POST repos/test/repo/git/refs --input -") cat >> gh-post-body ;;
  *) echo "Unexpected gh invocation: $*" >&2; exit 64 ;;
esac
`, { mode: 0o755 });
  return {
    PATH: `${cwd}:${process.env.PATH}`,
    GITHUB_REPOSITORY: 'test/repo',
    RELEASE_PAGES: JSON.stringify(pages),
  };
}

function freeze(cwd, pages, branch = 'main', version = '2.5.0', baseline = '2.4.7') {
  const output = execFileSync(process.execPath, [policy, 'previous-line', `refs/heads/${branch}`, version, baseline], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...releaseApi(cwd, pages) },
  });
  return output ? JSON.parse(output) : undefined;
}

const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');

function runStep(name, cwd, env) {
  const script = workflow.split(`\n      - name: ${name}\n`)[1].split('\n      - name:')[0]
    .split('\n        run: |\n')[1];
  return spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
    cwd, encoding: 'utf8', env: { ...process.env, ...env },
  });
}

test('a real dispatch with nothing to publish fails, but a dry run reports no release', (t) => {
  const { cwd } = fixture(t);
  const summary = join(cwd, 'summary');
  const run = (dryRun) => runStep('Summarize no release', cwd, {
    DRY_RUN: dryRun, GITHUB_STEP_SUMMARY: summary,
  });
  const real = run('false');
  assert.equal(real.status, 1);
  assert.match(real.stdout, /No new release to publish/);
  assert.equal(run('true').status, 0);
  assert.match(readFileSync(summary, 'utf8'), /No release/);
});

test('publication freezes the previous line before writing either tag', () => {
  const freeze = workflow.indexOf('\n      - name: Freeze superseded maintenance line\n');
  assert.ok(freeze >= 0 && freeze < workflow.indexOf('\n      - name: Tag program IDs\n'));
  assert.ok(freeze < workflow.indexOf('\n      - name: Release\n'));
});

test('dry run and publish share one pinned semantic-release action', () => {
  const actions = [...workflow.matchAll(/uses: cycjimmy\/semantic-release-action@(\S+)/g)];
  assert.equal(actions.length, 2);
  assert.match(actions[0][1], /^[0-9a-f]{40}$/);
  assert.equal(actions[1][1], actions[0][1]);
});

test('only the current stable main line uses single-branch planning', (t) => {
  const { cwd, git } = fixture(t);
  const branches = (name) => {
    const output = join(cwd, 'output');
    writeFileSync(output, '');
    execFileSync(process.execPath, [policy, 'branches', `refs/heads/${name}`], {
      cwd, env: { ...process.env, GITHUB_OUTPUT: output },
    });
    return JSON.parse(readFileSync(output, 'utf8').trim().split('=')[1]);
  };
  git('tag', 'v2.5.0-rc.1');
  git('switch', '--detach', 'v2.4.7');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'fix: other line');
  git('tag', 'v3.0.0');
  assert.deepEqual(branches('main'), ['main']);
  assert.deepEqual(branches('releases/2.4.x'), ['releases/2.4.x']);
  assert.deepEqual(branches('releases/2.3.x'), [
    'main', { name: 'releases/2.3.x', range: '2.3.x', channel: false },
  ]);
});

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
  for (const [version, baseline] of [['2.5.0', '2.4.7'], ['3.0.0', '2.4.7'], ['1.0.0', null]]) {
    assert.throws(() => verify(cwd, 'releases/2.4.x', version, baseline), /requires a patch/);
  }
  verify(cwd, 'releases/2.3.x', '2.3.10', '2.3.9');
  assert.throws(() => verify(cwd, 'releases/2.4.x', '2.3.10', '2.3.9'), /requires a patch on its own line/);
});

test('global version tags block collisions and real release must match the build plan', (t) => {
  const { cwd, git } = fixture(t);
  git('push', 'origin', 'HEAD:refs/tags/v2.4.8');
  assert.throws(() => verify(cwd, 'releases/2.4.x', '2.4.8'), /v2\.4\.8 already exists/);
  assert.throws(() => verify(cwd, 'main', '2.5.0', '2.4.7', {
    PLANNED_VERSION: '2.4.8', PLANNED_BASELINE: '2.4.7',
  }), /differs from the build plan/);
});

test('the freeze step posts the highest published source tag on promotion and never on a patch', (t) => {
  const { cwd, git } = fixture(t);
  git('switch', '--detach', 'v2.4.7');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'fix: hotfix');
  const latestHead = git('rev-parse', 'HEAD');
  git('push', 'origin', 'HEAD:refs/tags/v2.4.10');
  git('switch', 'main');
  const pages = [
    [{ tag_name: 'v2.4.19', draft: true }, { tag_name: 'v2.40.99' }, { tag_name: 'v2.4.9' }],
    [{ tag_name: 'v2.4.10' }, { tag_name: 'v2.4.22-rc.1' }, { tag_name: 'v2.4.25', prerelease: true }],
  ];
  mkdirSync(join(cwd, 'scripts'));
  copyFileSync(policy, join(cwd, 'scripts', 'release-policy.mjs'));
  const api = releaseApi(cwd, pages);
  const run = (version) => runStep('Freeze superseded maintenance line', cwd, {
    ...api, GITHUB_REF: 'refs/heads/main', VERSION: version, BASELINE: '2.4.7',
  });
  const posted = join(cwd, 'gh-post-body');
  const patch = run('2.4.8');
  assert.equal(patch.status, 0, patch.stderr);
  assert.throws(() => readFileSync(posted), { code: 'ENOENT' });

  const promotion = run('2.5.0');
  assert.equal(promotion.status, 0, promotion.stderr);
  assert.deepEqual(JSON.parse(readFileSync(posted, 'utf8')), {
    ref: 'refs/heads/releases/2.4.x', sha: latestHead,
  });
});

test('only a fresh repository with the documented bootstrap tag may skip a tagged line', (t) => {
  const { cwd, git } = fixture(t);
  git('push', 'origin', 'HEAD:refs/tags/v0.1.0');
  assert.equal(freeze(cwd, [[]], 'main', '0.2.0', '0.1.0'), undefined);
  assert.throws(() => freeze(cwd, [[{ tag_name: 'v0.2.0' }]], 'main', '0.2.0', '0.1.0'), /No published stable release for releases\/0\.1\.x/);
  assert.throws(() => freeze(cwd, [[{ tag_name: 'v2.4.7', draft: true }]]), /No published stable release for releases\/2\.4\.x/);
  assert.throws(() => freeze(cwd, [[{ tag_name: 'v2.4.8' }]]), /couldn't find remote ref refs\/tags\/v2\.4\.8/);
  assert.throws(() => freeze(cwd, null), /API unavailable/);
});

test('freeze skips non-promotions and preserves an existing maintenance branch', (t) => {
  const { cwd, git } = fixture(t);
  assert.equal(freeze(cwd, [], 'main', '2.4.8'), undefined);
  assert.equal(freeze(cwd, [], 'main', '1.0.0', ''), undefined);
  assert.equal(freeze(cwd, [], 'releases/2.4.x', '2.4.8'), undefined);
  git('push', 'origin', 'HEAD:refs/heads/releases/2.4.x');
  assert.equal(freeze(cwd, [[{ tag_name: 'v2.4.10' }]]), undefined);
  assert.equal(git('ls-remote', 'origin', 'refs/heads/releases/2.4.x').split('\t')[0], git('rev-parse', 'HEAD'));
});
