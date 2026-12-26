import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { neutralizeCsvFormula, formatCsvTextCell, formatCsvCell } from '../utils/csvSafety';
import { exportTransactionsToCSV } from '../utils/csvExport';
import { buildPriceHistoryCsv } from '../utils/priceHistoryExport';
import { useFavoritesStore } from '../store/useFavoritesStore';

const NativeBlob = globalThis.Blob;
let capturedCsv = '';
let blobConstructed = false;

function MockBlob(parts, options) {
  blobConstructed = true;
  capturedCsv = parts.join('');
  return new NativeBlob(parts, options);
}

function mockDownloadEnvironment() {
  capturedCsv = '';
  blobConstructed = false;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:mock');
  URL.revokeObjectURL = vi.fn();
  globalThis.Blob = MockBlob;
  return () => {
    globalThis.Blob = NativeBlob;
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  };
}

describe('CSV formula injection protection (#1204)', () => {
  it.each([
    ['=', '=SUM(A1:A2)'],
    ['+', '+2+5'],
    ['-', '-2+5'],
    ['@', '@SUM(A1:A2)'],
    ['tab', '\t=1+1'],
    ['CR', '\r=1+1'],
  ])('prefixes text starting with %s with a single quote', (_label, payload) => {
    const safe = neutralizeCsvFormula(payload);
    expect(safe).toBe(`'${payload}`);
    expect(formatCsvTextCell(payload)).toBe(`"'${payload.replace(/"/g, '""')}"`);
  });

  it('leaves ordinary text unchanged and still escapes quotes', () => {
    expect(neutralizeCsvFormula('Solar Farm')).toBe('Solar Farm');
    expect(neutralizeCsvFormula('say "hi"')).toBe('say "hi"');
    expect(formatCsvTextCell('say "hi"')).toBe('"say ""hi"""');
    expect(neutralizeCsvFormula(null)).toBe('');
    expect(neutralizeCsvFormula(undefined)).toBe('');
  });

  it('keeps finite numbers numeric for CSV consumers', () => {
    expect(formatCsvCell(-5)).toBe('-5');
    expect(formatCsvCell(0)).toBe('0');
    expect(formatCsvCell('=1+1')).toBe("'=1+1");
    expect(formatCsvCell('a,b')).toBe('"a,b"');
  });

  it('neutralises malicious asset names in transaction CSV export', () => {
    const restore = mockDownloadEnvironment();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    try {
      exportTransactionsToCSV([
        {
          date: '2026-03-04T10:00:00.000Z',
          assetName: '=HYPERLINK("http://evil","click")',
          action: 'buy',
          shares: 2,
          pricePerShare: 100,
          total: 200,
          hash: '+cmd|calc',
        },
      ]);
    } finally {
      restore();
      clickSpy.mockRestore();
    }

    const dataRow = capturedCsv.split('\n')[1];
    expect(dataRow).toContain(`"'=HYPERLINK(""http://evil"",""click"")"`);
    expect(dataRow).toContain(`"'+cmd|calc"`);
    expect(dataRow).toContain(',2,100,200,');
  });

  it('neutralises watchlist CSV exports', () => {
    useFavoritesStore.setState({
      walletAddress: null,
      favorites: [
        {
          contractId: '=C1',
          title: '@Evil Asset',
          location: '-Location',
          assetType: '+Type',
          pricePerShare: 100,
          availableShares: 5,
        },
      ],
      categories: [],
      notifications: [],
    });

    const csv = useFavoritesStore.getState().exportWatchlist('csv');
    const row = csv.split('\n')[1];

    expect(row).toContain(`"'=C1"`);
    expect(row).toContain(`"'@Evil Asset"`);
    expect(row).toContain(`"'-Location"`);
    expect(row).toContain(`"'+Type"`);
  });

  it('neutralises price-history CSV exports while preserving negative numbers', () => {
    const csv = buildPriceHistoryCsv([
      { date: '=cmd', price: 1.5, volume: 10, change: -0.5, changePercent: -25 },
    ]);
    const row = csv.split('\n')[1];

    expect(row.startsWith(`'=cmd,1.5,10,-0.5,-25`)).toBe(true);
  });
});

describe('CSV export download wiring', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows an alert and does not create a blob for empty transactions', () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const restore = mockDownloadEnvironment();

    try {
      exportTransactionsToCSV([]);
    } finally {
      restore();
    }

    expect(alertSpy).toHaveBeenCalledWith('No transaction history available to export.');
    expect(blobConstructed).toBe(false);
  });
});

describe('CSV export range cap and 100k performance (#1271)', () => {
  it('throws a clear RangeError when export exceeds MAX_CSV_EXPORT_ROWS', () => {
    expect(() => assertCSVExportRange(MAX_CSV_EXPORT_ROWS + 1)).toThrow(/exceeds maximum limit/i);
  });

  it('streams 100k rows across paginated chunks within budget', async () => {
    const start = performance.now();
    const totalRows = 100_000;
    const pageSize = 5_000;

    const blob = await exportTransactionsToCSVChunked(
      async (offset, limit) => {
        if (offset >= totalRows) return { rows: [], hasMore: false };
        const count = Math.min(limit, totalRows - offset);
        const rows = Array.from({ length: count }, (_, i) => ({
          date: '2026-12-01T00:00:00.000Z',
          assetName: `Asset-${(offset + i) % 50}`,
          action: 'buy',
          shares: 1,
          pricePerShare: 10,
          total: 10,
          hash: `0x${offset + i}`,
        }));
        return { rows, hasMore: offset + count < totalRows };
      },
      { chunkSize: pageSize, maxRows: totalRows },
    );

    const elapsedMs = performance.now() - start;
    expect(blob.size).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(10_000);
  });
});
