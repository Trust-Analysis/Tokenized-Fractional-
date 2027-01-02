// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

import { getDatabase, initDatabase } from '../services/database.js';

let databaseInitialization;

async function database() {
  if (databaseInitialization) return databaseInitialization;
  try {
    return getDatabase();
  } catch (error) {
    if (error.message !== 'Database not initialized. Call initDatabase() first.') throw error;
    if (!databaseInitialization) {
      const environment = process.env.NODE_ENV === 'test'
        ? 'test'
        : process.env.NODE_ENV === 'production'
          ? 'production'
          : 'development';
      databaseInitialization = initDatabase(environment);
    }
    return databaseInitialization;
  }
}

function decodeMetadata(metadata) {
  if (typeof metadata === 'string') return JSON.parse(metadata);
  return metadata || {};
}

function textProjection(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function decodeRow(row) {
  const metadata = decodeMetadata(row.metadata);
  if (Object.keys(metadata).length > 0) return metadata;
  return {
    ...(row.name ? { title: row.name } : {}),
    ...(row.symbol ? { symbol: row.symbol } : {}),
    ...(row.description ? { description: row.description } : {}),
    ...(row.image_url ? { imageUrl: row.image_url } : {}),
    ...(row.asset_type ? { assetType: row.asset_type } : {}),
    ...(row.total_value !== null && row.total_value !== undefined
      ? { totalValuation: String(row.total_value) }
      : {}),
    ...(row.currency ? { currency: row.currency } : {}),
  };
}

function toRow(contractId, metadata) {
  const totalValue = metadata.totalValuation ? Number(metadata.totalValuation) : null;
  return {
    contract_id: contractId,
    name: textProjection(metadata.title) || textProjection(metadata.name) || contractId,
    symbol: textProjection(metadata.symbol),
    description: textProjection(metadata.description),
    image_url: textProjection(metadata.imageUrl),
    asset_type: textProjection(metadata.assetType),
    total_value: Number.isFinite(totalValue) ? totalValue : null,
    currency: textProjection(metadata.currency) || 'USD',
    metadata,
  };
}

/**
 * Read the complete asset collection in the legacy keyed-object shape.
 * The table's metadata JSON retains fields not represented by dedicated columns.
 */
export async function loadAssets() {
  const db = await database();
  const rows = await db('assets').select(
    'contract_id',
    'name',
    'symbol',
    'description',
    'image_url',
    'asset_type',
    'total_value',
    'currency',
    'metadata',
  );
  return Object.fromEntries(rows.map((row) => [row.contract_id, decodeRow(row)]));
}

export async function getAsset(contractId) {
  const db = await database();
  const row = await db('assets').where({ contract_id: contractId }).first(
    'name',
    'symbol',
    'description',
    'image_url',
    'asset_type',
    'total_value',
    'currency',
    'metadata',
  );
  return row ? decodeRow(row) : null;
}

export async function saveAsset(contractId, metadata) {
  const db = await database();
  const row = toRow(contractId, metadata);
  await db('assets')
    .insert(row)
    .onConflict('contract_id')
    .merge({ ...row, updated_at: db.fn.now() });
}

export async function patchAsset(contractId, patch) {
  const db = await database();
  const client = db.client.config.client;
  const metadataPatch = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  );
  const metadata = client === 'better-sqlite3'
    ? db.raw(
      `json_set(COALESCE(metadata, '{}'), ${
        Object.keys(metadataPatch).map(() => '?, json(?)').join(', ')
      })`,
      Object.entries(metadataPatch).flatMap(([key, value]) => [
        `$.${key}`,
        JSON.stringify(value),
      ]),
    )
    : db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(metadataPatch)]);
  const updates = { metadata, updated_at: db.fn.now() };

  if ('title' in patch) {
    updates.name = textProjection(patch.title) || contractId;
  }
  if ('symbol' in patch) updates.symbol = textProjection(patch.symbol);
  if ('description' in patch) updates.description = textProjection(patch.description);
  if ('imageUrl' in patch) updates.image_url = textProjection(patch.imageUrl);
  if ('assetType' in patch) updates.asset_type = textProjection(patch.assetType);
  if ('totalValuation' in patch) {
    const totalValue = patch.totalValuation ? Number(patch.totalValuation) : null;
    updates.total_value = Number.isFinite(totalValue) ? totalValue : null;
  }
  if ('currency' in patch) updates.currency = textProjection(patch.currency) || 'USD';

  return db('assets').where({ contract_id: contractId }).update(updates);
}

export async function createAsset(contractId, metadata) {
  const db = await database();
  const rows = await db('assets')
    .insert(toRow(contractId, metadata))
    .onConflict('contract_id')
    .ignore()
    .returning('contract_id');
  return Array.isArray(rows) ? rows.length > 0 : rows > 0;
}

export async function deleteAsset(contractId) {
  const db = await database();
  return db('assets').where({ contract_id: contractId }).del();
}

/**
 * Replace the asset collection atomically. Prefer the single-asset methods for
 * request mutations; this bulk operation is for controlled maintenance only.
 */
export async function replaceAssets(assets) {
  const db = await database();
  await db.transaction(async (trx) => {
    await trx('assets').del();
    const rows = Object.entries(assets).map(([contractId, metadata]) =>
      toRow(contractId, metadata),
    );
    for (let offset = 0; offset < rows.length; offset += 500) {
      await trx('assets').insert(rows.slice(offset, offset + 500));
    }
  });
}

export async function importAssets(assets) {
  const db = await database();
  await db.transaction(async (trx) => {
    const rows = Object.entries(assets).map(([contractId, metadata]) =>
      toRow(contractId, metadata),
    );
    for (let offset = 0; offset < rows.length; offset += 500) {
      await trx('assets')
        .insert(rows.slice(offset, offset + 500))
        .onConflict('contract_id')
        .merge();
    }
  });
}

export async function checkAssetStorageHealth() {
  try {
    const db = await database();
    await db('assets').select('contract_id').limit(1);
    return { status: 'ok' };
  } catch {
    return { status: 'error', message: 'Asset database is not accessible' };
  }
}
