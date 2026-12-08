import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CODEARTIFACT_DOMAIN_NAME,
  CODEARTIFACT_NPM_SCOPE,
  CODEARTIFACT_REPOSITORY_NAME,
  codeArtifactNpmEndpoint,
  codeArtifactNpmHost,
  landingZoneConfig,
} from '../config/landing-zone';

// Compiles `@lz/agentcore-constructs` and publishes it to the shared CodeArtifact npm repository (`lz/packages`) if
// that version is not already published. Run with management credentials (`AWS_PROFILE=lz-admin`).

const ROOT = resolve(__dirname, '..');
const CONSTRUCTS_DIR = join(ROOT, 'packages', 'agentcore-constructs');
const { managementAccountId: owner, homeRegion: region } = landingZoneConfig;
const registry = codeArtifactNpmEndpoint(landingZoneConfig);
const host = codeArtifactNpmHost(owner, region);

const pkgJson = JSON.parse(readFileSync(join(CONSTRUCTS_DIR, 'package.json'), 'utf8'));
const packageName = pkgJson.name.replace(/^@[^/]+\//, '');
const version: string = pkgJson.version;

// Check whether this version already exists in CodeArtifact.
let alreadyPublished = false;
try {
  const out = execFileSync(
    'aws',
    [
      'codeartifact', 'list-package-versions',
      '--domain', CODEARTIFACT_DOMAIN_NAME,
      '--domain-owner', owner,
      '--repository', CODEARTIFACT_REPOSITORY_NAME,
      '--region', region,
      '--format', 'npm',
      '--namespace', CODEARTIFACT_NPM_SCOPE.replace(/^@/, ''),
      '--package', packageName,
      '--query', 'versions[?status==`Published`].version',
      '--output', 'json',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  alreadyPublished = (JSON.parse(out) as string[]).includes(version);
} catch {
  // Package does not exist yet in the repository.
}

if (alreadyPublished) {
  console.log(JSON.stringify({ package: pkgJson.name, version, status: 'already-published', registry }));
  process.exit(0);
}

const token = execFileSync(
  'aws',
  [
    'codeartifact', 'get-authorization-token',
    '--domain', CODEARTIFACT_DOMAIN_NAME,
    '--domain-owner', owner,
    '--region', region,
    '--query', 'authorizationToken',
    '--output', 'text',
  ],
  { encoding: 'utf8' },
).trim();

const stage = mkdtempSync(join(tmpdir(), 'lz-publish-'));
try {
  const pkgStage = join(stage, 'pkg');
  mkdirSync(pkgStage, { recursive: true });
  execFileSync(
    join(ROOT, 'node_modules', '.bin', 'tsc'),
    [
      '--target', 'ES2022',
      '--module', 'NodeNext',
      '--moduleResolution', 'NodeNext',
      '--declaration',
      '--strict',
      '--esModuleInterop',
      '--skipLibCheck',
      '--outDir', pkgStage,
      '--rootDir', join(CONSTRUCTS_DIR, 'src'),
      ...readdirSync(join(CONSTRUCTS_DIR, 'src')).filter((f) => f.endsWith('.ts')).map((f) => join(CONSTRUCTS_DIR, 'src', f)),
    ],
    { stdio: 'inherit' },
  );
  writeFileSync(
    join(pkgStage, 'package.json'),
    `${JSON.stringify({ ...pkgJson, private: false, main: 'index.js', types: 'index.d.ts', publishConfig: { registry } }, null, 2)}\n`,
  );
  const userConfig = join(stage, 'user.npmrc');
  writeFileSync(userConfig, `${CODEARTIFACT_NPM_SCOPE}:registry=${registry}\n//${host}:_authToken=${token}\n`);
  execFileSync('npm', ['publish', '--no-progress'], {
    cwd: pkgStage,
    stdio: 'inherit',
    env: { ...process.env, NPM_CONFIG_USERCONFIG: userConfig },
  });
  console.log(JSON.stringify({ package: pkgJson.name, version, status: 'published', registry }));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
