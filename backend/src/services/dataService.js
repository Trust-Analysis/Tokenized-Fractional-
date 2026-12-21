// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * src/services/dataService.js — webhook file persistence and asset search helpers.
 */

import { existsSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { WEBHOOK_DATA_FILE } from '../config.js';
import { logger } from './logger.js';
import { checkAssetStorageHealth, loadAssets, replaceAssets } from '../repositories/assetRepository.js';
import { writeJsonFileAtomically } from '../utils/atomicJsonFile.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Resolve relative to the backend root (two levels up from src/services/)
const BACKEND_ROOT = join(__dirname, '..', '..');

// ── Asset data ────────────────────────────────────────────────────────────────

export const loadData = loadAssets;
export const saveData = replaceAssets;
export const checkStorageHealth = checkAssetStorageHealth;

// ── Webhook data ──────────────────────────────────────────────────────────────

function getWebhookFile() {
  return join(BACKEND_ROOT, WEBHOOK_DATA_FILE);
}

export function loadWebhooks() {
  const file = getWebhookFile();
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf-8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const backupFile = `${file}.bak`;
    if (!existsSync(backupFile)) {
      logger.error({ err: error, file }, 'Webhook data file is corrupted and has no backup');
      throw error;
    }

    try {
      const backupData = JSON.parse(readFileSync(backupFile, 'utf-8'));
      logger.warn({ file, backupFile }, 'Recovered webhook data from backup');
      return backupData;
    } catch (backupError) {
      logger.error({ err: backupError, file, backupFile }, 'Webhook data and backup are corrupted');
      throw backupError;
    }
  }
}

export function saveWebhooks(data) {
  writeJsonFileAtomically(getWebhookFile(), data);
}

// ── Full-Text Search Index ────────────────────────────────────────────────────
// In-memory inverted index: term → { contractId: tf }
let _searchIndex = null;

/**
 * Tokenise a string into lowercase words (removes punctuation).
 */
export function tokenize(text) {
  if (!text) return [];
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Build or rebuild the full-text inverted index from the provided data store.
 * Called at startup and after every mutating operation.
 */
export function buildSearchIndex(data) {
  const index = {};
  const docCount = {};

  for (const [contractId, meta] of Object.entries(data)) {
    const fields = [
      { value: meta.title,       weight: 3 },
      { value: meta.location,    weight: 2 },
      { value: meta.description, weight: 1 },
      { value: meta.assetType,   weight: 2 },
    ];

    const termFreq = {};
    let total = 0;
    for (const { value, weight } of fields) {
      const tokens = tokenize(value);
      for (const token of tokens) {
        termFreq[token] = (termFreq[token] || 0) + weight;
        total += weight;
      }
    }
    docCount[contractId] = total || 1;

    for (const [term, freq] of Object.entries(termFreq)) {
      if (!index[term]) index[term] = {};
      index[term][contractId] = freq / docCount[contractId]; // TF
    }
  }

  _searchIndex = { index, totalDocs: Object.keys(data).length };
  return _searchIndex;
}

/**
 * Ensure the index is built (lazy init).
 */
function getSearchIndex() {
  if (!_searchIndex) buildSearchIndex({});
  return _searchIndex;
}

/**
 * Sync the search index after data mutations (fire-and-forget safe).
 */
export async function syncSearchIndex() {
  buildSearchIndex(await loadData());
}

/**
 * Score assets for a query using TF-IDF-like relevance.
 * Returns an array of { contractId, score } sorted descending.
 */
export function scoreSearch(query, data) {
  if (!_searchIndex) buildSearchIndex(data);
  const { index, totalDocs } = getSearchIndex();
  const terms = tokenize(query);
  if (terms.length === 0) {
    return Object.keys(data).map(id => ({ contractId: id, score: 1 }));
  }

  const scores = {};
  for (const term of terms) {
    const postings = index[term] || {};
    const df = Object.keys(postings).length;
    if (df === 0) continue;
    const idf = Math.log((totalDocs + 1) / (df + 1)) + 1;
    for (const [contractId, tf] of Object.entries(postings)) {
      scores[contractId] = (scores[contractId] || 0) + tf * idf;
    }
  }

  return Object.entries(scores)
    .map(([contractId, score]) => ({ contractId, score }))
    .sort((a, b) => b.score - a.score);
}
