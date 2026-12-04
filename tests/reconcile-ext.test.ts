import assert from 'node:assert/strict';
import test from 'node:test';
import { book, connect, finance, queryWindow, rate, reading, seed, stamp, supplier, tenant } from './support.js';

test('续时订单结算后财务对账逐段匹配且无异常', async t => {
    const h = await connect(t);
    await seed(h);
    await h.send('/pools/pool/tariffs/price/withdraw', supplier, {});
    await h.send('/pools/pool/tariffs', supplier, rate('early', '09:00', '13:00'));
    await h.send('/pools/pool/tariffs', supplier, { ...rate('late', '13:00', '18:00'), unitRate: 3 });
    await book(h);
    h.time('12:00');
    await h.send('/orders/order/activate', supplier, {});
    h.time('12:30');
    await h.send('/orders/order/extensions', tenant, { id: 'ext1', minutes: 30, timeout: 20, maximum: 200 });
    await h.send('/orders/order/extensions/ext1/confirm', tenant, {});
    h.time('13:30');
    await h.send('/orders/order/close-service', supplier, {});
    await h.send('/orders/order/readings', supplier, reading('span', '12:00', '13:30', 30));
    await h.send('/orders/order/invoice', finance, { receipt: 'split-bill' });
    const recon = await h.get('/operations/reconcile' + queryWindow('12:00', '14:00'), finance);
    assert.deepEqual(recon.issues, []);
    const line = recon.page.find((p: { orderId: string }) => p.orderId === 'order');
    assert.equal(line.reconciled, true);
    // 发票视图可凭原回执查到分段。
    const invoice = await h.get('/invoices/split-bill', tenant);
    assert.equal(invoice.segments.length, 2);
    assert.equal(invoice.orderId, 'order');
    // 客户用原订单号看到完整预约、实际结束与批准的续时。
    const order = await h.get('/orders/order', tenant);
    assert.equal(order.start, stamp('12:00'));
    assert.equal(order.end, stamp('13:30'));
    assert.equal(order.effectiveEnd, stamp('13:30'));
    assert.equal(order.extensions[0].phase, 'confirmed');
});
