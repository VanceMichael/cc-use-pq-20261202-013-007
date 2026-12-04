import { conflict, duration, moneyProduct, type Minute } from '../core.js';
import * as inventory from '../inventory/pools.js';
import { activeIncident } from '../inventory/incidents.js';
import * as tariffs from '../billing/tariffs.js';
import * as accounts from '../billing/ledger.js';
import * as deals from './contracts.js';
import * as extensions from './extensions.js';
import type { State } from '../store.js';

interface ExtensionInput {
    id: string;
    minutes: number;
    timeout: number;
    maximum: number;
    voucherId?: string;
}

/**
 * 续时申请（第一阶段）：在原订单上登记一笔紧邻的新时段，
 * 用新时段适用的价目报价，并向库存做短时占位。此时不动用资金，
 * 原服务照常运行到原约定结束时间。续时段不另收办理费，价格上限只按
 * 新时段时长 × 资源数 × 新单价计量，绝不重算旧时段已确认的价格。
 */
export function requestExtension(state: State, order: deals.Order, input: ExtensionInput, now: Minute) {
    if (activeIncident(state, order.poolId)) {
        conflict('pool_fault', '资源池因故障暂不接受续时');
    }
    const window = extensions.extensionWindow(order, input.minutes, now);
    const rate = tariffs.priceFor(state.tariffs, order.poolId, window, order.units);
    const price = {
        tariffId: rate.tariffId,
        unitRate: rate.unitRate,
        bookingFee: 0,
        cancelFee: 0,
        ceiling: moneyProduct(duration(window), order.units, rate.unitRate),
    };
    const record = extensions.recordExtension(state.extensions, order, {
        id: input.id,
        window,
        units: order.units,
        timeout: input.timeout,
        maximum: input.maximum,
        voucherId: input.voucherId,
    }, price, now);
    // 先登记申请再占位；占位失败则整笔回滚，申请不会留下半条状态。
    inventory.offerExtension(state.inventory, {
        id: allocationId(order.id, record.id),
        poolId: order.poolId,
        start: record.start,
        end: record.end,
        units: record.units,
        expiresAt: record.expiresAt,
    }, now);
    return record;
}

/**
 * 续时确认（第二阶段）：租户接受新价格上限后，重新校验库存与支付能力，
 * 把占位转为正式占用并追加一笔独立资金承诺。任一步失败都回滚前面的改动，
 * 占位与申请保持原状，原订单仍可按原价格关闭结算。
 */
export function confirmExtension(state: State, order: deals.Order, record: extensions.ExtensionRequest, now: Minute) {
    extensions.requireOffered(record, now);
    const holdId = allocationId(order.id, record.id);
    inventory.book(state.inventory, holdId, now);
    let commitment;
    try {
        commitment = accounts.reserve(state.ledger, commitmentId(order.id, record.id),
            order.tenant, order.region, record.end, record.price.ceiling, now, record.voucherId);
    } catch (error) {
        // 资金承诺失败：把已转正式的占用退回为短时占位，整笔确认不留部分状态。
        inventory.reopenHold(state.inventory, holdId, now);
        throw error;
    }
    const segment = extensions.confirmExtension(order, record, now);
    return { extension: record, segment, commitment };
}

/** 租户拒绝新价格（或主动放弃）：释放尚未确认的占位，时段可重新卖给别家。 */
export function rejectExtension(state: State, order: deals.Order, record: extensions.ExtensionRequest, reason: string, now: Minute) {
    extensions.rejectExtension(record, now, reason);
    inventory.release(state.inventory, allocationId(order.id, record.id), now, reason);
    return record;
}

/** 清理届期未确认的续时占位，把对应时段释放回可售库存。 */
export function sweepExtensions(state: State, now: Minute): string[] {
    const expired: string[] = [];
    for (const record of Object.values(state.extensions)) {
        if (record.phase !== 'offered' || record.expiresAt > now) {
            continue;
        }
        extensions.expireExtension(record, now);
        inventory.release(state.inventory, allocationId(record.orderId, record.id), now, record.reason ?? '续时占位届期');
        expired.push(record.id);
    }
    return expired.sort();
}

/** 订单结束时，关闭其所有仍有效或已确认的续时占用，避免库存被长期挂住。 */
export function releaseExtensionAllocations(state: State, order: deals.Order, now: Minute, reason: string): string[] {
    const released: string[] = [];
    for (const record of extensions.orderExtensions(state.extensions, order.id)) {
        const allocation = state.inventory.allocations[allocationId(order.id, record.id)];
        if (allocation && allocation.state !== 'closed') {
            inventory.release(state.inventory, allocation.id, now, reason);
            released.push(record.id);
        }
        if (record.phase === 'offered') {
            extensions.forceCloseOffered(record, now, reason);
        }
    }
    return released;
}

export function allocationId(orderId: string, extensionId: string): string {
    return orderId + '#ext#' + extensionId;
}

export function commitmentId(orderId: string, extensionId: string): string {
    return orderId + '#' + extensionId;
}
