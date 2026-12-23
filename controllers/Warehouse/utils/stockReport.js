// Laporan Periode stok (agent/WarehouseWaschen.md bagian B). Fungsi murni: data masuk, angka keluar.
//   Periode cutoff YYYY-MM = 26 bulan sebelumnya 00:00 → 25 bulan YYYY-MM 23:59:59 (WIB).
//   SO Resmi      = SO Management terakhir di periode; bila tidak ada → hitung terakhir apa pun (Set outlet / migrasi)
//   Stok Akhir    = SO Resmi + Stock In sesudahnya; periode tanpa SO → Stok Awal + Stock In
//   Pemakaian     = Stok Awal + Stock In − Stok Akhir
//   Selisih       = stok sistem tepat sebelum SO Management − SO Management

import { wibNow } from "../../../utils/timeWIB.js";

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pad = (n) => String(n).padStart(2, "0");

/** "YYYY-MM" periode cutoff yang sedang berjalan (tanggal ≥ 26 masuk periode bulan berikutnya). */
export function currentPeriod() {
    const d = wibNow();
    let y = d.getFullYear();
    let m = d.getMonth() + 1;
    if (d.getDate() >= 26) { m += 1; if (m > 12) { m = 1; y += 1; } }
    return `${y}-${pad(m)}`;
}

export function shiftPeriod(ym, delta) {
    const [y, m] = ym.split("-").map(Number);
    const idx = y * 12 + (m - 1) + delta;
    return `${Math.floor(idx / 12)}-${pad((idx % 12) + 1)}`;
}

export function periodBounds(ym) {
    const prev = shiftPeriod(ym, -1);
    return { start: `${prev}-26 00:00:00`, end: `${ym}-25 23:59:59`, startDate: `${prev}-26`, endDate: `${ym}-25` };
}

export function isValidPeriod(ym) {
    return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(ym || ""));
}

/**
 * counts : [{ item_id, qty_counted, qty_system_before, source, employee_id, at }] urut at naik
 * moves  : [{ item_id, qty (bertanda: + masuk, − keluar), at }]
 * custom : { start, end } "YYYY-MM-DD HH:mm:ss" — rentang Custom Tanggal (bukan periode cutoff).
 *          Stok Awal = stok berjalan tepat sebelum start (hitung terakhir + barang masuk sesudahnya).
 * @returns Map(item_id → baris laporan)
 */
export function buildPeriodReport(itemIds, counts, moves, ym, custom = null) {
    const P = custom || periodBounds(ym);
    const byItem = (rows) => {
        const m = new Map();
        for (const r of rows) {
            const k = Number(r.item_id);
            if (!m.has(k)) m.set(k, []);
            m.get(k).push(r);
        }
        return m;
    };
    const countMap = byItem(counts);
    const moveMap = byItem(moves);
    const out = new Map();

    for (const itemId of itemIds) {
        const cs = countMap.get(itemId) || [];
        const ms = moveMap.get(itemId) || [];
        const sumMoves = (after, until) =>
            r2(ms.filter((x) => (after == null || x.at > after) && x.at <= until).reduce((a, x) => a + Number(x.qty), 0));

        const officialBase = (bounds) => {
            const inP = cs.filter((c) => c.at >= bounds.start && c.at <= bounds.end);
            if (!inP.length) return null;
            const mg = inP.filter((c) => c.source === "management");
            return mg.length ? mg[mg.length - 1] : inP[inP.length - 1];
        };
        const movesIn = (B) =>
            r2(ms.filter((x) => x.at >= B.start && x.at <= B.end).reduce((a, x) => a + Number(x.qty), 0));
        const officialEnd = (ymX, guard = 0) => {
            const B = periodBounds(ymX);
            const base = officialBase(B);
            if (base) return r2(Number(base.qty_counted) + sumMoves(base.at, B.end));
            const hasEarlier = cs.some((c) => c.at < B.start);
            if (!hasEarlier || guard > 120) return sumMoves(null, B.end);
            return r2(officialEnd(shiftPeriod(ymX, -1), guard + 1) + movesIn(B));
        };

        const prevYm = shiftPeriod(ym, -1);
        const hasData = cs.some((c) => c.at <= P.end);
        // Periode cutover: saldo awal sistem baru (migrasi) = Stok Awal, Stock In dihitung sesudahnya
        const first = cs[0];
        const startsHere = first && first.source === "migrasi" && first.at >= P.start && first.at <= P.end;
        // Stok berjalan tepat sebelum `t` (Custom Tanggal): hitung terakhir sebelum t + barang masuk sesudahnya
        const runningBefore = (t) => {
            const prev = cs.filter((c) => c.at < t);
            const c = prev[prev.length - 1];
            return r2((c ? Number(c.qty_counted) : 0)
                + ms.filter((x) => (!c || x.at > c.at) && x.at < t).reduce((a, x) => a + Number(x.qty), 0));
        };
        const stokAwal = startsHere ? r2(first.qty_counted) : custom ? runningBefore(P.start) : officialEnd(prevYm);
        const stockIn = startsHere ? sumMoves(first.at, P.end) : movesIn(P);
        const inP = cs.filter((c) => c.at >= P.start && c.at <= P.end);
        const lastOf = (src) => {
            const f = inP.filter((c) => c.source === src);
            return f.length ? f[f.length - 1] : null;
        };
        const soOutlet = lastOf("outlet");
        const soMgmt = lastOf("management");
        const customBase = custom ? officialBase(P) : null;
        const stokAkhir = !custom ? officialEnd(ym)
            : customBase ? r2(Number(customBase.qty_counted) + sumMoves(customBase.at, P.end))
            : r2(stokAwal + stockIn);
        out.set(itemId, {
            has_data: hasData,
            stok_awal: stokAwal,
            stock_in: stockIn,
            so_outlet: soOutlet ? { qty: r2(soOutlet.qty_counted), at: soOutlet.at, employee_id: soOutlet.employee_id, source: soOutlet.source } : null,
            so_management: soMgmt ? { qty: r2(soMgmt.qty_counted), at: soMgmt.at, employee_id: soMgmt.employee_id } : null,
            stok_akhir: stokAkhir,
            pemakaian: r2(stokAwal + stockIn - stokAkhir),
            selisih: soMgmt && soMgmt.qty_system_before != null ? r2(Number(soMgmt.qty_system_before) - Number(soMgmt.qty_counted)) : null,
        });
    }
    return out;
}
