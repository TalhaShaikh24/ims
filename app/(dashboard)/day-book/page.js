"use client";
import { useEffect, useMemo, useState } from "react";
import { ArrowDownLeft, ArrowUpRight, CalendarDays, Download, Printer, Receipt, Wallet } from "lucide-react";
import { getSetting, useTable } from "@/lib/data";
import { downloadCSV, fmtDate, money, n, round2 } from "@/lib/utils";
import { useBranch } from "@/components/Shell";
import { Badge, Button, Card, DataTable, Input, PageHeader, SchemaBanner, Select, StatCard } from "@/components/ui";

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function yesterdayStr() {
  const d = new Date(Date.now() - 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export default function DayBookPage() {
  const { branchId } = useBranch();
  const [fromDate, setFromDate] = useState(todayStr);
  const [toDate, setToDate] = useState(todayStr);
  const [typeFilter, setTypeFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [ledger, setLedger] = useState({ entries: [] });

  const salesQ = useTable("sales", (q) => q.order("created_at", { ascending: true }));
  const retQ = useTable("sales_returns", (q) => q.order("created_at", { ascending: true }));
  const poQ = useTable("purchases", (q) => q.order("created_at", { ascending: true }));
  const poRetQ = useTable("purchase_returns", (q) => q.order("created_at", { ascending: true }));
  const expQ = useTable("expenses", (q) => q.order("created_at", { ascending: true }));
  const custQ = useTable("customers");
  const supQ = useTable("suppliers");

  useEffect(() => {
    getSetting("party_ledger", { entries: [] }).then((v) => {
      if (v && typeof v === "object") setLedger({ entries: Array.isArray(v.entries) ? v.entries : [] });
    });
  }, []);

  const custMap = useMemo(() => new Map(custQ.rows.map((c) => [c.id, c.name])), [custQ.rows]);
  const supMap = useMemo(() => new Map(supQ.rows.map((s) => [s.id, s.name])), [supQ.rows]);
  const poMap = useMemo(() => new Map(poQ.rows.map((p) => [p.id, p])), [poQ.rows]);

  const { rows, totalIn, totalOut, totalSales, netFlow } = useMemo(() => {
    const start = fromDate ? new Date(`${fromDate}T00:00:00`) : new Date(2000, 0, 1);
    const end = toDate ? new Date(`${toDate}T23:59:59.999`) : new Date(2100, 11, 31);
    const inWin = (d) => {
      const t = new Date(d);
      return !isNaN(t) && t >= start && t <= end;
    };
    const byBranch = (r) => branchId === "all" || r.branch_id === branchId || r.branch_id == null;

    const list = [];

    salesQ.rows.filter((s) => byBranch(s) && inWin(s.created_at)).forEach((s) => {
      list.push({
        id: `sale-${s.id}`,
        date: s.created_at,
        ref: s.invoice_no,
        kind: "sale",
        typeLabel: "Sale Invoice",
        tone: "emerald",
        party: s.customer_id ? (custMap.get(s.customer_id) || "Customer") : "Walk-in Customer",
        method: s.payment_method || "Cash",
        note: `Bill: ${money(s.total)} (${s.status})`,
        cashIn: round2(n(s.amount_paid)),
        cashOut: 0,
        billAmt: round2(n(s.total)),
      });
    });

    retQ.rows.filter((r) => inWin(r.created_at)).forEach((r) => {
      list.push({
        id: `sret-${r.id}`,
        date: r.created_at,
        ref: r.return_no,
        kind: "sale_return",
        typeLabel: "Sales Return",
        tone: "amber",
        party: r.customer_id ? (custMap.get(r.customer_id) || "Customer") : "Walk-in Customer",
        method: "Refund",
        note: r.reason || "Sales Return",
        cashIn: 0,
        cashOut: round2(n(r.amount)),
        billAmt: 0,
      });
    });

    poQ.rows.filter((p) => byBranch(p) && inWin(p.order_date || p.created_at)).forEach((p) => {
      list.push({
        id: `po-${p.id}`,
        date: p.order_date || p.created_at,
        ref: p.po_no,
        kind: "purchase",
        typeLabel: `Purchase (${p.status})`,
        tone: "indigo",
        party: supMap.get(p.supplier_id) || "Supplier",
        method: "PO",
        note: `Bill: ${money(p.total)}`,
        cashIn: 0,
        cashOut: round2(n(p.amount_paid)),
        billAmt: 0,
      });
    });

    poRetQ.rows.filter((r) => r.status === "Processed" && inWin(r.created_at)).forEach((r) => {
      const po = poMap.get(r.purchase_id);
      list.push({
        id: `pret-${r.id}`,
        date: r.created_at,
        ref: r.return_no,
        kind: "purchase_return",
        typeLabel: "Purchase Return",
        tone: "sky",
        party: supMap.get(po?.supplier_id) || "Supplier",
        method: "Return",
        note: r.reason || "Purchase Return",
        cashIn: round2(n(r.amount)),
        cashOut: 0,
        billAmt: 0,
      });
    });

    expQ.rows.filter((e) => byBranch(e) && inWin(e.expense_date || e.created_at)).forEach((e) => {
      list.push({
        id: `exp-${e.id}`,
        date: e.expense_date || e.created_at,
        ref: e.category || "EXP",
        kind: "expense",
        typeLabel: "Expense",
        tone: "red",
        party: e.description || e.category || "Expense",
        method: "Cash",
        note: e.notes || e.category || "",
        cashIn: 0,
        cashOut: round2(n(e.amount)),
        billAmt: 0,
      });
    });

    (ledger.entries || []).filter((e) => inWin(e.created_at)).forEach((e) => {
      if (e.kind === "advance_used") return;
      const isCust = e.party_type === "customer";
      list.push({
        id: `led-${e.id}`,
        date: e.created_at,
        ref: isCust ? "RCV" : "PAY",
        kind: "party_tx",
        typeLabel: isCust ? "Customer Receipt" : "Supplier Payment",
        tone: isCust ? "emerald" : "blue",
        party: e.party_name || (isCust ? custMap.get(e.party_id) : supMap.get(e.party_id)) || "Party",
        method: e.method || "Cash",
        note: e.note || (n(e.advance_added) > 0 ? `Includes ${money(e.advance_added)} advance` : ""),
        cashIn: isCust ? round2(n(e.amount)) : 0,
        cashOut: isCust ? 0 : round2(n(e.amount)),
        billAmt: 0,
      });
    });

    const filtered = list
      .filter((x) => typeFilter === "all" || x.kind === typeFilter)
      .filter((x) => !search.trim() || (x.ref + " " + x.party + " " + x.typeLabel + " " + x.note).toLowerCase().includes(search.toLowerCase()))
      .sort((a, b) => new Date(a.date) - new Date(b.date));

    const tIn = round2(filtered.reduce((a, x) => a + x.cashIn, 0));
    const tOut = round2(filtered.reduce((a, x) => a + x.cashOut, 0));
    const tSales = round2(filtered.reduce((a, x) => a + x.billAmt, 0));

    return { rows: filtered, totalIn: tIn, totalOut: tOut, totalSales: tSales, netFlow: round2(tIn - tOut) };
  }, [fromDate, toDate, branchId, typeFilter, search, salesQ.rows, retQ.rows, poQ.rows, poRetQ.rows, expQ.rows, ledger.entries, custMap, supMap, poMap]);

  function exportCsv() {
    downloadCSV(`day-book-${fromDate}-to-${toDate}.csv`, [
      ["Date/Time", "Ref", "Type", "Party / Description", "Method", "Note", "In (PKR)", "Out (PKR)"],
      ...rows.map((r) => [fmtDate(r.date, true), r.ref, r.typeLabel, r.party, r.method, r.note, r.cashIn.toFixed(2), r.cashOut.toFixed(2)]),
    ]);
  }

  return (
    <div className="page-in">
      <PageHeader title="Day Book" sub="Daily chronological register of all sales, purchases, expenses, returns & payments">
        <Button variant="secondary" onClick={exportCsv} className="no-print"><Download className="h-4 w-4" /> Export CSV</Button>
        <Button onClick={() => window.print()} className="no-print"><Printer className="h-4 w-4" /> Print Day Book</Button>
      </PageHeader>
      <SchemaBanner error={salesQ.error || poQ.error || expQ.error} />

      <div className="mb-5 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard label="Total Sales Billed" value={money(totalSales)} sub={`${rows.filter((r) => r.kind === "sale").length} invoices`} icon={Receipt} tone="indigo" />
        <StatCard label="Total Cash / Bank In" value={money(totalIn)} sub="Sales paid, receipts & returns" icon={ArrowDownLeft} tone="emerald" />
        <StatCard label="Total Cash / Bank Out" value={money(totalOut)} sub="Purchases, expenses & refunds" icon={ArrowUpRight} tone="red" />
        <StatCard label="Net Cash Flow" value={money(netFlow)} sub={`${fromDate === toDate ? fromDate : `${fromDate} → ${toDate}`}`} icon={Wallet} tone={netFlow >= 0 ? "sky" : "amber"} />
      </div>

      <Card className="mb-4 p-3.5 no-print">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant={fromDate === todayStr() && toDate === todayStr() ? "primary" : "secondary"} onClick={() => { const t = todayStr(); setFromDate(t); setToDate(t); }}>Today</Button>
            <Button size="sm" variant={fromDate === yesterdayStr() && toDate === yesterdayStr() ? "primary" : "secondary"} onClick={() => { const y = yesterdayStr(); setFromDate(y); setToDate(y); }}>Yesterday</Button>
          </div>
          <div className="flex items-center gap-1.5 text-xs text-slate-500">
            <CalendarDays className="h-4 w-4 text-slate-400" />
            <Input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="!h-8.5 w-36 text-xs" />
            <span>to</span>
            <Input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} className="!h-8.5 w-36 text-xs" />
          </div>
          <Select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} className="!h-8.5 w-full sm:w-44 text-xs">
            <option value="all">All Transactions</option>
            <option value="sale">Sales Invoices</option>
            <option value="sale_return">Sales Returns</option>
            <option value="purchase">Purchases</option>
            <option value="purchase_return">Purchase Returns</option>
            <option value="expense">Expenses</option>
            <option value="party_tx">Receipts & Payments</option>
          </Select>
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search ref, party, note…" className="!h-8.5 w-full sm:w-56 text-xs" />
        </div>
      </Card>

      <Card className="print-area">
        <div className="hidden border-b border-slate-200 px-4 py-2.5 print:flex print:items-center print:justify-between">
          <div>
            <h2 className="text-base font-bold text-slate-900">Day Book Register</h2>
            <p className="text-xs text-slate-500">Period: {fromDate} to {toDate}</p>
          </div>
          <div className="text-right text-xs">
            <p>In: <strong>{money(totalIn)}</strong> • Out: <strong>{money(totalOut)}</strong></p>
            <p>Net Flow: <strong>{money(netFlow)}</strong></p>
          </div>
        </div>
        <DataTable
          rows={rows}
          loading={salesQ.loading || poQ.loading || expQ.loading}
          columns={[
            { label: "Time / Date", render: (r) => <span className="whitespace-nowrap text-xs text-slate-500">{fmtDate(r.date, true)}</span> },
            { label: "Ref #", render: (r) => <span className="font-mono text-xs font-semibold text-[#4F46E5]">{r.ref}</span> },
            { label: "Type", render: (r) => <Badge tone={r.tone}>{r.typeLabel}</Badge> },
            { label: "Party / Description", render: (r) => (<div><p className="font-medium text-slate-800 dark:text-slate-100">{r.party}</p>{r.note && <p className="text-[11px] text-slate-400">{r.note}</p>}</div>) },
            { label: "Method", render: (r) => <span className="text-xs text-slate-500">{r.method}</span> },
            { label: "In (PKR)", align: "right", render: (r) => r.cashIn > 0 ? <span className="tnum font-semibold text-emerald-600">{money(r.cashIn)}</span> : <span className="text-slate-300">—</span> },
            { label: "Out (PKR)", align: "right", render: (r) => r.cashOut > 0 ? <span className="tnum font-semibold text-red-600">{money(r.cashOut)}</span> : <span className="text-slate-300">—</span> },
          ]}
        />
      </Card>
    </div>
  );
}
