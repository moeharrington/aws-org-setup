import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AGENTCORE_STARTER_RELEASE } from '../config/agentcore';
import {
  CODEARTIFACT_DOMAIN_NAME,
  CODEARTIFACT_NPM_SCOPE,
  codeArtifactNpmEndpoint,
  codeArtifactNpmHost,
  landingZoneConfig,
} from '../config/landing-zone';

// Builds deterministic starter seed ZIPs and `manifest.json` under the active release directory. Starters pull
// `@lz/agentcore-constructs` from the shared CodeArtifact registry (no vendored tarballs). Pass `--lockfiles` (with
// `AWS_PROFILE=lz-admin`) to refresh starter lockfiles against CodeArtifact.

const ROOT = resolve(__dirname, '..');
const CONSTRUCTS_DIR = join(ROOT, 'packages', 'agentcore-constructs');
const STARTERS_DIR = join(ROOT, 'starters', 'agentcore');
const RELEASE_DIR = join(ROOT, 'starters', 'releases', AGENTCORE_STARTER_RELEASE);
const PATTERNS = ['governed-mcp', 'user-context-agent', 'event-driven-agent', 'approval-agent'] as const;
const EXCLUDED = new Set(['node_modules', 'cdk.out', '.cdk.staging', '_bundle', 'release-manifest.json', 'vendor']);

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const constructsPkg = JSON.parse(readFileSync(join(CONSTRUCTS_DIR, 'package.json'), 'utf8'));
const registry = codeArtifactNpmEndpoint(landingZoneConfig);
const host = codeArtifactNpmHost(landingZoneConfig.managementAccountId, landingZoneConfig.homeRegion);

const stage = mkdtempSync(join(tmpdir(), 'lz-starters-'));
try {
  mkdirSync(RELEASE_DIR, { recursive: true });
  const refreshLockfiles = process.argv.includes('--lockfiles');
  const onlyArg = process.argv.find((a) => a.startsWith('--pattern='))?.split('=')[1];
  let userConfig: string | undefined;

  const ensureAuthConfig = () => {
    if (userConfig) return userConfig;
    const token = execFileSync(
      'aws',
      [
        'codeartifact', 'get-authorization-token',
        '--domain', CODEARTIFACT_DOMAIN_NAME,
        '--domain-owner', landingZoneConfig.managementAccountId,
        '--region', landingZoneConfig.homeRegion,
        '--query', 'authorizationToken',
        '--output', 'text',
      ],
      { encoding: 'utf8' },
    ).trim();
    userConfig = join(stage, 'user.npmrc');
    writeFileSync(userConfig, `${CODEARTIFACT_NPM_SCOPE}:registry=${registry}\n//${host}:_authToken=${token}\n`);
    return userConfig;
  };

  const startersManifest: Record<string, { zip: string; sha256: string }> = {};
  const libraryVersions = new Set<string>();
  const recordStarter = (pattern: string, zipName: string, zipPath: string) => {
    const lockfile = JSON.parse(execFileSync('unzip', ['-p', zipPath, 'package-lock.json'], { encoding: 'utf8' }));
    const version = lockfile.packages?.[`node_modules/${constructsPkg.name}`]?.version;
    if (!version) throw new Error(`${zipName} does not pin ${constructsPkg.name} in its lockfile`);
    libraryVersions.add(version);
    startersManifest[pattern] = { zip: zipName, sha256: sha256(zipPath) };
  };

  for (const pattern of PATTERNS) {
    const starterDir = join(STARTERS_DIR, pattern);
    const zipName = `${pattern}.zip`;
    const zipPath = join(RELEASE_DIR, zipName);
    if (onlyArg && onlyArg !== pattern && existsSync(zipPath)) {
      recordStarter(pattern, zipName, zipPath);
      continue;
    }
    rmSync(join(starterDir, 'vendor'), { recursive: true, force: true });
    writeFileSync(join(starterDir, '.npmrc'), `${CODEARTIFACT_NPM_SCOPE}:registry=${registry}\n`);

    const lockPath = join(starterDir, 'package-lock.json');
    const hasLock = existsSync(lockPath);
    const legacyLock = hasLock && readFileSync(lockPath, 'utf8').includes('file:vendor/');
    const lockNeedsRefresh = refreshLockfiles || !hasLock || legacyLock;

    const starterPkgPath = join(starterDir, 'package.json');
    const starterPkg = JSON.parse(readFileSync(starterPkgPath, 'utf8'));
    if (lockNeedsRefresh && starterPkg.dependencies?.[constructsPkg.name] !== constructsPkg.version) {
      starterPkg.dependencies[constructsPkg.name] = constructsPkg.version;
      writeFileSync(starterPkgPath, `${JSON.stringify(starterPkg, null, 2)}\n`);
    }

    if (lockNeedsRefresh) {
      if (legacyLock) rmSync(lockPath);
      execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', '--no-progress'], {
        cwd: starterDir,
        stdio: 'inherit',
        env: { ...process.env, NPM_CONFIG_USERCONFIG: ensureAuthConfig() },
      });
    }

    const zipStage = join(stage, `seed-${pattern}`);
    cpSync(starterDir, zipStage, {
      recursive: true,
      filter: (src) => {
        const base = src.split('/').pop()!;
        return !EXCLUDED.has(base) && !base.startsWith('cdk.out.');
      },
    });
    execFileSync('find', [zipStage, '-exec', 'touch', '-d', '1980-01-01T00:00:00Z', '{}', '+']);
    const files: string[] = [];
    const walk = (dir: string, prefix = '') => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(join(dir, entry.name), rel);
        else files.push(rel);
      }
    };
    walk(zipStage);
    rmSync(zipPath, { force: true });
    execFileSync('zip', ['-X', '-q', zipPath, ...files], { cwd: zipStage });
    recordStarter(pattern, zipName, zipPath);
  }

  const versions = [...libraryVersions].sort();
  const manifest = {
    version: AGENTCORE_STARTER_RELEASE,
    library: { package: constructsPkg.name, ...(versions.length === 1 ? { version: versions[0] } : { versions }), registry },
    starters: startersManifest,
  };
  writeFileSync(join(RELEASE_DIR, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(JSON.stringify(manifest, null, 2));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
