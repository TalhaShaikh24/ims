"use client";
import { useMemo, useRef, useState } from "react";
import { CircleDollarSign, ClipboardList, PackageCheck, Pencil, Plus, Search, Trash2 } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { logAudit, useTable } from "@/lib/data";
import { addLots, ensureProductLot, getLots, reversePurchaseLots, saveLots } from "@/lib/fifo";
import { docNo, fmtDate, money, n, round2 } from "@/lib/utils";
import { useBranch } from "@/components/Shell";
import { Button, Card, DataTable, Field, Input, Modal, PageHeader, SchemaBanner, Select, StatCard, statusBadge, useToast } from "@/components/ui";
import QuickAddSelect from "@/components/QuickAddSelect";

export default function PurchasesPage() {
  const toast = useToast();
  const { branchId, branches } = useBranch();
  const poQ = useTable("purchases", (q) => q.order("created_at", { ascending: false }));
  const supQ = useTable("suppliers", (q) => q.order("name"));
  const prodQ = useTable("products", (q) => q.order("name"));
  const [search, setSearch] = useState("");
  const [statusF, setStatusF] = useState("all");
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState({ supplier_id: "", order_date: "", status: "Pending", amount_paid: "" });
  const [lines, setLines] = useState([]);
  const [pick, setPick] = useState({ product_id: "", qty: "", unit_cost: "" });
  const [prodQuery, setProdQuery] = useState("");
  const [prodDrop, setProdDrop] = useState(false);
  const [creatingProd, setCreatingProd] = useState(false);
  const [saving, setSaving] = useState(false);
  const qtyRef = useRef(null);

  const supName = useMemo(() => new Map(supQ.rows.map((s) => [s.id, s.name])), [supQ.rows]);
  const rows = poQ.rows.filter((p) => (statusF === "all" || p.status === statusF) && (p.po_no + (supName.get(p.supplier_id) || "")).toLowerCase().includes(search.toLowerCase()));
  const totalAmount = rows.reduce((a, p) => a + n(p.total), 0);
  const total = lines.reduce((a, l) => a + n(l.qty) * n(l.unit_cost), 0);

  const matchedProds = useMemo(() => {
    const q = prodQuery.trim().toLowerCase();
    if (!q) return prodQ.rows.slice(0, 25);
    return prodQ.rows.filter((p) => (p.name + " " + (p.sku || "")).toLowerCase().includes(q)).slice(0, 25);
  }, [prodQ.rows, prodQuery]);

  function openAdd() { setEditing(null); setForm({ supplier_id: "", order_date: new Date().toISOString().slice(0, 10), status: "Received", amount_paid: "" }); setLines([]); setPick({ product_id: "", qty: "", unit_cost: "" }); setProdQuery(""); setOpen(true); }
  async function openEdit(p) {
    setEditing(p);
    setForm({ supplier_id: p.supplier_id || "", order_date: p.order_date || "", status: p.status, amount_paid: p.amount_paid });
    setPick({ product_id: "", qty: "", unit_cost: "" }); setProdQuery("");
    const sb = supabase();
    if (sb) { const { data } = await sb.from("purchase_items").select("*").eq("purchase_id", p.id); setLines((data || []).map((i) => ({ product_id: i.product_id, product_name: i.product_name, qty: n(i.qty), unit_cost: n(i.unit_cost) }))); }
    setOpen(true);
  }
  function selectProd(p) {
    setPick((cur) => ({ ...cur, product_id: p.id, unit_cost: cur.unit_cost !== "" ? cur.unit_cost : String(n(p.cost)) }));
    setProdQuery(p.name);
    setProdDrop(false);
    setTimeout(() => qtyRef.current?.focus(), 30);
  }
  async function quickCreateProd() {
    const name = prodQuery.trim();
    if (!name || creatingProd) return;
    const sb = supabase(); if (!sb) return toast("Supabase is not configured.", "error");
    setCreatingProd(true);
    const { data, error } = await sb.from("products").insert({
      name,
      sku: docNo("SKU"),
      price: 0,
      cost: n(pick.unit_cost),
      stock: 0,
      low_stock_at: 5,
      is_active: true,
    }).select().single();
    setCreatingProd(false);
    if (error) return toast(error.message, "error");
    await logAudit("Create", `Product (Quick PO): ${data.name} (${data.sku})`);
    toast(`Product "${data.name}" created.`);
    prodQ.reload();
    selectProd(data);
  }
  function addLine() {
    const prod = prodQ.rows.find((x) => x.id === pick.product_id);
    if (!prod || !n(pick.qty)) return toast("Select a product and quantity first.", "warn");
    setLines((l) => [...l, { product_id: prod.id, product_name: prod.name, qty: n(pick.qty), unit_cost: pick.unit_cost === "" ? n(prod.cost) : n(pick.unit_cost) }]);
    setPick({ product_id: "", qty: "", unit_cost: "" });
    setProdQuery("");
  }

  async function receiveStock(po, items) {
    const sb = supabase(); if (!sb) return;
    let lots = await getLots();
    const newLots = [];
    for (const i of items) {
      if (!i.product_id) continue;
      const { data: p } = await sb.from("products").select("*").eq("id", i.product_id).single();
      if (p) {
        lots = ensureProductLot(lots, p);
        const patch = { stock: n(p.stock) + n(i.qty) };
        if (n(p.cost) === 0 && n(i.unit_cost) > 0) patch.cost = n(i.unit_cost);
        await sb.from("products").update(patch).eq("id", i.product_id);
      }
      newLots.push({
        product_id: i.product_id,
        ref: po.po_no,
        unit_cost: n(i.unit_cost),
        qty: n(i.qty),
        created_at: po.order_date ? new Date(po.order_date).toISOString() : new Date().toISOString(),
      });
      await sb.from("stock_movements").insert({ product_id: i.product_id, branch_id: po.branch_id, type: "Purchase", qty: n(i.qty), ref: po.po_no });
    }
    if (newLots.length) await saveLots(addLots(lots, newLots));
  }

  async function save(e) {
    e.preventDefault();
    const sb = supabase(); if (!sb) return toast("Supabase is not configured.", "error");
    if (!lines.length) return toast("Add at least one item to the order.", "warn");
    setSaving(true);
    const branch_id = branchId !== "all" ? branchId : (branches.find((b) => b.is_main)?.id || branches[0]?.id || null);
    const payload = { supplier_id: form.supplier_id || null, order_date: form.order_date || null, status: form.status, amount_paid: n(form.amount_paid), total: round2(total), branch_id: editing ? editing.branch_id : branch_id };
    let po = editing;
    if (editing) {
      const { data, error } = await sb.from("purchases").update(payload).eq("id", editing.id).select().single();
      if (error) { setSaving(false); return toast(error.message, "error"); }
      po = data;
      await sb.from("purchase_items").delete().eq("purchase_id", po.id);
    } else {
      const { data, error } = await sb.from("purchases").insert({ ...payload, po_no: docNo("PO") }).select().single();
      if (error) { setSaving(false); return toast(error.message, "error"); }
      po = data;
    }
    const items = lines.map((l) => ({ purchase_id: po.id, product_id: l.product_id, product_name: l.product_name, qty: n(l.qty), unit_cost: n(l.unit_cost), line_total: round2(n(l.qty) * n(l.unit_cost)) }));
    const { error: iErr } = await sb.from("purchase_items").insert(items);
    if (iErr) { setSaving(false); return toast(iErr.message, "error"); }
    const wasReceived = editing?.status === "Received";
    if (po.status === "Received" && !wasReceived) await receiveStock(po, items);
    await logAudit(editing ? "Update" : "Create", `Purchase Order: ${po.po_no} — ${money(po.total)}`);
    setSaving(false); setOpen(false); toast(`Purchase order ${po.po_no} saved.`); poQ.reload();
  }
  async function remove(p) {
    if (!confirm(`Delete purchase order ${p.po_no}?${p.status === "Received" ? " Received stock will be reversed." : ""}`)) return;
    const sb = supabase(); if (!sb) return;
    if (p.status === "Received") {
      const { data: items } = await sb.from("purchase_items").select("*").eq("purchase_id", p.id);
      for (const i of items || []) {
        if (!i.product_id) continue;
        const { data: prod } = await sb.from("products").select("stock").eq("id", i.product_id).single();
        if (prod) await sb.from("products").update({ stock: Math.max(0, n(prod.stock) - n(i.qty)) }).eq("id", i.product_id);
        await sb.from("stock_movements").insert({ product_id: i.product_id, branch_id: p.branch_id, type: "Purchase Void", qty: -n(i.qty), ref: p.po_no });
      }
      const lots = await getLots();
      await saveLots(reversePurchaseLots(lots, p.po_no, items || []));
    }
    await sb.from("purchase_items").delete().eq("purchase_id", p.id);
    const { error } = await sb.from("purchases").delete().eq("id", p.id);
    if (error) return toast(error.message, "error");
    await logAudit("Delete", `Purchase Order: ${p.po_no}`); toast("Purchase order deleted."); poQ.reload();
  }

  return (
    <div className="page-in">
      <PageHeader title="Purchase Orders" sub="Manage supplier orders and goods receipts">
        <div className="relative w-full sm:w-64"><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" /><Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search by PO number, supplier…" className="w-full pl-9" /></div>
        <Select value={statusF} onChange={(e) => setStatusF(e.target.value)} className="w-full sm:w-40"><option value="all">All Status</option><option>Pending</option><option>Approved</option><option>Received</option><option>Cancelled</option></Select>
        <Button onClick={openAdd} className="w-full sm:w-auto"><Plus className="h-4 w-4" /> New Purchase Order</Button>
      </PageHeader>
      <SchemaBanner error={poQ.error} />
      <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatCard label="Total Purchases" value={money(totalAmount)} sub={`${rows.length} orders in view`} icon={CircleDollarSign} tone="indigo" />
        <StatCard label="Pending Orders" value={String(rows.filter((p) => p.status === "Pending").length)} sub="Awaiting approval" icon={ClipboardList} tone="amber" />
        <StatCard label="Received Orders" value={String(rows.filter((p) => p.status === "Received").length)} sub="Goods received into stock" icon={PackageCheck} tone="emerald" />
      </div>
      <Card>
        <DataTable rows={rows} loading={poQ.loading} columns={[
          { label: "PO Number", render: (p) => <span className="font-bold text-[#4F46E5]">{p.po_no}</span> },
          { label: "Date", render: (p) => <span className="text-slate-500">{fmtDate(p.order_date || p.created_at)}</span> },
          { label: "Supplier", render: (p) => supName.get(p.supplier_id) || "—" },
          { label: "Status", render: (p) => statusBadge(p.status) },
          { label: "Paid", align: "right", render: (p) => money(p.amount_paid) },
          { label: "Outstanding", align: "right", render: (p) => money(Math.max(0, n(p.total) - n(p.amount_paid))) },
          { label: "Total", align: "right", render: (p) => money(p.total) },
          { label: "Actions", align: "right", render: (p) => (<div className="flex justify-end gap-1"><button onClick={() => openEdit(p)} className="rounded-lg p-2 text-slate-400 transition hover:bg-indigo-50 hover:text-indigo-600 dark:hover:bg-slate-800" aria-label="Edit"><Pencil className="h-4 w-4" /></button><button onClick={() => remove(p)} className="rounded-lg p-2 text-slate-400 transition hover:bg-red-50 hover:text-red-600 dark:hover:bg-slate-800" aria-label="Delete"><Trash2 className="h-4 w-4" /></button></div>) },
        ]} />
      </Card>
      <Modal open={open} onClose={() => setOpen(false)} title={editing ? "Edit Purchase Order" : "New Purchase Order"} sub="Receiving an order adds its items into stock automatically." wide>
        <form onSubmit={save} className="space-y-5">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <QuickAddSelect
              label="Supplier"
              required
              value={form.supplier_id}
              onChange={(v) => setForm({ ...form, supplier_id: v })}
              placeholder="Select a supplier…"
              options={supQ.rows.map((s) => ({ value: s.id, label: s.name }))}
              entityLabel="Supplier"
              table="suppliers"
              onCreated={() => supQ.reload()}
            />
            <Field label="Order Date"><Input type="date" value={form.order_date} onChange={(e) => setForm({ ...form, order_date: e.target.value })} /></Field>
            <Field label="Status"><Select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}><option>Pending</option><option>Approved</option><option>Received</option><option>Cancelled</option></Select></Field>
          </div>
          <div className="rounded-xl border border-slate-200 p-4 dark:border-slate-700">
            <p className="mb-3 text-sm font-semibold">Order Items</p>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_84px_104px_auto] sm:items-end">
              <div className="relative" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setProdDrop(false); }}>
                <Field label="Product (Search / Scan / Create)">
                  <Input
                    value={prodQuery}
                    onFocus={() => setProdDrop(true)}
                    onChange={(e) => {
                      setProdQuery(e.target.value);
                      setPick((cur) => ({ ...cur, product_id: "" }));
                      setProdDrop(true);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        const q = prodQuery.trim().toLowerCase();
                        if (!q) return;
                        const exact = prodQ.rows.find((p) => (p.sku || "").toLowerCase() === q || p.name.toLowerCase() === q) || (matchedProds.length === 1 ? matchedProds[0] : null);
                        if (exact) selectProd(exact);
                        else if (matchedProds.length === 0) quickCreateProd();
                      }
                    }}
                    placeholder="Type product name or scan code…"
                  />
                </Field>
                {prodDrop && (
                  <div className="absolute left-0 right-0 top-full z-40 mt-1 max-h-60 overflow-y-auto rounded-xl border border-slate-200 bg-white p-1 shadow-lg dark:border-slate-700 dark:bg-slate-800">
                    {matchedProds.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => selectProd(p)}
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition hover:bg-blue-50 dark:hover:bg-slate-700/60"
                      >
                        <span className="min-w-0 flex-1 truncate font-medium text-slate-800 dark:text-slate-100">{p.name}</span>
                        <span className="shrink-0 font-mono text-[10.5px] text-slate-400">{p.sku}</span>
                        <span className="tnum shrink-0 text-[10.5px] font-semibold text-slate-500">{money(p.cost)}</span>
                      </button>
                    ))}
                    {prodQuery.trim() && !prodQ.rows.some((p) => p.name.toLowerCase() === prodQuery.trim().toLowerCase()) && (
                      <button
                        type="button"
                        disabled={creatingProd}
                        onClick={quickCreateProd}
                        className="mt-0.5 flex w-full items-center gap-1.5 rounded-lg border border-dashed border-blue-300 bg-blue-50/70 px-2.5 py-2 text-left text-xs font-semibold text-blue-700 transition hover:bg-blue-100 dark:border-blue-500/40 dark:bg-blue-500/10 dark:text-blue-300"
                      >
                        <Plus className="h-3.5 w-3.5 shrink-0" />
                        {creatingProd ? "Creating…" : `Create & Select "${prodQuery.trim()}"`}
                      </button>
                    )}
                    {matchedProds.length === 0 && !prodQuery.trim() && (
                      <p className="px-2.5 py-2 text-xs text-slate-400">Type to search or create a new product…</p>
                    )}
                  </div>
                )}
              </div>
              <Field label="Qty"><Input ref={qtyRef} type="number" step="any" value={pick.qty} onChange={(e) => setPick({ ...pick, qty: e.target.value })} placeholder="0" /></Field>
              <Field label="Unit Cost"><Input type="number" step="any" value={pick.unit_cost} onChange={(e) => setPick({ ...pick, unit_cost: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addLine(); } }} placeholder="0.00" /></Field>
              <Button type="button" variant="secondary" onClick={addLine} className="w-full sm:w-auto"><Plus className="h-4 w-4" /> Add</Button>
            </div>
            {lines.length === 0 ? <p className="py-4 text-center text-[13px] text-slate-400">No items added yet. Select a product and click Add.</p> : (
              <ul className="mt-3 divide-y divide-slate-100 dark:divide-slate-800">
                {lines.map((l, i) => (
                  <li key={i} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                    <span className="min-w-[140px] flex-1 truncate font-medium text-slate-700 dark:text-slate-200">{l.product_name}</span>
                    <div className="flex items-center gap-1.5 text-xs text-slate-500">
                      <span>Qty:</span>
                      <Input type="number" step="any" min="0.01" value={l.qty} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, qty: e.target.value } : x))} className="!h-7 !w-16 px-1.5 text-right text-xs" />
                      <span>× Cost:</span>
                      <Input type="number" step="any" min="0" value={l.unit_cost} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, unit_cost: e.target.value } : x))} className="!h-7 !w-22 px-1.5 text-right text-xs" />
                    </div>
                    <span className="tnum w-24 text-right font-semibold">{money(n(l.qty) * n(l.unit_cost))}</span>
                    <button type="button" onClick={() => setLines(lines.filter((_, j) => j !== i))} className="rounded-md p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-500"><Trash2 className="h-4 w-4" /></button>
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-3 space-y-2 border-t border-dashed border-slate-200 pt-3 text-sm dark:border-slate-700">
              <div className="flex justify-between font-bold"><span>Total Bill Amount</span><span className="tnum">{money(total)}</span></div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                <span>Paid Now (PKR, optional — 0 for credit)</span>
                <div className="flex items-center gap-1.5">
                  <button type="button" onClick={() => setForm({ ...form, amount_paid: String(round2(total)) })} className="rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">Pay Full</button>
                  <Input type="number" step="any" min="0" value={form.amount_paid} onChange={(e) => setForm({ ...form, amount_paid: e.target.value })} placeholder="0.00" className="!h-8 !w-28 text-right text-xs font-semibold" />
                </div>
              </div>
              <div className="flex justify-between text-xs font-semibold">
                <span className="text-slate-500">Remaining Payable (Due)</span>
                <span className="tnum text-red-600">{money(Math.max(0, round2(total - n(form.amount_paid))))}</span>
              </div>
            </div>
          </div>
          <div className="flex justify-end gap-2"><Button type="button" variant="secondary" onClick={() => setOpen(false)}>Cancel</Button><Button type="submit" disabled={saving}>{saving ? "Saving…" : editing ? "Save Changes" : "Create Purchase Order"}</Button></div>
        </form>
      </Modal>
    </div>
  );
}
