#!/usr/bin/env node
// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importAssets } from '../src/repositories/assetRepository.js';
import { closeDatabase } from '../src/services/database.js';

export function parseArgs(argv) {
  const options = { file: null, apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--file') {
      options.file = argv[++i];
      if (!options.file) throw new Error('--file requires a path');
    } else if (argv[i] === '--apply') {
      options.apply = true;
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  if (!options.file) throw new Error('Provide the legacy JSON path with --file <path>');
  return options;
}

export function parseAssetFile(text) {
  const assets = JSON.parse(text);
  if (!assets || typeof assets !== 'object' || Array.isArray(assets)) {
    throw new Error('Legacy asset file must contain an object keyed by contract ID');
  }
  for (const [contractId, metadata] of Object.entries(assets)) {
    if (!contractId || !metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
      throw new Error(`Invalid asset record for contract ID "${contractId}"`);
    }
  }
  return assets;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const file = resolve(options.file);
  const assets = parseAssetFile(await readFile(file, 'utf8'));

  if (!options.apply) {
    process.stdout.write(`Validated ${Object.keys(assets).length} asset(s) from ${file}. Use --apply to import.\n`);
    return;
  }

  try {
    await importAssets(assets);
    process.stdout.write(`Imported ${Object.keys(assets).length} asset(s) from ${file} into the database.\n`);
  } finally {
    await closeDatabase();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`Asset import failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
