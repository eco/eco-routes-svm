import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const maintenance = /^releases\/((?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\.x$/;
const stableVersion = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\.(0|[1-9]\d*)$/;

export function verifyRelease(_config, { cwd, branch, lastRelease, nextRelease, env }) {
  const baseline = lastRelease.version ?? '';
  const { version } = nextRelease;

  if (env.PLANNED_VERSION !== undefined && (version !== env.PLANNED_VERSION || baseline !== env.PLANNED_BASELINE)) {
    throw new Error(`Release ${baseline || '(first release)'} -> ${version} differs from the build plan`);
  }

  const next = version.match(stableVersion);
  const previous = baseline.match(stableVersion);
  const maintenanceLine = branch.name.match(maintenance)?.[1];
  const isPatch = previous && next && previous[1] === next[1] && BigInt(next[2]) === BigInt(previous[2]) + 1n;

  if (branch.name !== 'main' && !(maintenanceLine && isPatch && next[1] === maintenanceLine)) {
    throw new Error(`${branch.name} requires a patch on its own line from a reachable version tag; got ${baseline || '(no tag)'} -> ${version}`);
  }

  if (branch.name === 'main' && isPatch && remoteRef(cwd, `refs/heads/releases/${next[1]}.x`)) {
    throw new Error(`releases/${next[1]}.x owns patches for ${next[1]}; release there or advance main to a new line`);
  }

  if (remoteRef(cwd, `refs/tags/v${version}`)) {
    throw new Error(`Version tag v${version} already exists`);
  }
}

function releaseBranches(cwd, name) {
  if (name === 'main') return [name];

  const line = name.match(maintenance)[1];
  const tags = execFileSync('git', [
    'tag', '--merged', 'refs/remotes/origin/main', '--sort=-version:refname',
  ], { cwd, encoding: 'utf8' });
  const mainLine = tags.split('\n').find((tag) => tag.startsWith('v') && stableVersion.test(tag.slice(1)))
    ?.slice(1).match(stableVersion)[1];

  // Stock maintenance ranges cannot patch main's current line. Older lines must remain
  // maintenance branches so the GitHub publisher does not mark their patches as Latest.
  return line === mainLine ? [name] : ['main', { name, range: `${line}.x`, channel: false }];
}

function previousLine(cwd, branch, version, baseline) {
  const line = baseline.match(stableVersion)?.[1];

  if (branch !== 'main' || !line || version.match(stableVersion)[1] === line) {
    return;
  }

  const ref = `refs/heads/releases/${line}.x`;

  if (remoteRef(cwd, ref)) return;

  const tags = execFileSync('gh', [
    'api', '--paginate', `repos/${process.env.GITHUB_REPOSITORY}/releases?per_page=100`,
    '--jq', '.[] | select(.draft == false and .prerelease == false) | .tag_name',
  ], { cwd, encoding: 'utf8' });
  let latestPatch = -1n;
  let hasPublishedStableRelease = false;

  for (const tag of tags.split('\n')) {
    const published = tag.startsWith('v') && tag.slice(1).match(stableVersion);

    if (!published) continue;
    hasPublishedStableRelease = true;
    if (published[1] !== line) continue;

    const patch = BigInt(published[2]);
    if (patch > latestPatch) latestPatch = patch;
  }

  if (latestPatch < 0n) {
    if (baseline === '0.1.0' && !hasPublishedStableRelease) {
      console.error('::notice::v0.1.0 is a bootstrap tag, not a published release; no maintenance branch is needed.');
      return;
    }

    throw new Error(`No published stable release for ${ref.slice('refs/heads/'.length)}; cannot freeze the previous line`);
  }

  const tagRef = `refs/tags/v${line}.${latestPatch}`;
  execFileSync('git', ['fetch', '--quiet', '--no-tags', 'origin', tagRef], { cwd });
  const sha = execFileSync('git', ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], { cwd, encoding: 'utf8' }).trim();

  return { ref, sha };
}

function remoteRef(cwd, ref) {
  const refs = execFileSync('git', ['ls-remote', '--refs', 'origin', ref], { cwd, encoding: 'utf8' });

  return refs.split('\n').find((line) => line.split('\t')[1] === ref)?.split('\t')[0];
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [command, ref, version, baseline] = process.argv.slice(2);
  const name = ref.replace(/^refs\/heads\//, '');

  if (ref !== `refs/heads/${name}` || (name !== 'main' && !maintenance.test(name))) {
    throw new Error(`Release must run from main or an exact releases/X.Y.x branch; got ${ref}`);
  }

  switch (command) {
    case 'branches':
      writeFileSync(process.env.GITHUB_OUTPUT, `branches=${JSON.stringify(releaseBranches(process.cwd(), name))}\n`, { flag: 'a' });
      break;
    case 'verify':
      verifyRelease({}, {
        cwd: process.cwd(), branch: { name }, lastRelease: { version: baseline }, nextRelease: { version }, env: {},
      });
      break;
    case 'previous-line': {
      const line = previousLine(process.cwd(), name, version, baseline);
      if (line) console.log(JSON.stringify(line));
      break;
    }
    default:
      throw new Error(`Unknown release policy command: ${command}`);
  }
}
