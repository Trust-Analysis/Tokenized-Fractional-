#!/usr/bin/env node
// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * scripts/check-wasm-size.mjs: Wasm size report and budget gate (issues #1254, #1255).
 *
 * Usage:
 *   node scripts/check-wasm-size.mjs --wasm-dir <dir> [--base-wasm-dir <dir>]
 *        [--budgets contracts/wasm-size-budgets.json] [--report report.md]
 *        [--allow-growth]
 *
 * For every contract in the budgets file it reads <wasm-dir>/<name>.wasm and
 * fails (exit 1) when:
 *   - the artifact is missing,
 *   - it exceeds the network hard limit or the contract's maxBytes, or
 *   - with --base-wasm-dir, it grew more than BOTH maxGrowthBytes and
 *     maxGrowthPercent compared with the base build. --allow-growth (set by
 *     the `wasm-size-increase` PR label) turns this growth failure into a
 *     warning. Hard limits always apply.
 *
 * Wasm cannot be attributed byte-for-byte to Rust source modules after LTO,
 * so the per-module table reports source size for each domain module of the
 * contract (its `sourceDir`, test files excluded) as a growth signal.
 */

import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const args = { budgets: 'contracts/wasm-size-budgets.json', allowGrowth: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--wasm-dir') args.wasmDir = argv[++i];
    else if (a === '--base-wasm-dir') args.baseWasmDir = argv[++i];
    else if (a === '--budgets') args.budgets = argv[++i];
    else if (a === '--report') args.report = argv[++i];
    else if (a === '--allow-growth') args.allowGrowth = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!args.wasmDir) throw new Error('--wasm-dir is required');
  return args;
}

const fmt = (n) => (n == null ? 'n/a' : `${n.toLocaleString('en-US')} B`);
const kib = (n) => (n / 1024).toFixed(1);

function sizeOf(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
}

/** Source size per .rs module under dir, excluding tests. */
function moduleSizes(dir) {
  const out = [];
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'tests') walk(p);
      } else if (e.name.endsWith('.rs') && !/(^|_)tests?\.rs$/.test(e.name)) {
        const text = fs.readFileSync(p, 'utf8');
        out.push({
          module: path.relative(dir, p).replaceAll('\\', '/'),
          lines: text.split('\n').length,
          bytes: Buffer.byteLength(text),
        });
      }
    }
  };
  walk(dir);
  return out.sort((a, b) => b.bytes - a.bytes);
}

export function evaluate({ budgets, sizes, baseSizes = {}, allowGrowth = false }) {
  const rows = [];
  const failures = [];
  const warnings = [];
  const hard = budgets.hardLimitBytes;

  for (const [name, cfg] of Object.entries(budgets.contracts)) {
    const size = sizes[name] ?? null;
    const base = baseSizes[name] ?? null;
    const maxBytes = Math.min(cfg.maxBytes ?? hard, hard);
    const maxGrowthBytes = cfg.maxGrowthBytes ?? budgets.defaults.maxGrowthBytes;
    const maxGrowthPercent = cfg.maxGrowthPercent ?? budgets.defaults.maxGrowthPercent;
    const delta = size != null && base != null ? size - base : null;
    const pct = delta != null && base > 0 ? (delta / base) * 100 : null;
    let status = 'ok';

    if (size == null) {
      status = 'missing';
      failures.push(`${name}: ${name}.wasm was not built`);
    } else if (size > maxBytes) {
      status = 'over budget';
      failures.push(`${name}: ${fmt(size)} exceeds its limit of ${fmt(maxBytes)}`);
    } else if (delta != null && delta > maxGrowthBytes && pct > maxGrowthPercent) {
      const msg = `${name}: grew ${fmt(delta)} (+${pct.toFixed(1)}%) vs base, budget is ${fmt(maxGrowthBytes)} / ${maxGrowthPercent}%`;
      if (allowGrowth) {
        status = 'growth (allowed)';
        warnings.push(msg);
      } else {
        status = 'growth over budget';
        failures.push(msg);
      }
    }

    rows.push({ name, crate: cfg.crate, size, base, delta, pct, maxBytes, status });
  }
  return { rows, failures, warnings };
}

function renderReport({ rows, failures, warnings }, modules) {
  const lines = ['## Contract Wasm sizes', ''];
  lines.push('| Contract | Size | Base | Δ | Limit | Status |', '| --- | ---: | ---: | ---: | ---: | --- |');
  for (const r of rows) {
    const delta = r.delta == null ? 'n/a' : `${r.delta >= 0 ? '+' : ''}${r.delta.toLocaleString('en-US')} B (${r.pct >= 0 ? '+' : ''}${r.pct.toFixed(1)}%)`;
    const size = r.size == null ? 'missing' : `${fmt(r.size)} (${kib(r.size)} KiB)`;
    const icon = r.status === 'ok' ? '✅' : r.status.includes('allowed') ? '⚠️' : '❌';
    lines.push(`| \`${r.name}\` | ${size} | ${fmt(r.base)} | ${delta} | ${fmt(r.maxBytes)} | ${icon} ${r.status} |`);
  }
  for (const [contract, mods] of Object.entries(modules)) {
    if (!mods.length) continue;
    lines.push('', `<details><summary>Source size by module: <code>${contract}</code></summary>`, '');
    lines.push('| Module | Lines | Bytes |', '| --- | ---: | ---: |');
    for (const m of mods) lines.push(`| \`${m.module}\` | ${m.lines} | ${m.bytes.toLocaleString('en-US')} |`);
    lines.push('', '</details>');
  }
  if (warnings.length) lines.push('', '**Warnings**', '', ...warnings.map((w) => `- ${w}`));
  if (failures.length) lines.push('', '**Failures**', '', ...failures.map((f) => `- ${f}`));
  return `${lines.join('\n')}\n`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const budgets = JSON.parse(fs.readFileSync(args.budgets, 'utf8'));
  const contractsRoot = path.dirname(args.budgets);
  const sizes = {};
  const baseSizes = {};
  const modules = {};
  for (const [name, cfg] of Object.entries(budgets.contracts)) {
    sizes[name] = sizeOf(path.join(args.wasmDir, `${name}.wasm`));
    if (args.baseWasmDir) baseSizes[name] = sizeOf(path.join(args.baseWasmDir, `${name}.wasm`));
    modules[name] = cfg.sourceDir ? moduleSizes(path.join(contractsRoot, cfg.sourceDir)) : [];
  }

  const result = evaluate({ budgets, sizes, baseSizes, allowGrowth: args.allowGrowth });
  const report = renderReport(result, modules);
  process.stdout.write(report);
  if (args.report) fs.writeFileSync(args.report, report);
  for (const w of result.warnings) console.error(`::warning::${w}`);
  for (const f of result.failures) console.error(`::error::${f}`);
  process.exit(result.failures.length ? 1 : 0);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('check-wasm-size.mjs')) {
  main();
}
