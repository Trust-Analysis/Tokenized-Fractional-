import {
  createAsset,
  deleteAsset,
  getAsset,
  importAssets,
  loadAssets,
  patchAsset,
  saveAsset,
} from '../src/repositories/assetRepository.js';
import { closeDatabase, initDatabase } from '../src/services/database.js';
import { parseAssetFile, parseArgs } from '../scripts/import-assets.js';

describe('asset repository', () => {
  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    await initDatabase('test');
  });

  beforeEach(async () => {
    const { getDatabase } = await import('../src/services/database.js');
    await getDatabase()('assets').del();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  test('persists arbitrary metadata and preserves the contract ID key', async () => {
    const metadata = { title: 'Coffee Farm', status: 'approved', extra: { verified: true } };
    await saveAsset('C123', metadata);

    await expect(getAsset('C123')).resolves.toEqual(metadata);
    await expect(loadAssets()).resolves.toEqual({ C123: metadata });
  });

  test('supports create-only conflicts and deletion', async () => {
    await expect(createAsset('C123', { title: 'First' })).resolves.toBe(true);
    await expect(createAsset('C123', { title: 'Second' })).resolves.toBe(false);
    await expect(deleteAsset('C123')).resolves.toBe(1);
    await expect(getAsset('C123')).resolves.toBeNull();
  });

  test('merges concurrent metadata patches without losing fields', async () => {
    await saveAsset('C123', { title: 'Initial', location: 'Initial location' });

    await Promise.all([
      patchAsset('C123', { title: 'Updated title' }),
      patchAsset('C123', { location: 'Updated location' }),
    ]);

    await expect(getAsset('C123')).resolves.toMatchObject({
      title: 'Updated title',
      location: 'Updated location',
    });
  });

  test('imports multiple records atomically and updates matching IDs', async () => {
    await importAssets({ C123: { title: 'Imported' }, C456: { title: 'Second' } });
    await importAssets({ C123: { title: 'Updated' } });
    await expect(loadAssets()).resolves.toEqual({
      C123: { title: 'Updated' },
      C456: { title: 'Second' },
    });
  });
});

describe('legacy asset importer input', () => {
  test('requires a file and only imports when explicitly applied', () => {
    expect(() => parseArgs([])).toThrow('--file');
    expect(parseArgs(['--file', 'legacy.json'])).toEqual({ file: 'legacy.json', apply: false });
    expect(parseArgs(['--file', 'legacy.json', '--apply']).apply).toBe(true);
  });

  test('rejects invalid legacy JSON shapes', () => {
    expect(() => parseAssetFile('[]')).toThrow('object keyed by contract ID');
    expect(() => parseAssetFile('{"C123":null}')).toThrow('Invalid asset record');
  });
});
