"use client";
import { getSetting, setSetting } from "./data";
import { n, round2 } from "./utils";

const LOTS_KEY = "stock_lots";

/** Load all FIFO stock lots from app_settings. */
export async function getLots() {
  const raw = await getSetting(LOTS_KEY, []);
  return Array.isArray(raw) ? raw : [];
}

/** Persist FIFO stock lots to app_settings (pruning fully depleted lots older than 90 days if huge). */
export async function saveLots(lots) {
  await setSetting(LOTS_KEY, lots);
}

function makeLotId() {
  return "lot_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7);
}

/**
 * Ensure a product with existing stock > 0 but no active lots has an Opening Stock lot
 * so FIFO consumption and valuation stay consistent with existing catalog stock.
 */
export function ensureProductLot(lots, product) {
  if (!product?.id || n(product.stock) <= 0) return lots;
  const hasAny = lots.some((l) => l.product_id === product.id && n(l.qty_remaining) > 0);
  if (hasAny) return lots;
  return [
    ...lots,
    {
      id: makeLotId(),
      product_id: product.id,
      ref: "Opening Stock",
      unit_cost: round2(n(product.cost)),
      qty_initial: n(product.stock),
      qty_remaining: n(product.stock),
      created_at: product.created_at || new Date().toISOString(),
    },
  ];
}

/** Add new FIFO lots (e.g. Purchase Received, Opening Stock, Stock Adjustment +). */
export function addLots(lots, entries) {
  const next = [...lots];
  for (const e of entries) {
    const qty = n(e.qty);
    if (!e.product_id || qty <= 0) continue;
    next.push({
      id: makeLotId(),
      product_id: e.product_id,
      ref: e.ref || "Purchase",
      unit_cost: round2(n(e.unit_cost)),
      qty_initial: qty,
      qty_remaining: qty,
      created_at: e.created_at || new Date().toISOString(),
    });
  }
  return next;
}

/**
 * Consume `qty` units from oldest active lots (FIFO) for a product.
 * Returns { totalCost, unitCost, breakdown, nextLots }.
 */
export function consumeFifo(lots, product, qty) {
  const targetQty = n(qty);
  const fallbackCost = round2(n(product?.cost));
  if (!product?.id || targetQty <= 0) {
    return { totalCost: 0, unitCost: fallbackCost, breakdown: [], nextLots: lots };
  }

  let working = ensureProductLot(lots, product).map((l) => ({ ...l }));
  const activeIndices = working
    .map((l, idx) => ({ l, idx }))
    .filter(({ l }) => l.product_id === product.id && n(l.qty_remaining) > 0)
    .sort((a, b) => new Date(a.l.created_at) - new Date(b.l.created_at));

  let remaining = targetQty;
  let totalCost = 0;
  const breakdown = [];

  for (const { l, idx } of activeIndices) {
    if (remaining <= 0) break;
    const avail = n(l.qty_remaining);
    const take = Math.min(avail, remaining);
    working[idx].qty_remaining = round2(avail - take);
    remaining = round2(remaining - take);
    totalCost += take * n(l.unit_cost);
    breakdown.push({ lot_id: l.id, ref: l.ref, qty: take, unit_cost: n(l.unit_cost) });
  }

  if (remaining > 0) {
    totalCost += remaining * fallbackCost;
    breakdown.push({ lot_id: null, ref: "Fallback", qty: remaining, unit_cost: fallbackCost });
  }

  const finalTotal = round2(totalCost);
  return {
    totalCost: finalTotal,
    unitCost: round2(finalTotal / targetQty),
    breakdown,
    nextLots: working,
  };
}

/** Restore stock back into FIFO lots (e.g. Sale Void or Sales Return). */
export function restoreFifo(lots, productId, qty, unitCost, ref) {
  const q = n(qty);
  if (!productId || q <= 0) return lots;
  return [
    ...lots,
    {
      id: makeLotId(),
      product_id: productId,
      ref: ref || "Return",
      unit_cost: round2(n(unitCost)),
      qty_initial: q,
      qty_remaining: q,
      created_at: new Date().toISOString(),
    },
  ];
}

/** Remove/reverse lots when a Received PO is deleted or returned. */
export function reversePurchaseLots(lots, poNo, items) {
  let working = lots.map((l) => ({ ...l }));
  // First remove any untouched/remaining lots created by this PO
  const remainingToDeduct = new Map();
  for (const i of items || []) {
    if (!i.product_id) continue;
    remainingToDeduct.set(i.product_id, (remainingToDeduct.get(i.product_id) || 0) + n(i.qty));
  }

  working = working.filter((l) => {
    if (l.ref !== poNo) return true;
    const rem = remainingToDeduct.get(l.product_id) || 0;
    if (rem <= 0) return true;
    const deduct = Math.min(n(l.qty_remaining), rem);
    remainingToDeduct.set(l.product_id, round2(rem - deduct));
    l.qty_remaining = round2(n(l.qty_remaining) - deduct);
    return n(l.qty_remaining) > 0;
  });

  // If part of that PO was already sold and remainder still needs deduction from newest lots
  for (const [productId, rem] of remainingToDeduct.entries()) {
    let left = rem;
    if (left <= 0) continue;
    const prodLots = working
      .map((l, idx) => ({ l, idx }))
      .filter(({ l }) => l.product_id === productId && n(l.qty_remaining) > 0)
      .sort((a, b) => new Date(b.l.created_at) - new Date(a.l.created_at));
    for (const { l, idx } of prodLots) {
      if (left <= 0) break;
      const take = Math.min(n(l.qty_remaining), left);
      working[idx].qty_remaining = round2(n(l.qty_remaining) - take);
      left = round2(left - take);
    }
  }

  return working.filter((l) => n(l.qty_remaining) > 0);
}

/** Build a summary Map(product_id -> { qty, value, activeCost, latestCost, lots }) for active lots. */
export function buildLotSummary(lots) {
  const map = new Map();
  const sorted = [...(lots || [])]
    .filter((l) => n(l.qty_remaining) > 0)
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

  for (const l of sorted) {
    const cur = map.get(l.product_id) || { qty: 0, value: 0, activeCost: n(l.unit_cost), latestCost: n(l.unit_cost), lots: [] };
    cur.qty = round2(cur.qty + n(l.qty_remaining));
    cur.value = round2(cur.value + n(l.qty_remaining) * n(l.unit_cost));
    cur.latestCost = n(l.unit_cost);
    cur.lots.push(l);
    map.set(l.product_id, cur);
  }
  return map;
}
