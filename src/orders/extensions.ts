import { conflict, invalid, lookup, unique, validWindow, type Minute, type Window } from '../core.js';
import type { Price } from '../billing/tariffs.js';
import type { Order, PriceSegment } from './contracts.js';

export type ExtensionPhase = 'offered' | 'confirmed' | 'rejected' | 'expired';

export interface ExtensionRequest extends Window {
    id: string;
    orderId: string;
    tenant: string;
    poolId: string;
    units: number;
    timeout: number;
    maximum: number;
    voucherId?: string;
    phase: ExtensionPhase;
    createdAt: Minute;
    expiresAt: Minute;
    price: Price;
    reason?: string;
    decidedAt?: Minute;
}

export type { PriceSegment };

export function extensionById(extensions: Record<string, ExtensionRequest>, id: string): ExtensionRequest {
    return lookup(extensions, id, '续时申请');
}

export function orderExtensions(extensions: Record<string, ExtensionRequest>, orderId: string): ExtensionRequest[] {
    return Object.values(extensions)
        .filter(item => item.orderId === orderId)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

/** 续时必须紧接着订单当前已确认的结束时刻，保持同一次连续执行。 */
export function extensionWindow(order: Order, length: number, now: Minute): Window {
    if (order.status !== 'reserved' && order.status !== 'running') {
        conflict('order_not_extendable', '已经结束或已结算的订单不能再办理续时');
    }
    if (order.end <= now) {
        conflict('service_window_closed', '原服务时段已经截止，续时须在截止前办理');
    }
    if (!Number.isSafeInteger(length) || length < 1 || length > 7 * 1440) {
        invalid('invalid_window', '续时时长须为 1 分钟至 7 天之间的整数');
    }
    const window = { start: order.end, end: order.end + length };
    validWindow(window, 7 * 1440);
    return window;
}

export function recordExtension(
    extensions: Record<string, ExtensionRequest>,
    order: Order,
    input: { id: string; window: Window; units: number; timeout: number; maximum: number; voucherId?: string },
    price: Price,
    now: Minute,
): ExtensionRequest {
    unique(extensions, input.id, '续时申请');
    if (input.window.start !== order.end) {
        invalid('extension_not_adjacent', '续时时段必须从原订单当前结束时刻开始');
    }
    if (price.ceiling > input.maximum) {
        invalid('price_ceiling', '续时金额高于企业接受的上限');
    }
    // 同一时刻可能有两笔重叠的续时申请，各自独立编号并各自占位；库存只允许一笔最终确认。
    const item: ExtensionRequest = {
        id: input.id,
        orderId: order.id,
        tenant: order.tenant,
        poolId: order.poolId,
        units: input.units,
        timeout: input.timeout,
        maximum: input.maximum,
        voucherId: input.voucherId,
        start: input.window.start,
        end: input.window.end,
        phase: 'offered',
        createdAt: now,
        expiresAt: Math.min(now + input.timeout, input.window.start),
        price,
    };
    extensions[item.id] = item;
    return item;
}

export function requireOffered(extension: ExtensionRequest, now: Minute): void {
    if (extension.phase === 'offered') {
        if (extension.expiresAt <= now) {
            conflict('extension_expired', '续时占位已经届期，须重新申请');
        }
        return;
    }
    if (extension.phase === 'expired') {
        conflict('extension_expired', '续时占位已经届期，须重新申请');
    }
    conflict('extension_final', '该续时申请已经确认或关闭，不能再次办理');
}

export function confirmExtension(order: Order, extension: ExtensionRequest, now: Minute): PriceSegment {
    requireOffered(extension, now);
    if (order.status !== 'reserved' && order.status !== 'running') {
        conflict('order_not_extendable', '原订单已经结束，不能再确认续时');
    }
    if (extension.start !== order.end) {
        conflict('extension_superseded', '已有另一笔续时先获确认，本申请的起点不再衔接订单');
    }
    const segment: PriceSegment = {
        key: order.id + '#' + extension.id,
        extensionId: extension.id,
        tariffId: extension.price.tariffId,
        unitRate: extension.price.unitRate,
        start: extension.start,
        end: extension.end,
        ceiling: extension.price.ceiling,
        commitmentId: order.id + '#' + extension.id,
    };
    order.segments = [...(order.segments ?? []), segment];
    order.end = extension.end;
    extension.phase = 'confirmed';
    extension.decidedAt = now;
    return segment;
}

export function rejectExtension(extension: ExtensionRequest, now: Minute, reason: string): void {
    requireOffered(extension, now);
    extension.phase = 'rejected';
    extension.decidedAt = now;
    extension.reason = reason;
}

export function expireExtension(extension: ExtensionRequest, now: Minute): void {
    if (extension.phase !== 'offered' || extension.expiresAt > now) {
        return;
    }
    extension.phase = 'expired';
    extension.decidedAt = now;
    extension.reason = '续时占位届期';
}

/** 订单已经结束时，强制把仍在等待确认的续时申请作废（不受占位届期时刻限制）。 */
export function forceCloseOffered(extension: ExtensionRequest, now: Minute, reason: string): void {
    if (extension.phase !== 'offered') {
        return;
    }
    extension.phase = 'expired';
    extension.decidedAt = now;
    extension.reason = reason;
}
