import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Packs `@lz/agentcore-constructs` into each starter's `vendor/` directory and builds deterministic starter seed ZIPs
// and `manifest.json` under `starters/releases/v1/`. Pass `--lockfiles` to regenerate starter lockfiles.

const ROOT = resolve(__dirname, '..');
const CONSTRUCTS_DIR = join(ROOT, 'packages', 'agentcore-constructs');
const STARTERS_DIR = join(ROOT, 'starters', 'agentcore');
const RELEASE_VERSION = 'v1';
const RELEASE_DIR = join(ROOT, 'starters', 'releases', RELEASE_VERSION);
const PATTERNS = ['governed-mcp', 'user-context-agent', 'event-driven-agent'] as const;
const EXCLUDED = new Set(['node_modules', 'cdk.out', '.cdk.staging', '_bundle', 'release-manifest.json']);

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

const stage = mkdtempSync(join(tmpdir(), 'lz-starters-'));
try {
  // 1. Compile and `npm pack` @lz/agentcore-constructs so standalone starters have JS + .d.ts without root workspace links.
  const pkgStage = join(stage, 'constructs');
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
  const pkgJson = JSON.parse(readFileSync(join(CONSTRUCTS_DIR, 'package.json'), 'utf8'));
  writeFileSync(
    join(pkgStage, 'package.json'),
    `${JSON.stringify({ ...pkgJson, private: false, main: 'index.js', types: 'index.d.ts' }, null, 2)}\n`,
  );
  const tarballName = execFileSync('npm', ['pack', '--quiet'], { cwd: pkgStage, encoding: 'utf8' }).trim();
  const tarballPath = join(pkgStage, tarballName);

  // 2. Copy tarball into each starter's vendor/, ensure package-lock.json is up to date, and build deterministic seed ZIPs.
  mkdirSync(RELEASE_DIR, { recursive: true });
  const refreshLockfiles = process.argv.includes('--lockfiles');
  const startersManifest: Record<string, { zip: string; sha256: string }> = {};

  for (const pattern of PATTERNS) {
    const starterDir = join(STARTERS_DIR, pattern);
    const vendorDir = join(starterDir, 'vendor');
    mkdirSync(vendorDir, { recursive: true });
    copyFileSync(tarballPath, join(vendorDir, tarballName));

    const lockPath = join(starterDir, 'package-lock.json');
    if (refreshLockfiles) rmSync(lockPath, { force: true });
    if (!existsSync(lockPath)) {
      execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], {
        cwd: starterDir,
        stdio: 'inherit',
      });
    } else {
      const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
      const entry = lock.packages?.['node_modules/@lz/agentcore-constructs'];
      if (entry) entry.integrity = `sha512-${createHash('sha512').update(readFileSync(tarballPath)).digest('base64')}`;
      writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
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
    const zipName = `${pattern}.zip`;
    const zipPath = join(RELEASE_DIR, zipName);
    rmSync(zipPath, { force: true });
    execFileSync('zip', ['-X', '-q', zipPath, ...files], { cwd: zipStage });
    startersManifest[pattern] = { zip: zipName, sha256: sha256(zipPath) };
  }

  const manifest = {
    version: RELEASE_VERSION,
    library: { tarball: tarballName, sha256: sha256(tarballPath) },
    starters: startersManifest,
  };
  writeFileSync(join(RELEASE_DIR, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(JSON.stringify(manifest, null, 2));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
