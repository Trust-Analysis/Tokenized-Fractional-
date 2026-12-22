process.env.NODE_ENV = 'test';

import { jest } from '@jest/globals';
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough, Readable } from 'stream';

// ---------------------------------------------------------------------------
// Mock child_process.spawn before importing backup.js so pg_dump is never
// executed and we can inspect exactly what it would have been given.
// ---------------------------------------------------------------------------
function fakePgDumpProcess() {
  const proc = new EventEmitter();
  proc.stdout = Readable.from(['-- PostgreSQL database dump\n']);
  proc.stderr = new PassThrough();
  proc.stdout.on('end', () => setImmediate(() => proc.emit('close', 0)));
  return proc;
}

const mockSpawn = jest.fn(() => fakePgDumpProcess());
jest.unstable_mockModule('child_process', () => ({ spawn: mockSpawn }));

const { createBackup, pgDumpInvocation } = await import('../backup.js');

const PASSWORD = 's3cr3t/p@ss';
const URL_WITH_CREDS = `postgresql://rwa_user:${encodeURIComponent(PASSWORD)}@db.internal:6543/rwa_prod?sslmode=require`;

let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'backup-pgdump-test-'));
  mockSpawn.mockClear();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('pgDumpInvocation', () => {
  test('moves every connection detail into PG* environment variables', () => {
    const { args, env } = pgDumpInvocation(URL_WITH_CREDS, { PATH: '/usr/bin', DATABASE_URL: URL_WITH_CREDS });

    expect(args).toEqual(['--no-owner', '--no-privileges']);
    expect(env).toMatchObject({
      PATH: '/usr/bin',
      PGHOST: 'db.internal',
      PGPORT: '6543',
      PGUSER: 'rwa_user',
      PGPASSWORD: PASSWORD,
      PGDATABASE: 'rwa_prod',
      PGSSLMODE: 'require',
    });
    expect(env.DATABASE_URL).toBeUndefined();
  });

  test('does not echo the URL when it cannot be parsed', () => {
    expect(() => pgDumpInvocation(`not a url ${PASSWORD}`, {})).toThrow(
      /^DATABASE_URL is not a valid PostgreSQL connection URL$/
    );
  });
});

describe('createBackup with PostgreSQL', () => {
  test('spawns pg_dump with no password or credentialed URL in argv', async () => {
    const config = {
      backendDir: root,
      backupDir: join(root, 'backups'),
      dataFiles: [],
      databaseUrl: URL_WITH_CREDS,
      retentionDays: 35,
      retentionMax: 60,
      retentionMonthlyDays: 365,
      s3: null,
    };

    const { manifest } = await createBackup(config, { now: new Date('2026-06-30T03:00:00.000Z') });
    expect(manifest.members.map((m) => m.name)).toEqual(['database.sql.gz']);

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const [command, argv, options] = mockSpawn.mock.calls[0];
    expect(command).toBe('pg_dump');

    const joined = argv.join(' ');
    expect(joined).not.toContain(PASSWORD);
    expect(joined).not.toContain(encodeURIComponent(PASSWORD));
    expect(joined).not.toMatch(/postgres(ql)?:\/\//);
    expect(joined).not.toContain('rwa_user');

    expect(options.env.PGPASSWORD).toBe(PASSWORD);
    expect(options.env.PGUSER).toBe('rwa_user');
    expect(options.env.PGDATABASE).toBe('rwa_prod');
  });
});
