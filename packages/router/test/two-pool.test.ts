/**
 * V2.2 two-pool SLA isolation tests.
 *
 *   Pool 1 (`spot`)     preemptable: async `/v1/batches` + pre-first-byte Tier-2
 *                       escalations. Preempted when the tenant's PTU utilization
 *                       crosses the threshold.
 *   Pool 2 (`baseload`) protected: synchronous `/v1/chat/completions` + overflow.
 *                       Broker keeps >=30% headroom reserved for baseload; pool 2
 *                       leases are NEVER preempted by utilization.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';
import { PtuLeaseBroker } from '../src/ptu.js';

function freshBroker() {
  const store = new Store(':memory:');
  const broker = new PtuLeaseBroker(store, { baseloadHeadroomReserve: 0.3, spotMaxConcurrent: 8 });
  return { store, broker };
}

test('two-pool: submit defaults to pool2 (baseload) and can mark pool1 (spot)', () => {
  const { broker } = freshBroker();
  const b = broker.submit({ nodeId: 'n1', model: 'm', prompt: {} });
  assert.equal(b.pool, 'pool2');
  assert.equal(b.slaClass, 'baseload');
  const s = broker.submit({ nodeId: 'n1', model: 'm', prompt: {}, pool: 'pool1' });
  assert.equal(s.pool, 'pool1');
  assert.equal(s.slaClass, 'spot');
});

test('two-pool: baseload (pool2) leases are handed out ahead of spot (pool1) leases', () => {
  const { broker } = freshBroker();
  broker.heartbeat('n1', { utilization: 0.1, inFlight: 0, maxConcurrent: 4, models: ['m'] });
  const spot = broker.submit({ nodeId: 'n1', model: 'm', prompt: { tag: 'spot' }, pool: 'pool1' });
  const base = broker.submit({ nodeId: 'n1', model: 'm', prompt: { tag: 'base' }, pool: 'pool2' });
  const first = broker.poll('n1', { utilization: 0.1, inFlight: 0, maxConcurrent: 4, models: ['m'] });
  assert.equal(first.lease?.leaseId, base.leaseId, 'baseload must win the first slot');
  assert.equal(first.lease?.pool, 'pool2');
  // inFlight wasn't incremented by poll (the sidecar reports inFlight on next poll)
  const second = broker.poll('n1', { utilization: 0.1, inFlight: 0, maxConcurrent: 4, models: ['m'] });
  assert.equal(second.lease?.leaseId, spot.leaseId);
  assert.equal(second.lease?.pool, 'pool1');
});

test('two-pool: Pool 2 keeps >=30% headroom — spot only gets the leftover capacity', () => {
  const { broker } = freshBroker();
  // maxConcurrent=4 → baseloadCap = floor(4 * 0.7) = 2.
  broker.heartbeat('n1', { utilization: 0.1, inFlight: 0, maxConcurrent: 4, models: ['m'] });
  const spotLeases = Array.from({ length: 5 }, (_, i) =>
    broker.submit({ nodeId: 'n1', model: 'm', prompt: { i }, pool: 'pool1' }),
  );
  // First spot lease: inFlight(0) < baseloadCap(2) → handed out.
  const p1 = broker.poll('n1', { utilization: 0.1, inFlight: 0, maxConcurrent: 4, models: ['m'] });
  assert.equal(p1.lease?.pool, 'pool1');
  // Second spot lease: 1 leased, still < 2 → handed out.
  const p2 = broker.poll('n1', { utilization: 0.1, inFlight: 1, maxConcurrent: 4, models: ['m'] });
  assert.equal(p2.lease?.pool, 'pool1');
  // Third: inFlightSpot (2) + baseload 0 == baseloadCap(2) → spot must NOT be handed out.
  const p3 = broker.poll('n1', { utilization: 0.1, inFlight: 2, maxConcurrent: 4, models: ['m'] });
  assert.equal(p3.lease, null, '30% of 4 = 1.2 slots reserved → spot stops at baseloadCap-0');
  // But a BASELOAD lease still gets handed out (it owns the reserve).
  const base = broker.submit({ nodeId: 'n1', model: 'm', prompt: { tag: 'base' }, pool: 'pool2' });
  const p4 = broker.poll('n1', { utilization: 0.1, inFlight: 2, maxConcurrent: 4, models: ['m'] });
  assert.equal(p4.lease?.leaseId, base.leaseId);
  assert.ok(spotLeases.length === 5);
});

test('two-pool: baseload cap holds at 70% of maxConcurrent for baseload leases too', () => {
  const { broker } = freshBroker();
  // maxConcurrent=10 → baseloadCap = 7.
  broker.heartbeat('n1', { utilization: 0.05, inFlight: 0, maxConcurrent: 10, models: ['m'] });
  for (let i = 0; i < 10; i++) broker.submit({ nodeId: 'n1', model: 'm', prompt: { i }, pool: 'pool2' });
  let handed = 0;
  for (let i = 0; i < 10; i++) {
    const r = broker.poll('n1', { utilization: 0.05, inFlight: i, maxConcurrent: 10, models: ['m'] });
    if (r.lease) handed++;
    else break;
  }
  assert.equal(handed, 7, 'only floor(10 * 0.7) = 7 baseload leases handed out; 3 slots kept as headroom');
});

test('two-pool: utilization >= threshold preempts ONLY spot (pool1) leases — baseload survives', () => {
  const { broker, store } = freshBroker();
  broker.heartbeat('n1', { utilization: 0.1, inFlight: 0, maxConcurrent: 4, models: ['m'] });
  const spot = broker.submit({ nodeId: 'n1', model: 'm', prompt: { tag: 'spot' }, pool: 'pool1' });
  const base = broker.submit({ nodeId: 'n1', model: 'm', prompt: { tag: 'base' }, pool: 'pool2' });
  // Hand out both.
  const gotBase = broker.poll('n1', { utilization: 0.1, inFlight: 0, maxConcurrent: 4, models: ['m'] });
  assert.equal(gotBase.lease?.leaseId, base.leaseId);
  const gotSpot = broker.poll('n1', { utilization: 0.1, inFlight: 1, maxConcurrent: 4, models: ['m'] });
  assert.equal(gotSpot.lease?.leaseId, spot.leaseId);

  // Utilization crosses 50%: only the spot lease is preempted.
  const pre = broker.poll('n1', { utilization: 0.75, inFlight: 2, maxConcurrent: 4, models: ['m'] });
  assert.equal(pre.preempt, true);
  assert.equal(pre.lease, null);
  const spotRow = store.get<{ status: string }>('SELECT status FROM ptu_leases WHERE lease_id = ?', spot.leaseId);
  const baseRow = store.get<{ status: string }>('SELECT status FROM ptu_leases WHERE lease_id = ?', base.leaseId);
  assert.equal(spotRow?.status, 'preempted', 'spot lease must be preempted');
  assert.equal(baseRow?.status, 'leased', 'baseload lease must survive preemption (SLA isolation)');
});

test('two-pool: preemption also stops ALL new hand-outs (both pools) while over threshold', () => {
  const { broker } = freshBroker();
  broker.heartbeat('n1', { utilization: 0.9, inFlight: 0, maxConcurrent: 4, models: ['m'] });
  broker.submit({ nodeId: 'n1', model: 'm', prompt: {}, pool: 'pool2' });
  broker.submit({ nodeId: 'n1', model: 'm', prompt: {}, pool: 'pool1' });
  const r = broker.poll('n1', { utilization: 0.9, inFlight: 0, maxConcurrent: 4, models: ['m'] });
  assert.equal(r.preempt, true);
  assert.equal(r.lease, null);
});

test('two-pool: stats exposes per-pool queue/lease counts', () => {
  const { broker } = freshBroker();
  broker.heartbeat('n1', { utilization: 0.1, inFlight: 0, maxConcurrent: 4, models: ['m'] });
  broker.submit({ nodeId: 'n1', model: 'm', prompt: {}, pool: 'pool1' });
  broker.submit({ nodeId: 'n1', model: 'm', prompt: {}, pool: 'pool2' });
  broker.poll('n1', { utilization: 0.1, inFlight: 0, maxConcurrent: 4, models: ['m'] }); // leases pool2
  const st = broker.stats();
  assert.equal(st.pools.pool2Leased, 1);
  assert.equal(st.pools.pool1Queued, 1);
  assert.equal(st.pools.pool2Queued, 0);
});
