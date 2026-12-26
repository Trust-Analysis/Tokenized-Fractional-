/**
 * CSV Export Utility for Transaction History
 * Handles filtering by date range and triggering browser CSV download.
 */
import { formatCsvCell, formatCsvTextCell } from './csvSafety';

export const MAX_CSV_EXPORT_ROWS = 100_000;
export const CSV_EXPORT_CHUNK_SIZE = 2_500;

export function assertCSVExportRange(rowCount, maxRows = MAX_CSV_EXPORT_ROWS) {
  if (typeof rowCount === "number" && Number.isFinite(rowCount) && rowCount > maxRows) {
    throw new RangeError(
      `CSV export range (${rowCount} rows) exceeds maximum limit of ${maxRows} rows. Narrow your date range or filters.`,
    );
  }
}

function formatTransactionRow(tx) {
  const txDate = tx.date || tx.timestamp || tx.created_at || new Date().toISOString();
  const assetName = tx.assetName || tx.asset_name || tx.name || "Unknown Asset";
  const action = (tx.action || "buy").toLowerCase();
  const shares = tx.shares || tx.amount || 0;
  const pricePerShare = tx.pricePerShare || tx.price_per_share || tx.price || 0;
  const total = tx.total || (Number(shares) * Number(pricePerShare)) || 0;
  const hash = tx.hash || tx.transactionHash || tx.tx_hash || "N/A";

  return [
    formatCsvTextCell(new Date(txDate).toLocaleString()),
    formatCsvTextCell(assetName),
    formatCsvTextCell(action.toUpperCase()),
    formatCsvCell(shares),
    formatCsvCell(pricePerShare),
    formatCsvCell(total),
    formatCsvTextCell(hash),
  ].join(",");
}


export function exportTransactionsToCSV(transactions, dateRange = null) {
  if (!transactions || transactions.length === 0) {
    alert('No transaction history available to export.');
    return;
  }

  // Limit export to currently filtered date range if one is active
  let filtered = transactions;
  if (dateRange && (dateRange.startDate || dateRange.endDate)) {
    const start = dateRange.startDate ? new Date(dateRange.startDate) : null;
    const end = dateRange.endDate ? new Date(dateRange.endDate) : null;

    filtered = transactions.filter(tx => {
      const txDate = new Date(tx.date || tx.timestamp || tx.created_at);
      if (isNaN(txDate.getTime())) return true;
      if (start && txDate < start) return false;
      if (end && txDate > end) return false;
      return true;
    });
  }

  if (filtered.length === 0) {
    alert('No transactions match the selected date range.');
    return;
  }

  assertCSVExportRange(filtered.length, dateRange?.maxRows ?? MAX_CSV_EXPORT_ROWS);

  // Acceptance Criteria Columns: date, asset name, action (buy/sell), shares, price per share, total, transaction hash
  const headers = ['Date', 'Asset Name', 'Action', 'Shares', 'Price Per Share', 'Total', 'Transaction Hash'];
  const chunkSize = dateRange?.chunkSize ?? CSV_EXPORT_CHUNK_SIZE;
  const blobParts = [headers.join(',') + '\n'];

  for (let i = 0; i < filtered.length; i += chunkSize) {
    const slice = filtered.slice(i, i + chunkSize);
    blobParts.push(slice.map(formatTransactionRow).join('\n') + '\n');
  }

  const blob = new Blob(blobParts, { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', `transaction_history_${new Date().toISOString().slice(0, 10)}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export async function exportTransactionsToCSVChunked(fetchPage, options = {}) {
  const maxRows = options.maxRows ?? MAX_CSV_EXPORT_ROWS;
  const chunkSize = options.chunkSize ?? CSV_EXPORT_CHUNK_SIZE;
  const headers = ['Date', 'Asset Name', 'Action', 'Shares', 'Price Per Share', 'Total', 'Transaction Hash'];
  const blobParts = [headers.join(',') + '\n'];
  let offset = 0;
  let total = 0;

  while (true) {
    const remaining = maxRows - total;
    if (remaining <= 0) break;
    const page = await fetchPage(offset, Math.min(chunkSize, remaining));
    const rows = Array.isArray(page?.rows) ? page.rows : (Array.isArray(page) ? page : []);
    if (rows.length === 0) break;
    total += rows.length;
    assertCSVExportRange(total, maxRows);
    blobParts.push(rows.map(formatTransactionRow).join('\n') + '\n');
    if (page?.hasMore === false || rows.length < chunkSize) break;
    offset += rows.length;
  }

  return new Blob(blobParts, { type: 'text/csv;charset=utf-8;' });
}
