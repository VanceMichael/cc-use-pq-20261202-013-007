import { conflict, duration, intersects, invalid, moneyProduct, unique, validWindow, within, type Minute, type Window } from '../core.js';

export interface Tariff extends Window {
    id: string;
    poolId: string;
    unitRate: number;
    bookingFee: number;
    cancelFee: number;
    withdrawnAt?: Minute;
}

export interface Price {
    tariffId: string;
    unitRate: number;
    bookingFee: number;
    cancelFee: number;
    ceiling: number;
}

export function add(tariffs: Record<string, Tariff>, record: Tariff, now: Minute): Tariff {
    unique(tariffs, record.id, '价目');
    validWindow(record, 365 * 1440);
    if (record.start < now || record.cancelFee > record.bookingFee) {
        invalid('tariff_terms', '价目须向未来生效，取消费用不得高于办理费');
    }
    if (Object.values(tariffs).some(existing => existing.poolId === record.poolId
        && existing.withdrawnAt === undefined && intersects(existing, record))) {
        conflict('tariff_overlap', '同一资源池同一时间只能有一个生效价目');
    }
    tariffs[record.id] = record;
    return record;
}

export function withdraw(tariff: Tariff, now: Minute): Tariff {
    if (tariff.withdrawnAt !== undefined || tariff.end <= now) {
        conflict('tariff_inactive', '该价目已停用或到期');
    }
    tariff.withdrawnAt = now;
    return tariff;
}

export function priceFor(tariffs: Record<string, Tariff>, poolId: string, request: Window, units: number): Price {
    const tariff = Object.values(tariffs).find(record => record.poolId === poolId && record.withdrawnAt === undefined && within(request, record));
    if (!tariff) {
        conflict('no_complete_rate', '一个价目需覆盖完整预约时段');
    }
    return {
        tariffId: tariff.id,
        unitRate: tariff.unitRate,
        bookingFee: tariff.bookingFee,
        cancelFee: tariff.cancelFee,
        ceiling: moneyProduct(duration(request), units, tariff.unitRate) + tariff.bookingFee,
    };
}

export function charge(price: Price, usage: number, outcome: 'finished' | 'cancelled' | 'no_show' | 'fault'): { fee: number; metered: number; total: number } {
    const fee = outcome === 'fault' ? 0 : outcome === 'cancelled' ? price.cancelFee : price.bookingFee;
    const metered = moneyProduct(usage, price.unitRate);
    if (fee + metered > price.ceiling) {
        conflict('charge_outside_quote', '费用总额超过企业已确认的最高费用');
    }
    return { fee, metered, total: fee + metered };
}

export interface SegmentCharge {
    key: string;
    extensionId: string | null;
    tariffId: string;
    unitRate: number;
    usage: number;
    fee: number;
    metered: number;
    total: number;
    ceiling: number;
}

/**
 * 按每个已确认生效时段分别计费：
 * 办理/取消/未到场办理费只属于原订单首段；故障全程免费。
 * 各段用量按其自身已确认的单价计费，绝不以新价目重算旧时段用量，
 * 并逐段校验不超过该段已承诺的费用上限。
 */
export function chargeSegments(
    segments: { key: string; extensionId: string | null; tariffId: string; unitRate: number; ceiling: number }[],
    usageBySegment: { key: string; unitMinutes: number }[],
    outcome: 'finished' | 'cancelled' | 'no_show' | 'fault',
    originalFee: number,
): { fee: number; metered: number; total: number; lines: SegmentCharge[] } {
    const usageOf = new Map(usageBySegment.map(item => [item.key, item.unitMinutes]));
    const lines: SegmentCharge[] = segments.map((segment, index) => {
        const usage = usageOf.get(segment.key) ?? 0;
        // 办理/取消/未到场办理费只属于原订单首段；故障全程免费；续时段只收计量费。
        const fee = index === 0 && outcome !== 'fault' ? originalFee : 0;
        const metered = moneyProduct(usage, segment.unitRate);
        const line: SegmentCharge = {
            key: segment.key,
            extensionId: segment.extensionId,
            tariffId: segment.tariffId,
            unitRate: segment.unitRate,
            usage,
            fee,
            metered,
            total: metered + fee,
            ceiling: segment.ceiling,
        };
        if (line.total > segment.ceiling) {
            conflict('charge_outside_quote', '某生效时段费用超过该段已确认的最高费用');
        }
        return line;
    });
    const metered = lines.reduce((sum, line) => sum + line.metered, 0);
    const fee = lines.reduce((sum, line) => sum + line.fee, 0);
    return { fee, metered, total: fee + metered, lines };
}

export function offers(tariffs: Record<string, Tariff>, poolId: string, now: Minute) {
    return Object.values(tariffs).filter(record => record.poolId === poolId && record.end > now && record.withdrawnAt === undefined)
        .sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
}
