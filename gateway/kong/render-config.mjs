#!/usr/bin/env node
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(HERE, 'kong.yml');
const DEFAULT_OUTPUT = join(HERE, 'kong.rendered.yml');
const MIN_SECRET_BYTES = 32;
const CLAIM_VALUE = /^[A-Za-z0-9._:@/-]+$/;

function loadDotEnv(file) {
  if (!existsSync(file)) return;

  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;

    const match = line.replace(/^export\s+/, '').match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match || process.env[match[1]] !== undefined) continue;

    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[match[1]] = value;
  }
}

function secret(name, { optional = false } = {}) {
  const raw = process.env[name];
  const value = typeof raw === 'string' ? raw.trim() : '';

  if (!value) {
    if (optional) return null;
    throw new Error(`${name} is required. Generate one with: openssl rand -hex 32`);
  }

  if (Buffer.byteLength(value, 'utf8') < MIN_SECRET_BYTES) {
    throw new Error(`${name} must be at least ${MIN_SECRET_BYTES} bytes.`);
  }

  return value;
}

function claim(name, fallback) {
  const value = process.env[name]?.trim() || fallback || '';
  if (!value || !CLAIM_VALUE.test(value)) {
    throw new Error(`${name} may only contain letters, digits and . _ : @ / -`);
  }
  return value;
}

function allowedOrigins() {
  const origins = (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (origins.length === 0 || origins.some((origin) => origin.includes('*'))) {
    throw new Error('CORS_ORIGINS must be an explicit comma-separated allowlist; "*" is not allowed');
  }

  for (const origin of origins) {
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`CORS_ORIGINS entry is not a valid URL: ${origin}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`CORS_ORIGINS entry must use http(s): ${origin}`);
    }
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
      throw new Error(`CORS_ORIGINS entry must be an origin only: ${origin}`);
    }
  }

  return origins;
}

function redisConfig() {
  const rawUrl = process.env.KONG_REDIS_URL || process.env.REDIS_URL || 'redis://redis:6379';
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('KONG_REDIS_URL/REDIS_URL must be a redis:// or rediss:// URL');
  }
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
    throw new Error('KONG_REDIS_URL/REDIS_URL must be a redis:// or rediss:// URL');
  }

  const host = process.env.KONG_REDIS_HOST?.trim() || url.hostname || 'redis';
  const port = Number(process.env.KONG_REDIS_PORT?.trim() || url.port || 6379);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('KONG_REDIS_PORT must be a valid port number');
  }

  return { host, port, password: process.env.KONG_REDIS_PASSWORD?.trim() || '' };
}

function render() {
  loadDotEnv(resolve(HERE, '..', '..', '.env'));
  loadDotEnv(join(HERE, '.env'));

  const jwtSecret = secret('JWT_SECRET');
  const issuer = claim('JWT_ISSUER', 'rwa-marketplace');
  const audience = claim('JWT_AUDIENCE', 'rwa-users');
  const previousSecret = secret('JWT_SECRET_PREVIOUS', { optional: true });

  if (process.env.JWT_ISSUER_PREVIOUS?.trim() && !previousSecret) {
    throw new Error('JWT_ISSUER_PREVIOUS is set without JWT_SECRET_PREVIOUS');
  }

  let previousCredential = '';
  if (previousSecret) {
    const previousIssuer = claim('JWT_ISSUER_PREVIOUS');
    if (!previousIssuer || previousIssuer === issuer) {
      throw new Error('JWT_ISSUER_PREVIOUS must be set and differ from JWT_ISSUER during rotation');
    }
    previousCredential = [
      '- algorithm: HS256',
      `  key: ${JSON.stringify(previousIssuer)}`,
      `  secret: ${JSON.stringify(previousSecret)}`,
    ].join('\n');
  }

  const origins = allowedOrigins().map((origin) => `- ${JSON.stringify(origin)}`).join('\n');
  const { host, port, password } = redisConfig();
  const redisPassword = password ? `password: ${JSON.stringify(password)}` : '';

  let output = readFileSync(TEMPLATE, 'utf8');
  output = output
    .replaceAll('__JWT_ISSUER__', JSON.stringify(issuer))
    .replaceAll('__JWT_SECRET__', JSON.stringify(jwtSecret))
    .replaceAll('__KONG_REDIS_HOST__', JSON.stringify(host))
    .replaceAll('__KONG_REDIS_PORT__', String(port));

  for (const [name, lines] of [
    ['CORS_ORIGINS', origins],
    ['KONG_REDIS_PASSWORD', redisPassword],
    ['JWT_PREVIOUS_CREDENTIAL', previousCredential],
  ]) {
    const placeholder = new RegExp(`^(\\s*)__${name}__$`, 'gm');
    output = output.replace(placeholder, (_, indent) =>
      lines
        .split('\n')
        .filter(Boolean)
        .map((line) => `${indent}${line}`)
        .join('\n'),
    );
  }

  const unresolved = output.match(/__[A-Z0-9_]+__/);
  if (unresolved) throw new Error(`Unresolved template placeholder: ${unresolved[0]}`);

  return { output, issuer, audience, originsCount: origins.split('\n').length };
}

function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes('--check');
  const outputIndex = args.indexOf('--output');
  const outputPath = outputIndex >= 0 && args[outputIndex + 1]
    ? resolve(args[outputIndex + 1])
    : DEFAULT_OUTPUT;
  const unknown = args.filter(
    (arg) => !['--check', '--output'].includes(arg) && arg !== args[outputIndex + 1],
  );
  if (unknown.length) throw new Error(`Unknown argument: ${unknown[0]}`);

  const { output, issuer, audience, originsCount } = render();

  if (checkOnly) {
    const current = existsSync(outputPath) ? readFileSync(outputPath, 'utf8') : '';
    if (current !== output) {
      throw new Error(`${outputPath} is missing or stale; run: node gateway/kong/render-config.mjs`);
    }
  } else {
    writeFileSync(outputPath, output, { mode: 0o600 });
    chmodSync(outputPath, 0o600);
  }

  console.log(
    `Rendered Kong config for issuer=${issuer}, audience=${audience}, ${originsCount} CORS origin(s) -> ${outputPath}`,
  );
}

try {
  main();
} catch (error) {
  console.error(`kong/render-config.mjs: ${error.message}`);
  process.exitCode = 1;
}
