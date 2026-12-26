// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';

function writeContentsAtomically(file, contents) {
  const temporaryFile = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let descriptor;

  try {
    descriptor = openSync(temporaryFile, 'wx');
    writeFileSync(descriptor, contents);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporaryFile, file);
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    if (existsSync(temporaryFile)) unlinkSync(temporaryFile);
    throw error;
  }
}

export function writeJsonFileAtomically(file, data) {
  const contents = JSON.stringify(data, null, 2);

  if (existsSync(file)) {
    const previousContents = readFileSync(file, 'utf8');
    let previousFileIsValid = true;
    try {
      JSON.parse(previousContents);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      previousFileIsValid = false;
    }
    if (previousFileIsValid) writeContentsAtomically(`${file}.bak`, previousContents);
  }

  writeContentsAtomically(file, contents);
}
