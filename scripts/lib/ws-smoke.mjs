#!/usr/bin/env node
// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * scripts/lib/ws-smoke.mjs — WebSocket smoke probe used by
 * scripts/blue-green-deploy.sh before traffic is switched (issue #1252).
 *
 * Usage: node scripts/lib/ws-smoke.mjs <ws-url> [timeout-ms]
 *
 * Passes (exit 0) only when the candidate:
 *   1. completes the WebSocket upgrade,
 *   2. sends `connection_established`,
 *   3. confirms a `subscribe` to the `marketplace-status` topic, and
 *   4. answers an application-level `ping` with `pong`.
 * Any other outcome, including a timeout, exits 1 with a reason on stderr.
 *
 * Uses the WebSocket client built into Node.js (22+), so it needs no install.
 */

const [, , url, timeoutArg] = process.argv;
const timeoutMs = Number(timeoutArg) > 0 ? Number(timeoutArg) : 10_000;

if (!url) {
  console.error('usage: ws-smoke.mjs <ws-url> [timeout-ms]');
  process.exit(2);
}

if (typeof globalThis.WebSocket !== 'function') {
  console.error('ws-smoke: this Node.js has no global WebSocket client (need Node 22+)');
  process.exit(2);
}

const steps = { connected: false, established: false, subscribed: false, pong: false };
let socket;

function finish(code, message) {
  clearTimeout(timer);
  if (message) (code === 0 ? console.log : console.error)(message);
  try {
    socket?.close(1000, 'smoke_done');
  } catch {
    // ignore
  }
  process.exit(code);
}

const timer = setTimeout(() => {
  const pending = Object.entries(steps)
    .filter(([, done]) => !done)
    .map(([name]) => name)
    .join(', ');
  finish(1, `ws-smoke: timed out after ${timeoutMs}ms waiting for: ${pending}`);
}, timeoutMs);

try {
  socket = new WebSocket(url);
} catch (error) {
  finish(1, `ws-smoke: cannot open ${url}: ${error.message}`);
}

socket.addEventListener('open', () => {
  steps.connected = true;
});

socket.addEventListener('message', (event) => {
  let msg;
  try {
    msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
  } catch {
    return;
  }

  if (msg.type === 'connection_established' && !steps.established) {
    steps.established = true;
    socket.send(JSON.stringify({ action: 'subscribe', topic: 'marketplace-status' }));
  } else if (msg.type === 'subscription_confirmed' && !steps.subscribed) {
    steps.subscribed = true;
    socket.send(JSON.stringify({ action: 'ping' }));
  } else if (msg.type === 'pong' && steps.subscribed) {
    steps.pong = true;
    finish(0, `ws-smoke: ok (${url})`);
  } else if (msg.type === 'error' || msg.type === 'rate_limited') {
    finish(1, `ws-smoke: server returned ${msg.type}: ${msg.message || msg.code || ''}`);
  }
});

socket.addEventListener('error', () => {
  finish(1, `ws-smoke: connection error for ${url}`);
});

socket.addEventListener('close', (event) => {
  if (!steps.pong) {
    const reason = event.reason ? `, ${event.reason}` : '';
    finish(1, `ws-smoke: socket closed early (code ${event.code}${reason})`);
  }
});
