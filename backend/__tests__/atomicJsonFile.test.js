// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeJsonFileAtomically } from '../src/utils/atomicJsonFile.js';

let directory;

afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

describe('atomic JSON persistence', () => {
  it('replaces valid JSON and keeps the previous version as a backup', () => {
    directory = mkdtempSync(join(tmpdir(), 'atomic-json-'));
    const file = join(directory, 'webhooks.json');
    const original = { first: { active: true } };
    const updated = { ...original, second: { active: true } };

    writeJsonFileAtomically(file, original);
    writeJsonFileAtomically(file, updated);

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(updated);
    expect(JSON.parse(readFileSync(`${file}.bak`, 'utf8'))).toEqual(original);
  });

  it('does not replace a valid backup with a corrupt primary', () => {
    directory = mkdtempSync(join(tmpdir(), 'atomic-json-'));
    const file = join(directory, 'webhooks.json');

    writeJsonFileAtomically(file, { preserved: true });
    writeFileSync(file, '{broken');
    writeJsonFileAtomically(file, { repaired: true });

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ repaired: true });
    expect(JSON.parse(readFileSync(`${file}.bak`, 'utf8'))).toEqual({ preserved: true });
  });
});
