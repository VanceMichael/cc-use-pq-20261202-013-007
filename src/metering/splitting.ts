import { intersects, type Window } from '../core.js';
import type { Reading } from './usage.js';
import type { PriceSegment } from '../orders/contracts.js';

export interface SegmentUsage {
    segment: PriceSegment;
    /** 该生效时段内分摊到的资源分钟量（整数）。 */
    unitMinutes: number;
    /** 落在该时段内、参与分摊的服务分钟数。 */
    coveredMinutes: number;
}

interface Split {
    segment: PriceSegment;
    minutes: number;
    usage: number;
}

/**
 * 供应方可能用一个连续服务身份只回报跨价目边界的总用量。
 * 按读数窗口与各生效时段的重叠服务分钟占比拆分总资源分钟量，
 * 使后台能用每段已确认的单价分别计费，而不是用新价重算旧用量。
 * 读数自身的单位分钟上限保证分摊后各段不会超过该段容量。
 */
export function splitReading(reading: Reading, segments: PriceSegment[]): Split[] {
    const overlaps = segments
        .filter(segment => intersects(segment, reading))
        .map(segment => ({ segment, minutes: overlapMinutes(segment, reading) }))
        .filter(item => item.minutes > 0);
    const totalMinutes = overlaps.reduce((sum, item) => sum + item.minutes, 0);
    if (!totalMinutes) {
        return [];
    }
    let allocated = 0;
    const splits: Split[] = overlaps.map((item, index) => {
        // 最后一段承担取整余量，保证各段之和精确等于回执总量。
        const usage = index === overlaps.length - 1
            ? reading.unitMinutes - allocated
            : Math.floor(reading.unitMinutes * item.minutes / totalMinutes);
        allocated += usage;
        return { segment: item.segment, minutes: item.minutes, usage };
    });
    return splits;
}

function overlapMinutes(a: Window, b: Window): number {
    return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
}

/** 把一个计量表的全部读数按生效时段汇总，返回每段的实际资源分钟量。 */
export function usageBySegment(readings: Reading[], segments: PriceSegment[]): SegmentUsage[] {
    const totals = new Map<string, { usage: number; covered: number }>();
    for (const reading of readings) {
        for (const split of splitReading(reading, segments)) {
            const current = totals.get(split.segment.key) ?? { usage: 0, covered: 0 };
            current.usage += split.usage;
            current.covered += split.minutes;
            totals.set(split.segment.key, current);
        }
    }
    return segments.map(segment => {
        const value = totals.get(segment.key) ?? { usage: 0, covered: 0 };
        return { segment, unitMinutes: value.usage, coveredMinutes: value.covered };
    });
}
