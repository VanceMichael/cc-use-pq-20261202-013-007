import { conflict, lookup, type Minute } from '../core.js';
import * as inventory from '../inventory/pools.js';
import { activeIncident, type Incident } from '../inventory/incidents.js';
import * as tariffs from '../billing/tariffs.js';
import * as accounts from '../billing/ledger.js';
import * as usage from '../metering/usage.js';
import { usageBySegment } from '../metering/splitting.js';
import * as deals from './contracts.js';
import * as extensionFlow from './extension-workflow.js';
import type { State } from '../store.js';

export function quote(state: State, input: deals.Request, now: Minute) {
    const pool = inventory.getPool(state.inventory, input.poolId);
    if (activeIncident(state, pool.id)) {
        conflict('pool_fault', '资源池因故障暂不接单');
    }
    const price = tariffs.priceFor(state.tariffs, pool.id, input, input.units);
    accounts.affordability(state.ledger, input.tenant, pool.region, input.end, price.ceiling, now, input.voucherId);
    const offer = deals.recordQuote(state.quotes, input, price, {
        supplier: pool.supplier, region: pool.region, profile: pool.profile,
    }, now);
    inventory.offer(state.inventory, {
        id: offer.id, poolId: offer.poolId, start: offer.start, end: offer.end,
        units: offer.units, expiresAt: offer.expiresAt,
    }, now);
    return offer;
}

export function confirm(state: State, offer: deals.Offer, now: Minute) {
    deals.requireLive(offer, now);
    inventory.book(state.inventory, offer.id, now);
    const commitment = accounts.reserve(state.ledger, offer.id, offer.tenant, offer.region,
        offer.end, offer.price.ceiling, now, offer.voucherId);
    const order = deals.sign(state.orders, offer, now);
    return { order, commitment };
}

export function discardQuote(state: State, offer: deals.Offer, cause: string, now: Minute) {
    deals.voidOffer(offer, now, cause);
    inventory.release(state.inventory, offer.id, now, offer.reason ?? cause);
    return offer;
}

export function retireOffers(state: State, ids: string[], cause: string, now: Minute): string[] {
    return ids.map(id => discardQuote(state, deals.quoteById(state.quotes, id), cause, now).id);
}

export function expirySweep(state: State, now: Minute) {
    const expired = Object.values(state.quotes)
        .filter(offer => offer.phase === 'offered' && offer.expiresAt <= now);
    return expired.map(offer => discardQuote(state, offer, '报价届期', now).id).sort();
}

export function activate(state: State, order: deals.Order, now: Minute) {
    if (activeIncident(state, order.poolId)) {
        conflict('pool_fault', '资源池故障尚未恢复，暂不能开始租用');
    }
    deals.enter(order, now);
    state.meters[order.id] = usage.start(order.id, order.supplier, order.units, now);
    return order;
}

export function terminate(state: State, order: deals.Order, now: Minute) {
    if (order.status === 'running') {
        deals.finish(order, now);
        usage.stop(lookup(state.meters, order.id, '计量记录'), order.effectiveEnd!);
    } else {
        deals.cancel(order, now);
    }
    inventory.release(state.inventory, order.id, now, order.outcome!);
    const extensions = extensionFlow.releaseExtensionAllocations(state, order, now, '服务结束，续时未生效部分释放');
    return { order, releasedExtensions: extensions };
}

export function terminateForFault(state: State, order: deals.Order, incident: Incident, now: Minute) {
    const meter = state.meters[order.id];
    if (meter) {
        const cutoff = Math.max(meter.startedAt, Math.min(order.end, incident.observed));
        usage.stop(meter, cutoff);
        order.effectiveEnd = cutoff;
    } else {
        order.effectiveEnd = Math.min(now, order.end);
    }
    order.incidentId = incident.id;
    order.status = 'awaiting_usage';
    order.outcome = 'fault';
    inventory.release(state.inventory, order.id, now, '资源池故障');
    const extensions = extensionFlow.releaseExtensionAllocations(state, order, now, '资源池故障，续时占用释放');
    return { order, releasedExtensions: extensions };
}

export function invoice(state: State, order: deals.Order, receipt: string, now: Minute) {
    const outcome = order.outcome;
    if (order.status !== 'awaiting_usage' || !outcome) {
        conflict('order_not_invoiceable', '订单尚未达到可结算状态');
    }
    if (Object.values(state.orders).some(item => item.invoice?.receipt === receipt)) {
        conflict('exists', '结算回执编号已经使用');
    }
    const meter = state.meters[order.id];
    const totalUsage = meter ? usage.seal(meter, now) : 0;
    const segments = deals.priceSegments(order);
    // 按生效时段拆出各段实际用量：跨价目边界的回执按覆盖分钟比例分摊，各段用各自单价。
    const segmentUsage = meter
        ? usageBySegment(meter.readings, segments).map(item => ({ key: item.segment.key, unitMinutes: item.unitMinutes }))
        : segments.map(segment => ({ key: segment.key, unitMinutes: 0 }));
    const originalFee = outcome === 'fault' ? 0
        : outcome === 'cancelled' ? order.price.cancelFee
        : outcome === 'no_show' ? order.price.bookingFee
        : order.price.bookingFee;
    const priced = tariffs.chargeSegments(segments, segmentUsage, outcome, originalFee);
    // 逐段用各自独立的资金承诺扣款并释放剩余预留。
    const segmentDetails = priced.lines.map(line => {
        const segment = segments.find(item => item.key === line.key)!;
        const charge = accounts.reconcile(state.ledger, segment.commitmentId,
            receipt + ':' + segment.key, line.total, now);
        return {
            key: line.key,
            extensionId: line.extensionId,
            tariffId: line.tariffId,
            unitRate: line.unitRate,
            start: segment.start,
            end: segment.end,
            usage: line.usage,
            fee: line.fee,
            metered: line.metered,
            total: line.total,
            ceiling: line.ceiling,
            voucher: charge.voucherPaid!,
            wallet: charge.walletPaid!,
        };
    });
    const voucher = segmentDetails.reduce((sum, line) => sum + line.voucher, 0);
    const wallet = segmentDetails.reduce((sum, line) => sum + line.wallet, 0);
    return deals.close(order, {
        receipt, at: now, usage: totalUsage, rate: order.price.unitRate,
        fee: priced.fee, metered: priced.metered, total: priced.total, voucher, wallet,
        segments: segmentDetails,
    });
}
