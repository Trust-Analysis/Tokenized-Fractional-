#!/usr/bin/env node
// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * scripts/backfill-unescape-plain-text.js: one-off repair for issue #1256.
 *
 * Until #1256 the global sanitization middleware ran `validator.escape` on
 * every plain-text string before it was stored, so stored values contain
 * HTML entities (`Smith &amp; Sons`, `https:&#x2F;&#x2F;…`), and values that
 * were edited and saved again are double-encoded (`&amp;amp;`). This script
 * decodes those entities back to the raw text that is now the storage format.
 *
 * Safety rules (see backfillLegacyString in src/utils/outputEncoding.js):
 *   - only strings containing an entity validator.escape produces are touched;
 *   - strings containing a literal `<` or `>` are rich text produced by
 *     DOMPurify (HTML by design) and are left alone;
 *   - keys passed with --skip-key (default: bio) are never touched;
 *   - dry run by default. --apply writes, after saving a timestamped backup
 *     of each JSON store next to the original.
 *
 * Stores:
 *   - the asset data file (DATA_FILE) and webhook data file (WEBHOOK_DATA_FILE)
 *   - database columns, only when named explicitly:
 *       --table <table>:<col>[,<col>...][:<primaryKey>]   (primary key default: id)
 *
 * Usage:
 *   node scripts/backfill-unescape-plain-text.js                 # dry run, JSON stores
 *   node scripts/backfill-unescape-plain-text.js --apply
 *   node scripts/backfill-unescape-plain-text.js --apply --table webhooks:url,description
 *   node scripts/backfill-unescape-plain-text.js --max-passes 1   # decode one level only
 *
 * --max-passes: each pass removes one level of encoding. The default (10)
 * repairs any amount of double encoding. Use 1 if users may legitimately have
 * typed entity text such as "&amp;" themselves.
 */

import { copyFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';

import { DATA_FILE, WEBHOOK_DATA_FILE } from '../src/config.js';
import { loadData, saveData, loadWebhooks, saveWebhooks } from '../src/services/dataService.js';
import { backfillLegacyEscapes, backfillLegacyString } from '../src/utils/outputEncoding.js';

const BACKEND_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function parseArgs(argv) {
  const opts = { apply: false, tables: [], skipKeys: ['bio'], maxPasses: 10, verbose: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') opts.apply = true;
    else if (a === '--verbose') opts.verbose = true;
    else if (a === '--skip-key') opts.skipKeys.push(argv[++i]);
    else if (a === '--max-passes') opts.maxPasses = Number(argv[++i]);
    else if (a === '--table') {
      const [table, cols, pk = 'id'] = String(argv[++i]).split(':');
      if (!table || !cols) throw new Error(`--table expects <table>:<col>[,<col>][:<pk>], got ${argv[i]}`);
      opts.tables.push({ table, columns: cols.split(',').filter(Boolean), pk });
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  if (!Number.isInteger(opts.maxPasses) || opts.maxPasses < 1) {
    throw new Error('--max-passes must be a positive integer');
  }
  return opts;
}

function report(label, changes, verbose) {
  console.log(`${label}: ${changes.length} value(s) to repair`);
  for (const c of verbose ? changes : changes.slice(0, 20)) {
    console.log(`  ${c.path}: ${JSON.stringify(c.before)} -> ${JSON.stringify(c.after)}`);
  }
  if (!verbose && changes.length > 20) console.log(`  … ${changes.length - 20} more (use --verbose)`);
}

function backup(file) {
  const abs = join(BACKEND_ROOT, file);
  if (!existsSync(abs)) return null;
  const dest = `${abs}.pre-1256-${Date.now()}.bak`;
  copyFileSync(abs, dest);
  return dest;
}

function migrateJsonStore({ label, file, load, save }, opts) {
  const { value, changes } = backfillLegacyEscapes(load(), {
    skipKeys: opts.skipKeys,
    maxPasses: opts.maxPasses,
  });
  report(label, changes, opts.verbose);
  if (opts.apply && changes.length) {
    const dest = backup(file);
    save(value);
    console.log(`  written (backup: ${dest})`);
  }
  return changes.length;
}

async function migrateTables(opts) {
  if (!opts.tables.length) return 0;
  const { initDatabase, getDatabase, closeDatabase } = await import('../src/services/database.js');
  await initDatabase(process.env.NODE_ENV || 'development');
  const db = getDatabase();
  let total = 0;
  try {
    for (const { table, columns, pk } of opts.tables) {
      const rows = await db(table).select([pk, ...columns]);
      const updates = [];
      for (const row of rows) {
        const patch = {};
        for (const col of columns) {
          const next = backfillLegacyString(row[col], { maxPasses: opts.maxPasses });
          if (next !== row[col]) patch[col] = next;
        }
        if (Object.keys(patch).length) updates.push({ id: row[pk], patch, before: row });
      }
      report(
        `${table}(${columns.join(', ')})`,
        updates.flatMap((u) =>
          Object.entries(u.patch).map(([col, after]) => ({ path: `${pk}=${u.id}.${col}`, before: u.before[col], after })),
        ),
        opts.verbose,
      );
      if (opts.apply && updates.length) {
        await db.transaction(async (trx) => {
          for (const u of updates) await trx(table).where(pk, u.id).update(u.patch);
        });
        console.log(`  updated ${updates.length} row(s)`);
      }
      total += updates.length;
    }
  } finally {
    await closeDatabase();
  }
  return total;
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  console.log(`Issue #1256 plain-text backfill (${opts.apply ? 'APPLY' : 'dry run'}), skip keys: ${opts.skipKeys.join(', ')}`);

  let total = 0;
  total += migrateJsonStore({ label: `asset data (${DATA_FILE})`, file: DATA_FILE, load: loadData, save: saveData }, opts);
  total += migrateJsonStore(
    { label: `webhook data (${WEBHOOK_DATA_FILE})`, file: WEBHOOK_DATA_FILE, load: loadWebhooks, save: saveWebhooks },
    opts,
  );
  total += await migrateTables(opts);

  console.log(
    opts.apply
      ? `Done: repaired ${total} record(s).`
      : `Dry run: ${total} record(s) would change. Re-run with --apply to write.`,
  );
  return total;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
