import { absent, allow, owns, type Actor, type Minute } from '../core.js';
import { getAllocation, getPool } from '../inventory/pools.js';
import { quoteById, orderById, viewOffer, priceSegments, type Order } from './contracts.js';
import { extensionById, orderExtensions } from './extensions.js';
import { summary } from '../metering/usage.js';
import { usageBySegment } from '../metering/splitting.js';
import type { State } from '../store.js';

function access(actor: Actor, tenant: string, supplier: string): void {
    if (actor.role === 'tenant') {
        owns(actor, 'tenant', tenant);
    } else if (actor.role === 'supplier') {
        owns(actor, 'supplier', supplier);
    } else {
        allow(actor, 'dispatcher', 'finance');
    }
}

export function quoteView(state: State, id: string, actor: Actor, now: Minute) {
    const offer = quoteById(state.quotes, id);
    access(actor, offer.tenant, offer.supplier);
    return viewOffer(offer, now);
}

export function extensionView(state: State, orderId: string, extensionId: string, actor: Actor, now: Minute) {
    const order = orderById(state.orders, orderId);
    access(actor, order.tenant, order.supplier);
    const record = extensionById(state.extensions, extensionId);
    if (record.orderId !== order.id) {
        absent('extension_missing', '该订单下没有这笔续时申请');
    }
    const allocation = getAllocation(state.inventory, order.id + '#ext#' + record.id);
    const lapsed = record.phase === 'offered' && record.expiresAt <= now;
    const effectivePhase = lapsed ? 'expired' : record.phase;
    const commitmentId = order.id + '#' + record.id;
    return {
        ...record,
        effectivePhase,
        allocation,
        commitment: actor.role !== 'supplier' && record.phase === 'confirmed'
            ? state.ledger.commitments[commitmentId] : undefined,
    };
}

export function orderView(state: State, id: string, actor: Actor) {
    const order = orderById(state.orders, id);
    access(actor, order.tenant, order.supplier);
    const meter = state.meters[id];
    const segments = priceSegments(order);
    const segmentUsage = meter
        ? usageBySegment(meter.readings, segments).map(item => ({
            key: item.segment.key,
            extensionId: item.segment.extensionId,
            tariffId: item.segment.tariffId,
            unitRate: item.segment.unitRate,
            start: item.segment.start,
            end: item.segment.end,
            ceiling: item.segment.ceiling,
            commitmentId: item.segment.commitmentId,
            unitMinutes: item.unitMinutes,
        }))
        : segments.map(segment => ({ ...segment, unitMinutes: 0 }));
    return {
        ...order,
        segments,
        segmentUsage,
        extensions: orderExtensions(state.extensions, id).map(record => ({
            id: record.id,
            start: record.start,
            end: record.end,
            phase: record.phase,
            tariffId: record.price.tariffId,
            unitRate: record.price.unitRate,
            ceiling: record.price.ceiling,
            expiresAt: record.expiresAt,
            decidedAt: record.decidedAt,
            reason: record.reason,
        })),
        allocation: getAllocation(state.inventory, order.id),
        metering: meter && summary(meter, order.end),
        commitment: actor.role !== 'supplier' ? state.ledger.commitments[id] : undefined,
    };
}

export function invoiceView(state: State, receipt: string, actor: Actor) {
    const id = state.ledger.receipts[receipt] ?? findOrderByReceipt(state, receipt);
    if (!id) {
        absent('receipt_missing', '没有查到结算回执');
    }
    const record = orderById(state.orders, id);
    access(actor, record.tenant, record.supplier);
    const meter = state.meters[id];
    const pool = getPool(state.inventory, record.poolId);
    return {
        orderId: id,
        tenant: record.tenant,
        provider: { id: record.supplier, poolId: pool.id, region: record.region },
        price: record.price,
        outcome: record.outcome,
        billedWindow: record.effectiveStart === undefined ? null : {
            start: record.effectiveStart,
            end: record.effectiveEnd,
        },
        meterReceipts: meter?.readings.map(r => r.receipt) ?? [],
        invoice: record.invoice,
        segments: record.invoice?.segments ?? [],
        commitment: actor.role !== 'supplier' ? state.ledger.commitments[id] : undefined,
    };
}

function findOrderByReceipt(state: State, receipt: string): string | undefined {
    return Object.values(state.orders).find(order => order.invoice?.receipt === receipt)?.id;
}

export function allOrders(state: State, actor: Actor, status?: Order['status'], after?: string, limit = 30) {
    const ordered = Object.values(state.orders)
        .filter(item => (actor.role !== 'tenant' || actor.id === item.tenant)
            && (actor.role !== 'supplier' || actor.id === item.supplier)
            && (!status || status === item.status) && (!after || item.id > after))
        .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        .slice(0, limit + 1);
    const visible = ordered.slice(0, limit);
    return { orders: visible, next: ordered.length > limit ? visible.at(-1)?.id : null };
}

export function pending(state: State, now: Minute, supplier?: string) {
    const unused = [];
    const live = [];
    const needsUse = [];
    const readyForBill = [];
    for (const order of Object.values(state.orders).sort((a, b) => a.end - b.end || a.id.localeCompare(b.id))) {
        if (supplier && supplier !== order.supplier) {
            continue;
        }
        if (order.status === 'reserved') {
            if (now >= order.end) {
                unused.push({ id: order.id, end: order.end });
            }
            continue;
        }
        if (order.status === 'running') {
            live.push({ id: order.id, lastMinute: order.end, overdue: order.end <= now });
            continue;
        }
        if (order.status !== 'awaiting_usage') {
            continue;
        }
        const meter = state.meters[order.id];
        const view = meter && summary(meter, order.end);
        if (view?.gaps.length) {
            needsUse.push({ id: order.id, gaps: view.gaps, supplier: order.supplier });
        } else {
            readyForBill.push({ id: order.id, outcome: order.outcome, supplier: order.supplier });
        }
    }
    return { unused, live, needsUse, readyForBill };
}
