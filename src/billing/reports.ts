import { validWindow, type Window } from '../core.js';
import type { Invoice, Order } from '../orders/contracts.js';
import { priceSegments } from '../orders/contracts.js';
import type { State } from '../store.js';

interface Rollup {
    orders: number;
    unitMinutes: number;
    fees: number;
    metered: number;
    billed: number;
    wallet: number;
    voucher: number;
}

function emptyTotals(): Rollup {
    return { orders: 0, unitMinutes: 0, fees: 0, metered: 0, billed: 0, wallet: 0, voucher: 0 };
}

function collect(totals: Rollup, invoice: Invoice): void {
    totals.orders += 1;
    totals.unitMinutes += invoice.usage;
    totals.fees += invoice.fee;
    totals.metered += invoice.metered;
    totals.billed += invoice.total;
    totals.wallet += invoice.wallet;
    totals.voucher += invoice.voucher;
}

function matchesLedger(state: State, order: Order, invoice: Invoice) {
    const segments = priceSegments(order);
    if (order.status !== 'settled' || state.ledger.receipts[invoice.receipt + ':' + order.id] !== order.id) {
        return false;
    }
    // 每个生效时段（原订单与历次续时）都要有一笔已关闭的独立承诺并与发票分段对齐。
    for (const segment of segments) {
        const commitment = state.ledger.commitments[segment.commitmentId];
        const line = invoice.segments?.find(item => item.key === segment.key);
        if (!commitment || commitment.state !== 'closed' || !line) {
            return false;
        }
        if (commitment.receipt !== invoice.receipt + ':' + segment.key
            || commitment.voucherPaid !== line.voucher
            || commitment.walletPaid !== line.wallet
            || line.wallet + line.voucher !== line.total
            || line.fee + line.metered !== line.total
            || line.total > segment.ceiling) {
            return false;
        }
    }
    const totalVoucher = (invoice.segments ?? []).reduce((sum, line) => sum + line.voucher, 0);
    const totalWallet = (invoice.segments ?? []).reduce((sum, line) => sum + line.wallet, 0);
    return totalVoucher === invoice.voucher && totalWallet === invoice.wallet
        && invoice.wallet + invoice.voucher === invoice.total
        && invoice.fee + invoice.metered === invoice.total
        && (invoice.segments ?? []).length === segments.length;
}

export function reconciliation(state: State, window: Window, limit: number, after?: string, supplier?: string) {
    validWindow(window, 90 * 1440);
    const groups = new Map<string, Rollup>();
    const total = emptyTotals();
    const issues = [];
    const lines = [];
    for (const order of Object.values(state.orders).sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
        const invoice = order.invoice;
        if (!invoice || invoice.at < window.start || invoice.at >= window.end || (supplier && order.supplier !== supplier)) {
            continue;
        }
        const rollup = groups.get(order.supplier) ?? emptyTotals();
        collect(rollup, invoice);
        groups.set(order.supplier, rollup);
        collect(total, invoice);
        const reconciled = matchesLedger(state, order, invoice);
        if (!reconciled) {
            issues.push({ orderId: order.id, receipt: invoice.receipt });
        }
        if ((!after || order.id > after) && lines.length <= limit) {
            lines.push({ orderId: order.id, tenant: order.tenant, supplier: order.supplier, invoice, reconciled });
        }
    }
    const page = lines.slice(0, limit);
    return {
        ...window,
        total,
        suppliers: [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([id, rollup]) => ({ id, ...rollup })),
        page,
        next: lines.length > limit ? page.at(-1)?.orderId : null,
        issues,
    };
}
