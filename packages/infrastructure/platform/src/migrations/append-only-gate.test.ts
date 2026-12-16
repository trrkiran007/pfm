// I7 exit fix pass (owner ruling R67, tenancy review T-n4; CLAUDE.md section 6 "Never edit a merged migration"): the CI gate
// infra/ci/migrations-append-only.sh fails when any migration file changed since the last release tag other than by being added.
// Exercised on a throwaway git repository (no network, no Docker).
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(__dirname, '../../../../../infra/ci/migrations-append-only.sh');
const DIR = 'infra/db/migrations';
let repo = '';

function git(...args: string[]) {
  execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
}
function write(name: string, body: string) {
  writeFileSync(join(repo, DIR, name), body);
}
/** A repository with two migrations released as v0.1.0-i1, then whatever `change` does, committed. */
function repoWith(change: () => void) {
  repo = mkdtempSync(join(tmpdir(), 'ps-migrations-gate-'));
  mkdirSync(join(repo, DIR), { recursive: true });
  git('init', '-q');
  git('config', 'user.email', 'gate@example.test');
  git('config', 'user.name', 'Gate Test');
  git('config', 'commit.gpgsign', 'false');
  write('0001_a.sql', 'SELECT 1;\n');
  write('0002_b.sql', 'SELECT 2;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'release');
  git('tag', 'v0.1.0-i1');
  change();
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', 'change');
}
const gate = (...args: string[]) => spawnSync('bash', [SCRIPT, ...args], { cwd: repo, encoding: 'utf8' });

afterEach(() => {
  if (repo) rmSync(repo, { recursive: true, force: true });
  repo = '';
});

describe('R67 / T-n4 the append-only migrations gate', () => {
  it('T-n4: added migrations since the last release pass (and so does no change)', () => {
    repoWith(() => write('0003_c.sql', 'SELECT 3;\n'));
    const r = gate();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('v0.1.0-i1');
  });

  it('T-n4: a modified, deleted or renamed released migration fails the gate and is named', () => {
    for (const [change, code] of [
      [() => write('0001_a.sql', 'SELECT 10;\n'), 'M'],
      [() => rmSync(join(repo, DIR, '0002_b.sql')), 'D'],
      [() => renameSync(join(repo, DIR, '0002_b.sql'), join(repo, DIR, '0002_renamed.sql')), 'R'],
    ] as const) {
      repoWith(change);
      const r = gate();
      expect(r.status, code).toBe(1);
      expect(r.stderr, code).toMatch(new RegExp(`^${code}`, 'm'));
      rmSync(repo, { recursive: true, force: true });
      repo = '';
    }
  });

  it('T-n4: an explicit base ref is honoured; an unknown one fails closed', () => {
    repoWith(() => write('0001_a.sql', 'SELECT 10;\n'));
    expect(gate('HEAD').status).toBe(0);
    expect(gate('no-such-ref').status).toBe(2);
  });
});
