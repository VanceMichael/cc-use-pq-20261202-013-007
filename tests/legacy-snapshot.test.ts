import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { digest } from '../src/store.js';

test('续时上线前的旧快照可读取，订单自动补初始价格时段', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'desk-legacy-'));
    const file = join(directory, 'desk.json');
    const legacy = {
        schema: 1,
        state: {
            inventory: { pools: {}, allocations: {} },
            tariffs: {},
            incidents: {},
            ledger: { wallets: {}, vouchers: {}, commitments: {}, entries: [], receipts: {} },
            meters: {},
            quotes: {},
            orders: {
                old: {
                    id: 'old', tenant: 'studio', poolId: 'pool', supplier: 'vendor', region: 'east',
                    start: 100, end: 200, units: 1, confirmedAt: 90,
                    price: { tariffId: 't1', unitRate: 2, bookingFee: 10, cancelFee: 3, ceiling: 210 },
                    status: 'reserved',
                },
            },
        },
        writes: [],
    };
    const body = JSON.stringify(legacy);
    writeFileSync(file, digest(body) + '\n' + body);
    const store = new Store(file);
    const view = store.inspect(state => ({ extensions: state.extensions, segment: state.orders.old.segments }));
    assert.deepEqual(view.extensions, {});
    const segment = view.segment;
    assert.ok(segment);
    assert.equal(segment.length, 1);
    assert.equal(segment[0].tariffId, 't1');
    assert.equal(segment[0].commitmentId, 'old');
    assert.equal(segment[0].ceiling, 210);
    rmSync(directory, { force: true, recursive: true });
});
