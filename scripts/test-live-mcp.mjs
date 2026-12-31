#!/usr/bin/env node
/**
 * Opt-in Live Legal MCP Integration Smoke Test (`npm run test:live-mcp`).
 *
 * Verifies the real local CanLaw stdio MCP server (`/mnt/data/projects/canlaw/.venv/bin/canlaw`
 * or `CANLAW_MCP_COMMAND`) and the real loopback Graphiti Legal Graph HTTP MCP service
 * (`http://127.0.0.1:8000/mcp` or `GRAPHITI_MCP_URL`) using 100% public, synthetic queries.
 *
 * Privacy guarantee: Sends ZERO client facts or matter data — only public Supreme Court of
 * Canada citations (`2014 SCC 7` — Hryniak v. Mauldin).
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const CANLAW_CMD = process.env.CANLAW_MCP_COMMAND || '/mnt/data/projects/canlaw/.venv/bin/canlaw';
const CANLAW_ARGS = (process.env.CANLAW_MCP_ARGS || 'mcp').split(/\s+/).filter(Boolean);
const GRAPHITI_URL = process.env.GRAPHITI_MCP_URL || 'http://127.0.0.1:8000/mcp';

async function checkCanLawStdio() {
  if (!fs.existsSync(CANLAW_CMD)) {
    throw new Error(`CanLaw MCP executable not found at ${CANLAW_CMD}`);
  }
  const child = spawn(CANLAW_CMD, CANLAW_ARGS, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env },
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  const pending = new Map();
  let nextId = 1;

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { resolve, reject, timer } = pending.get(msg.id);
          clearTimeout(timer);
          pending.delete(msg.id);
          if (msg.error) reject(new Error(`JSON-RPC error: ${JSON.stringify(msg.error)}`));
          else resolve(msg.result);
        }
      } catch {
        // Ignore non-JSON banner lines if any
      }
    }
  });
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });

  const rpc = (method, params = {}, timeoutMs = 20_000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CanLaw MCP timeout on ${method} (stderr: ${stderrBuf.slice(0, 300)})`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const init = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'bothq-live-mcp-test', version: '1.0' },
    });
    assert.ok(init?.serverInfo?.name, 'CanLaw initialize must return serverInfo.name');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);

    const list = await rpc('tools/list', {});
    const toolNames = (list?.tools || []).map((t) => t.name);
    assert.ok(toolNames.length >= 10, `Expected >=10 CanLaw tools, got ${toolNames.length}`);
    assert.ok(toolNames.includes('verify_citation'), 'CanLaw must expose verify_citation');

    const verified = await rpc('tools/call', {
      name: 'verify_citation',
      arguments: { citation: '2014 SCC 7' },
    });
    const text = (verified?.content || []).map((c) => c.text || '').join('\n');
    assert.ok(text.length > 20, 'verify_citation(2014 SCC 7) must return substantive verification output');
    console.log(`PASS CanLaw live stdio MCP (${toolNames.length} tools; verify_citation 2014 SCC 7 ok)`);
  } finally {
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
}

async function checkGraphitiHttp() {
  assert.match(GRAPHITI_URL, /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i, 'Graphiti URL must remain loopback-only');
  const t0 = Date.now();
  const res = await fetch(GRAPHITI_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'bothq-live-mcp-test', version: '1.0' },
      },
    }),
    signal: AbortSignal.timeout(5000),
  });
  const latencyMs = Date.now() - t0;
  assert.equal(res.ok, true, `Graphiti MCP HTTP initialize failed with status ${res.status}`);
  const body = await res.text();
  assert.ok(body.includes('serverInfo') || body.includes('protocolVersion'), 'Graphiti initialize response must contain MCP handshake payload');
  console.log(`PASS Graphiti live loopback MCP (${GRAPHITI_URL}, ${latencyMs}ms)`);
}

let failed = 0;
for (const [name, fn] of [
  ['CanLaw stdio MCP', checkCanLawStdio],
  ['Graphiti Legal Graph HTTP MCP', checkGraphitiHttp],
]) {
  try {
    await fn();
  } catch (err) {
    failed++;
    console.error(`FAIL ${name}: ${err?.message || err}`);
  }
}

if (failed > 0) process.exit(1);
console.log('Live Legal MCP smoke suite: 2/2 passed');
