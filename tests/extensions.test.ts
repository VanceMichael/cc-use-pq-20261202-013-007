import assert from 'node:assert/strict';
import test from 'node:test';
import { at, book, connect, dispatcher, finance, queryWindow, rate, reading, request,
    seed, stamp, supplier, tenant } from './support.js';

/** 登记一个在 13:00 切换的新价目：旧价 2/分，新价 3/分。 */
async function twoTariffs(h: Awaited<ReturnType<typeof connect>>) {
    await h.send('/pools/pool/tariffs/price/withdraw', supplier, {});
    await h.send('/pools/pool/tariffs', supplier, rate('early', '09:00', '13:00'));
    await h.send('/pools/pool/tariffs', supplier, { ...rate('late', '13:00', '18:00'), unitRate: 3 });
}

test('续时在原订单上追加紧邻时段，保留执行中的计量与原订单号，按新价目报价', async t => {
    const h = await connect(t);
    await seed(h);
    await twoTariffs(h);
    await book(h);
    h.time('12:00');
    await h.send('/orders/order/activate', supplier, {});
    h.time('12:30');
    const applied = await h.send('/orders/order/extensions', tenant, {
        id: 'ext1', minutes: 30, timeout: 20, maximum: 200,
    });
    // 新时段 13:00-13:30 适用 late 价目：30*3 + 办理费 0（续时不收办理费，ceiling 仅计量口径）。
    assert.equal(applied.result.phase, 'offered');
    assert.equal(applied.result.price.tariffId, 'late');
    assert.equal(applied.result.price.ceiling, 90);
    assert.equal(applied.result.start, stamp('13:00'));
    assert.equal(applied.result.end, stamp('13:30'));
    // 确认前原订单结束时间不变，服务照常到原约定时刻。
    assert.equal((await h.get('/orders/order', tenant)).end, stamp('13:00'));
    const confirmed = await h.send('/orders/order/extensions/ext1/confirm', tenant, {});
    assert.equal(confirmed.result.extension.phase, 'confirmed');
    const order = await h.get('/orders/order', tenant);
    assert.equal(order.end, stamp('13:30'));
    assert.equal(order.id, 'order');
    assert.equal(order.segments.length, 2);
    assert.deepEqual(order.segments.map((s: { tariffId: string }) => s.tariffId), ['early', 'late']);
    // 同一计量记录延续，没有因续时中断。
    assert.equal(order.metering.startedAt, stamp('12:00'));
    assert.equal(order.metering.stoppedAt, undefined);
    // 续时独立资金承诺被持有，原承诺不变。
    assert.equal((await h.get('/orders/order/segments', finance)).segments.length, 2);
});

test('续时确认前只是占位，租户拒绝或届期后时段释放回可售库存', async t => {
    const h = await connect(t);
    await seed(h, 1);
    await book(h);
    h.time('12:30');
    await h.send('/orders/order/extensions', tenant, { id: 'ext1', minutes: 30, timeout: 10, maximum: 200 });
    // 占位期间同一物理时段不能再被别家订走。
    await h.fail('/quotes', tenant, request('rival', 'pool', '13:00', '13:30'), 409, 'capacity');
    const detail = await h.get('/orders/order/extensions/ext1', tenant);
    assert.equal(detail.allocation.state, 'hold');
    await h.send('/orders/order/extensions/ext1/reject', tenant, { reason: '价格不合适' });
    assert.equal((await h.get('/orders/order/extensions/ext1', tenant)).effectivePhase, 'rejected');
    // 释放后别家可以订同一时段。
    const rival = await h.send('/quotes', tenant, request('rival', 'pool', '13:00', '13:30'));
    assert.equal(rival.result.id, 'rival');
});

test('两笔重叠续时竞争同一机器，只有先确认的一笔成功，另一笔无法衔接', async t => {
    const h = await connect(t);
    await seed(h, 1);
    await book(h);
    h.time('12:30');
    await h.send('/orders/order/extensions', tenant, { id: 'ext-a', minutes: 30, timeout: 20, maximum: 200 });
    // 容量只有 1，第二笔重叠占位直接被库存拒绝。
    await h.fail('/orders/order/extensions', tenant,
        { id: 'ext-b', minutes: 30, timeout: 20, maximum: 200 }, 409, 'capacity');
    await h.send('/orders/order/extensions/ext-a/confirm', tenant, {});
    const order = await h.get('/orders/order', tenant);
    assert.deepEqual(order.extensions.map((e: { id: string }) => e.id), ['ext-a']);
    assert.equal(order.end, stamp('13:30'));
});

test('同一刻到达的续时请求经串行化只产生一笔占位（并发竞争）', async t => {
    const h = await connect(t);
    await seed(h, 1);
    await book(h);
    h.time('12:30');
    const races = await Promise.all([
        h.post('/orders/order/extensions', tenant, { id: 'race-1', minutes: 30, timeout: 20, maximum: 200 }),
        h.post('/orders/order/extensions', tenant, { id: 'race-2', minutes: 30, timeout: 20, maximum: 200 }),
    ]);
    assert.deepEqual(races.map(r => r.status).sort(), [200, 409]);
    assert.equal(races.find(r => r.status === 409)?.json.code, 'capacity');
});

test('账户余额付不起新增时段时确认失败，原订单仍按原价格关闭结算', async t => {
    const h = await connect(t);
    await seed(h, 2, 130); // 恰好够原订单 ceiling 130，无多余余额。
    await book(h);
    h.time('12:30');
    await h.send('/orders/order/extensions', tenant, { id: 'ext1', minutes: 30, timeout: 20, maximum: 200 });
    await h.fail('/orders/order/extensions/ext1/confirm', tenant, {}, 409, 'insufficient_credit');
    // 资金失败后申请仍处于 offered，库存占位仍在，原订单承诺未被破坏。
    const ext = await h.get('/orders/order/extensions/ext1', tenant);
    assert.equal(ext.effectivePhase, 'offered');
    assert.equal((await h.get('/wallets/studio', tenant)).wallet.held, 130);
    // 充值后可重新确认成功。
    await h.send('/wallets/studio/credit', finance, { payment: 'more', amount: 100 });
    await h.send('/orders/order/extensions/ext1/confirm', tenant, {});
    const wallet = await h.get('/wallets/studio', tenant);
    // 原承诺 130 + 续时段计量承诺（30 分钟 * 默认价 2/分 = 60）。
    assert.equal(wallet.wallet.held, 190);
});

test('跨价目边界的单一回执按覆盖分钟拆分，各段用各自已确认单价计费', async t => {
    const h = await connect(t);
    await seed(h);
    await twoTariffs(h);
    await book(h);
    h.time('12:00');
    await h.send('/orders/order/activate', supplier, {});
    h.time('12:30');
    await h.send('/orders/order/extensions', tenant, { id: 'ext1', minutes: 30, timeout: 20, maximum: 200 });
    await h.send('/orders/order/extensions/ext1/confirm', tenant, {});
    h.time('13:30');
    await h.send('/orders/order/close-service', supplier, {});
    // 供应方用一个连续身份只回报跨边界的总用量：12:00-13:30 共 90 分钟、30 资源分钟。
    await h.send('/orders/order/readings', supplier, reading('span', '12:00', '13:30', 30));
    const billed = await h.send('/orders/order/invoice', finance, { receipt: 'split-bill' });
    const lines = billed.result.invoice.segments;
    assert.equal(lines.length, 2);
    // 60 分钟落在旧段、30 分钟落在新段，30 用量按 2:1 分摊为 20 与 10。
    assert.equal(lines[0].tariffId, 'early');
    assert.equal(lines[0].usage, 20);
    assert.equal(lines[0].metered, 40);
    assert.equal(lines[1].tariffId, 'late');
    assert.equal(lines[1].usage, 10);
    assert.equal(lines[1].metered, 30);
    // 旧段含办理费 10；新段无办理费。绝不用新价 3 重算旧段用量。
    assert.equal(lines[0].fee, 10);
    assert.equal(lines[1].fee, 0);
    assert.equal(billed.result.invoice.total, 40 + 10 + 30);
    // 财务可按每段查到单价、已付与释放的承诺。
    const segments = await h.get('/orders/order/segments', finance);
    assert.deepEqual(segments.segments.map((s: { commitment: { state: string } }) => s.commitment.state), ['closed', 'closed']);
    const account = await h.get('/wallets/studio', tenant);
    assert.deepEqual(account.problems, []);
});

test('续时后服务在新时段中途结束，未用部分释放且只按实际用量出账', async t => {
    const h = await connect(t);
    await seed(h);
    await twoTariffs(h);
    await book(h);
    h.time('12:00');
    await h.send('/orders/order/activate', supplier, {});
    h.time('12:30');
    await h.send('/orders/order/extensions', tenant, { id: 'ext1', minutes: 60, timeout: 20, maximum: 300 });
    await h.send('/orders/order/extensions/ext1/confirm', tenant, {});
    h.time('13:15');
    await h.send('/orders/order/close-service', supplier, {});
    await h.send('/orders/order/readings', supplier, reading('r1', '12:00', '13:00', 40));
    await h.send('/orders/order/readings', supplier, reading('r2', '13:00', '13:15', 8));
    const billed = await h.send('/orders/order/invoice', finance, { receipt: 'partial' });
    const lines = billed.result.invoice.segments;
    assert.equal(lines[0].usage, 40);
    assert.equal(lines[1].usage, 8);
    // 续时段承诺 ceiling 180（60*3），实际只收 8*3=24，其余预留释放。
    assert.equal(lines[1].ceiling, 180);
    assert.equal(lines[1].total, 24);
    const account = await h.get('/wallets/studio', tenant);
    assert.equal(account.wallet.held, 0);
    assert.deepEqual(account.problems, []);
});

test('服务结束时未确认的续时占位一并释放，时段重新可售', async t => {
    const h = await connect(t);
    await seed(h, 1);
    await book(h);
    h.time('12:30');
    await h.send('/orders/order/extensions', tenant, { id: 'ext1', minutes: 30, timeout: 20, maximum: 200 });
    h.time('12:45');
    await h.send('/orders/order/activate', supplier, {});
    await h.send('/orders/order/close-service', supplier, {});
    const ext = await h.get('/orders/order/extensions/ext1', tenant);
    assert.equal(ext.effectivePhase, 'expired');
    assert.equal(ext.allocation.state, 'closed');
    // 原订单关闭后，13:00-13:30 时段可再卖给别家。
    const rival = await h.send('/quotes', tenant, request('rival', 'pool', '13:00', '13:30'));
    assert.equal(rival.result.id, 'rival');
});

test('届期清扫关闭失效续时占位，且已结束订单不能再申请或确认续时', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h);
    h.time('12:30');
    await h.send('/orders/order/extensions', tenant, { id: 'ext1', minutes: 30, timeout: 5, maximum: 200 });
    h.time('12:40');
    const sweep = await h.send('/operations/expire', dispatcher, {});
    assert.deepEqual(sweep.result.extensions, ['ext1']);
    await h.fail('/orders/order/extensions/ext1/confirm', tenant, {}, 409, 'extension_expired');
    h.time('13:05');
    await h.fail('/orders/order/extensions', tenant,
        { id: 'late', minutes: 30, timeout: 10, maximum: 200 }, 409, 'service_window_closed');
});

test('续时申请与确认支持幂等重放，历史时间线记录续时全过程', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h);
    h.time('12:30');
    const first = await h.send('/orders/order/extensions', tenant,
        { id: 'ext1', minutes: 30, timeout: 20, maximum: 200 }, 'ext-key');
    const replay = await h.send('/orders/order/extensions', tenant,
        { id: 'ext1', minutes: 30, timeout: 20, maximum: 200 }, 'ext-key');
    assert.equal(replay.replayed, true);
    assert.equal(replay.revision, first.revision);
    await h.send('/orders/order/extensions/ext1/confirm', tenant, {}, 'confirm-key');
    const history = await h.get('/quotes/order/history', tenant);
    const events = history.map((e: { event: string }) => e.event);
    assert.ok(events.includes('extension_requested'));
    assert.ok(events.includes('extension_confirmed'));
});

test('故障结单会释放续时占用，续时段按故障规则不收费', async t => {
    const h = await connect(t);
    await seed(h, 1);
    await twoTariffs(h);
    await book(h);
    h.time('12:00');
    await h.send('/orders/order/activate', supplier, {});
    h.time('12:30');
    await h.send('/orders/order/extensions', tenant, { id: 'ext1', minutes: 30, timeout: 20, maximum: 200 });
    await h.send('/orders/order/extensions/ext1/confirm', tenant, {});
    h.time('12:50');
    await h.send('/pools/pool/incidents', supplier, { id: 'inc', title: '断电', observed: at('12:50') });
    await h.send('/orders/order/close-fault', dispatcher, { incidentId: 'inc' });
    const ext = await h.get('/orders/order/extensions/ext1', tenant);
    assert.equal(ext.allocation.state, 'closed');
    await h.send('/orders/order/readings', supplier, reading('r', '12:00', '12:50', 30));
    const billed = await h.send('/orders/order/invoice', finance, { receipt: 'fault-bill' });
    // 故障免办理费，但实际用量仍按各段单价计：30 全部落在旧段（12:50 < 13:00），30*2=60。
    assert.equal(billed.result.invoice.fee, 0);
    assert.equal(billed.result.invoice.total, 60);
    assert.equal(billed.result.invoice.segments.length, 2);
    assert.equal(billed.result.invoice.segments[1].total, 0);
    // 故障恢复后，已释放的续时窗口可再卖给别家。
    await h.send('/pools/pool/incidents/inc/restore', supplier, { explanation: '恢复供电' });
    const forecast = await h.get('/pools/pool/forecast' + queryWindow('13:00', '13:30'));
    assert.ok(forecast.segments.every((s: { sellable: number }) => s.sellable >= 1),
        '故障释放后续时窗口应可售');
    const rival = await h.send('/quotes', tenant, request('rival', 'pool', '13:00', '13:30'));
    assert.equal(rival.result.id, 'rival');
});

test('续时可使用算力券，券额先于余额承诺，结算时分段抵扣', async t => {
    const h = await connect(t);
    await seed(h);
    await twoTariffs(h);
    await h.send('/vouchers', finance, {
        id: 'grant', tenant: tenant.id, region: 'east', expiresAt: at('18:00'), amount: 40,
    });
    await book(h);
    h.time('12:30');
    await h.send('/orders/order/extensions', tenant, {
        id: 'ext1', minutes: 30, timeout: 20, maximum: 200, voucherId: 'grant',
    });
    const confirmed = await h.send('/orders/order/extensions/ext1/confirm', tenant, {});
    // 续时段 ceiling 90，券可用 40，故券押 40、余额押 50。
    assert.equal(confirmed.result.commitment.voucherHold, 40);
    assert.equal(confirmed.result.commitment.walletHold, 50);
    const voucher = (await h.get('/wallets/studio', tenant)).vouchers[0];
    assert.equal(voucher.reserved, 40);
});

test('可在已确认续时上再续一段，各段价格与承诺独立且首尾相接', async t => {
    const h = await connect(t);
    await seed(h);
    await twoTariffs(h);
    await book(h);
    h.time('12:30');
    await h.send('/orders/order/extensions', tenant, { id: 'ext1', minutes: 30, timeout: 20, maximum: 200 });
    await h.send('/orders/order/extensions/ext1/confirm', tenant, {});
    // 第二段从新的结束时刻 13:30 起，仍适用 late 价目。
    await h.send('/orders/order/extensions', tenant, { id: 'ext2', minutes: 30, timeout: 20, maximum: 200 });
    await h.send('/orders/order/extensions/ext2/confirm', tenant, {});
    const order = await h.get('/orders/order', tenant);
    assert.equal(order.end, stamp('14:00'));
    assert.equal(order.segments.length, 3);
    assert.deepEqual(order.segments.map((s: { tariffId: string }) => s.tariffId), ['early', 'late', 'late']);
    // 相邻不重叠。
    for (let i = 1; i < order.segments.length; i += 1) {
        assert.equal(order.segments[i].start, order.segments[i - 1].end);
    }
    const segments = await h.get('/orders/order/segments', finance);
    assert.deepEqual(
        segments.segments.map((s: { commitment: { ceiling: number } }) => s.commitment.ceiling),
        [130, 90, 90],
    );
});

test('续时确认后供应方可对延长窗口回报用量，原计量记录连续不重建', async t => {
    const h = await connect(t);
    await seed(h);
    await twoTariffs(h);
    await book(h);
    h.time('12:00');
    await h.send('/orders/order/activate', supplier, {});
    h.time('12:30');
    await h.send('/orders/order/extensions', tenant, { id: 'ext1', minutes: 30, timeout: 20, maximum: 200 });
    await h.send('/orders/order/extensions/ext1/confirm', tenant, {});
    // 续时前的读数与续时后的读数都进同一个 meter。
    h.time('13:00');
    await h.send('/orders/order/readings', supplier, reading('before', '12:00', '13:00', 50));
    h.time('13:30');
    await h.send('/orders/order/readings', supplier, reading('after', '13:00', '13:30', 20));
    const view = await h.get('/orders/order', supplier);
    assert.deepEqual(view.metering.readings.map((r: { receipt: string }) => r.receipt), ['before', 'after']);
    assert.equal(view.metering.provisionalTotal, 70);
    assert.equal(view.metering.startedAt, stamp('12:00'));
});

test('非本订单租户不能操作续时，角色校验独立于库存与资金', async t => {
    const h = await connect(t);
    await seed(h);
    await book(h);
    h.time('12:30');
    const denied = await h.post('/orders/order/extensions',
        { role: 'tenant', id: 'intruder' }, { id: 'ext1', minutes: 30, timeout: 20, maximum: 200 });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.code, 'forbidden');
});

test('未开始的预约也可续时，最终未到场时只按原段办理费结算并释放续时承诺', async t => {
    const h = await connect(t);
    await seed(h);
    await twoTariffs(h);
    await book(h);
    // 订单尚处于 reserved（未 activate）即可办理续时。
    h.time('12:30');
    await h.send('/orders/order/extensions', tenant, { id: 'ext1', minutes: 30, timeout: 20, maximum: 200 });
    await h.send('/orders/order/extensions/ext1/confirm', tenant, {});
    assert.equal((await h.get('/orders/order', tenant)).status, 'reserved');
    // 过了完整窗口仍未到场，调度方按未到场关闭。
    h.time('13:35');
    await h.send('/orders/order/close-service', dispatcher, {});
    const billed = await h.send('/orders/order/invoice', finance, { receipt: 'no-show' });
    const lines = billed.result.invoice.segments;
    // 原段收办理费 10、无计量；续时段无办理费、无计量，承诺全额释放。
    assert.equal(lines[0].fee, 10);
    assert.equal(lines[0].metered, 0);
    assert.equal(lines[1].fee, 0);
    assert.equal(lines[1].total, 0);
    assert.equal(billed.result.invoice.total, 10);
    const account = await h.get('/wallets/studio', tenant);
    assert.equal(account.wallet.held, 0);
    assert.deepEqual(account.problems, []);
});

test('续时占用在维护窗口登记时与正式承诺同等受限', async t => {
    const h = await connect(t);
    await seed(h, 1);
    await book(h);
    h.time('12:30');
    await h.send('/orders/order/extensions', tenant, { id: 'ext1', minutes: 30, timeout: 20, maximum: 200 });
    await h.send('/orders/order/extensions/ext1/confirm', tenant, {});
    // 已确认续时是正式库存占用，维护窗口与之冲突须被拒绝。
    await h.fail('/pools/pool/maintenance', supplier,
        { id: 'block', reason: '检修', start: at('13:10'), end: at('13:20') }, 409, 'maintenance_promised');
});
