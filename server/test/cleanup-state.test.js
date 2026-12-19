const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const manager = require('../src/services/process-manager.service');
const { DownloadMetrics } = require('../src/services/download-metrics.service');

test('late cancel sees cleanup pending, then the actual terminal result', async () => {
  const id = 'req_disconnect';
  const owner = { ownerToken: 'owner' };
  const entry = manager.registerRequest(id, owner);
  entry.cancelled = true;
  const done = manager.cleanupRequest(entry);
  const denied = manager.cancelRequest(id, { ownerToken: 'other' });
  const pending = manager.cancelRequest(id, owner);
  assert.throws(() => manager.registerRequest(id, owner), /duplicate/i);
  await assert.rejects(denied, { statusCode: 403 });
  assert.deepEqual(await pending, {
    found: true, cancelled: true, outcome: 'cancellation_pending', cleanupComplete: false,
  });
  await done;
  const terminal = await manager.cancelRequest(id, owner);
  assert.equal(terminal.outcome, 'already_cancelled');
  assert.equal(terminal.cleanupComplete, true);
});

test('pre-registration cancellation cannot confirm cleanup', async () => {
  const ack = await manager.cancelRequest('req_early');
  assert.equal(ack.cleanupComplete, false);
});

test('failed stream destruction remains visible in terminal status', async () => {
  const entry = manager.registerRequest('req_failed_destroy');
  const stream = new EventEmitter();
  stream.destroy = () => { throw new Error('fixture'); };
  entry.addStream(stream);
  assert.equal((await manager.cleanupRequest(entry)).cleanupComplete, false);
  assert.equal(entry.streams.size, 1);
  assert.equal((await manager.cancelRequest(entry.requestId)).cleanupComplete, false);
});

test('idle and cleanup override stale throughput classifications', () => {
  const metrics = new DownloadMetrics({ requestId: 'req_idle' });
  metrics.httpResponseBytesWritten = 100000;
  const sample = { elapsedMs: 5000, netTotalBps: 0, ffInBps: 0, ffOutBps: 0, httpOutBps: 0 };
  assert.equal(metrics.classifyBottleneck(sample).classification, 'idle');
  metrics.beginCleanup(false);
  assert.equal(metrics.classifyBottleneck(sample).classification, 'cleanup');
  metrics.beginCleanup(true);
  assert.equal(metrics.classifyBottleneck(sample).classification, 'cancelling');
  metrics.finish({ cancelled: true });
});
