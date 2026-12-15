"use client";
import { useEffect, useMemo, useState } from "react";
import { Banknote, BookOpen, Scale } from "lucide-react";
import EntityManager from "@/components/EntityManager";
import { supabase } from "@/lib/supabase";
import { getSetting, logAudit, setSetting, useTable } from "@/lib/data";
import { fmtDate, money, n, round2 } from "@/lib/utils";
import { Badge, Button, Field, Input, Modal, Select, useToast } from "@/components/ui";

export default function CustomersPage() {
  const toast = useToast();
  const salesQ = useTable("sales", (q) => q.order("created_at", { ascending: true }));
  const retQ = useTable("sales_returns", (q) => q.order("created_at", { ascending: false }));
  const [ledger, setLedger] = useState({ customer_advances: {}, supplier_advances: {}, opening_balances: { customer: {}, supplier: {} }, entries: [] });
  const [payCust, setPayCust] = useState(null);
  const [ledgerCust, setLedgerCust] = useState(null);
  const [obCust, setObCust] = useState(null);
  const [obAmt, setObAmt] = useState("");
  const [obSide, setObSide] = useState("debit");
  const [obDate, setObDate] = useState("");
  const [payAmt, setPayAmt] = useState("");
  const [payMethod, setPayMethod] = useState("Cash");
  const [payNote, setPayNote] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    getSetting("party_ledger", { customer_advances: {}, supplier_advances: {}, opening_balances: { customer: {}, supplier: {} }, entries: [] }).then((v) => {
      if (v && typeof v === "object") setLedger({ customer_advances: v.customer_advances || {}, supplier_advances: v.supplier_advances || {}, opening_balances: v.opening_balances || { customer: {}, supplier: {} }, entries: Array.isArray(v.entries) ? v.entries : [] });
    });
  }, []);

  const totals = useMemo(() => {
    const m = new Map();
    salesQ.rows.forEach((s) => {
      if (!s.customer_id) return;
      const cur = m.get(s.customer_id) || { purchases: 0, paid: 0, returns: 0 };
      cur.purchases += n(s.total); cur.paid += n(s.amount_paid);
      m.set(s.customer_id, cur);
    });
    retQ.rows.forEach((r) => {
      if (!r.customer_id) return;
      const cur = m.get(r.customer_id) || { purchases: 0, paid: 0, returns: 0 };
      cur.returns += n(r.amount);
      m.set(r.customer_id, cur);
    });
    return m;
  }, [salesQ.rows, retQ.rows]);
  const t = (id) => totals.get(id) || { purchases: 0, paid: 0, returns: 0 };
  const obOf = (id) => ledger.opening_balances?.customer?.[id] || null;
  const obDueOf = (id) => {
    const ob = obOf(id);
    if (!ob || ob.side === "credit") return 0;
    return round2(Math.max(0, n(ob.amount) - n(ob.settled)));
  };
  const obAdvOf = (id) => {
    const ob = obOf(id);
    return ob && ob.side === "credit" ? round2(n(ob.amount)) : 0;
  };
  const dueOf = (id) => round2(Math.max(0, t(id).purchases - t(id).paid - t(id).returns + obDueOf(id)));
  const advOf = (id) => round2(n(ledger.customer_advances?.[id]) + obAdvOf(id));

  const pendingInvoices = useMemo(() => {
    if (!payCust) return [];
    return salesQ.rows.filter((s) => s.customer_id === payCust.id && n(s.total) > n(s.amount_paid));
  }, [salesQ.rows, payCust]);

  function openPay(c) {
    const due = dueOf(c.id);
    setPayCust(c);
    setPayAmt(due > 0 ? String(due) : "");
    setPayMethod("Cash");
    setPayNote("");
  }

  async function receivePayment(e) {
    e.preventDefault();
    const sb = supabase(); if (!sb) return;
    const totalAmt = round2(n(payAmt));
    if (totalAmt <= 0) return toast("Enter a valid amount.", "warn");
    setSaving(true);
    let rem = totalAmt;
    let nextOb = { ...(ledger.opening_balances || { customer: {}, supplier: {} }) };
    const custOb = nextOb.customer?.[payCust.id];
    if (custOb && custOb.side !== "credit" && n(custOb.amount) > n(custOb.settled) && rem > 0) {
      const obDue = round2(n(custOb.amount) - n(custOb.settled));
      const applyOb = Math.min(rem, obDue);
      nextOb = {
        ...nextOb,
        customer: { ...nextOb.customer, [payCust.id]: { ...custOb, settled: round2(n(custOb.settled) + applyOb) } },
      };
      rem = round2(rem - applyOb);
    }
    for (const inv of pendingInvoices) {
      if (rem <= 0) break;
      const due = round2(n(inv.total) - n(inv.amount_paid));
      const apply = Math.min(rem, due);
      const nextPaid = round2(n(inv.amount_paid) + apply);
      const nextStatus = nextPaid >= n(inv.total) ? "Paid" : "Pending";
      await sb.from("sales").update({ amount_paid: nextPaid, status: nextStatus }).eq("id", inv.id);
      rem = round2(rem - apply);
    }
    const prevAdv = n(ledger.customer_advances?.[payCust.id]);
    const nextAdv = round2(prevAdv + rem);
    const entry = {
      id: Date.now().toString(36),
      party_type: "customer",
      party_id: payCust.id,
      party_name: payCust.name,
      kind: rem > 0 && rem === totalAmt ? "advance" : rem > 0 ? "payment+advance" : "payment",
      amount: totalAmt,
      advance_added: rem,
      method: payMethod,
      note: payNote.trim(),
      created_at: new Date().toISOString(),
    };
    const nextLedger = {
      ...ledger,
      opening_balances: nextOb,
      customer_advances: { ...ledger.customer_advances, [payCust.id]: nextAdv },
      entries: [entry, ...ledger.entries].slice(0, 200),
    };
    await setSetting("party_ledger", nextLedger);
    setLedger(nextLedger);
    await logAudit("Customer Receipt", `Received ${money(totalAmt)} from ${payCust.name}${rem > 0 ? ` (${money(rem)} as Advance)` : ""}`);
    toast(rem > 0 ? `Recorded ${money(totalAmt)} (${money(rem)} added to Advance).` : `Payment of ${money(totalAmt)} recorded.`);
    setSaving(false); setPayCust(null); salesQ.reload();
  }

  function openOb(c) {
    const cur = obOf(c.id);
    setObCust(c);
    setObAmt(cur ? String(n(cur.amount)) : "");
    setObSide(cur?.side || "debit");
    setObDate(cur?.date || new Date().toISOString().slice(0, 10));
  }

  async function saveOb(e) {
    e.preventDefault();
    setSaving(true);
    const amt = round2(Math.max(0, n(obAmt)));
    const nextCustOb = { ...(ledger.opening_balances?.customer || {}) };
    if (amt <= 0) delete nextCustOb[obCust.id];
    else nextCustOb[obCust.id] = { amount: amt, side: obSide, date: obDate || new Date().toISOString().slice(0, 10), settled: Math.min(amt, n(nextCustOb[obCust.id]?.settled)) };
    const nextLedger = {
      ...ledger,
      opening_balances: { ...(ledger.opening_balances || {}), customer: nextCustOb },
    };
    await setSetting("party_ledger", nextLedger);
    setLedger(nextLedger);
    await logAudit("Customer Opening Balance", `${obCust.name}: ${money(amt)} (${obSide})`);
    toast(`Opening balance saved for ${obCust.name}.`);
    setSaving(false); setObCust(null);
  }

  const custEntries = useMemo(() => {
    if (!ledgerCust) return [];
    const base = ledger.entries.filter((e) => e.party_type === "customer" && e.party_id === ledgerCust.id);
    const rets = retQ.rows.filter((r) => r.customer_id === ledgerCust.id).map((r) => ({
      id: `sret-${r.id}`,
      kind: "return",
      method: r.return_no,
      amount: n(r.amount),
      note: r.reason || "Sales Return",
      created_at: r.created_at,
    }));
    const ob = obOf(ledgerCust.id);
    const obList = ob && n(ob.amount) > 0 ? [{
      id: `ob-${ledgerCust.id}`,
      kind: "opening",
      method: ob.side === "credit" ? "Advance" : "Receivable",
      amount: n(ob.amount),
      note: "Opening Balance",
      created_at: ob.date ? `${ob.date}T00:00:00` : new Date().toISOString(),
    }] : [];
    return [...base, ...rets, ...obList].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  }, [ledger.entries, ledger.opening_balances, retQ.rows, ledgerCust]);

  return (
    <>
      <EntityManager title="Customers & Credit" sub="Customer profiles, dues, advance balances, and payment receipts" table="customers" entityName="Customer" addLabel="Add New Customer"
        searchKeys={["name", "email", "phone"]}
        formDefaults={{ name: "", email: "", phone: "", address: "" }}
        fields={[
          { key: "name", label: "Full Name", required: true, placeholder: "e.g. Ali Khan" },
          { key: "email", label: "Email", type: "email", placeholder: "ali@example.com" },
          { key: "phone", label: "Phone", placeholder: "+92 300 1234567" },
          { key: "address", label: "Address", type: "textarea", span: 2, placeholder: "Street, City" },
        ]}
        rowActions={(c) => (
          <>
            <Button size="sm" variant="secondary" onClick={() => openPay(c)} className="h-7 px-2 text-[11.5px] text-emerald-700 dark:text-emerald-400" title="Receive payment or advance">
              <Banknote className="h-3.5 w-3.5" /> Receive
            </Button>
            <Button size="sm" variant="ghost" onClick={() => openOb(c)} className="h-7 px-2 text-[11.5px]" title="Set opening balance">
              <Scale className="h-3.5 w-3.5" />
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setLedgerCust(c)} className="h-7 px-2 text-[11.5px]" title="View payment & advance ledger">
              <BookOpen className="h-3.5 w-3.5" />
            </Button>
          </>
        )}
        columns={[
          { label: "Customer", render: (c) => <span className="font-medium text-slate-800 dark:text-slate-100">{c.name}</span> },
          { label: "Contact", render: (c) => <span className="text-slate-500">{[c.email, c.phone].filter(Boolean).join(" • ") || "—"}</span> },
          { label: "Total Purchases", align: "right", render: (c) => money(t(c.id).purchases) },
          { label: "Due / Advance", align: "right", render: (c) => {
            const due = dueOf(c.id);
            const adv = advOf(c.id);
            if (due > 0) return <span className="font-bold text-red-600">Due: {money(due)}</span>;
            if (adv > 0) return <span className="font-bold text-emerald-600">Adv: {money(adv)}</span>;
            return <span className="text-slate-400">PKR 0.00</span>;
          } },
          { label: "Status", render: (c) => {
            const due = dueOf(c.id);
            const adv = advOf(c.id);
            return due > 0 ? <Badge tone="amber">Due</Badge> : adv > 0 ? <Badge tone="indigo">Advance</Badge> : <Badge tone="green">Settled</Badge>;
          } },
        ]} />

      <Modal open={!!payCust} onClose={() => setPayCust(null)} title="Receive Payment / Advance" sub={payCust ? `${payCust.name} — settles unpaid invoices first, extra is saved as Advance` : ""}>
        <form onSubmit={receivePayment} className="space-y-4">
          <div className="space-y-1.5 rounded-xl border border-slate-200/80 bg-slate-50 p-3.5 text-sm dark:border-slate-700 dark:bg-slate-800/50">
            <div className="flex justify-between"><span className="text-slate-500">Outstanding Due</span><span className="tnum font-bold text-red-600">{payCust ? money(dueOf(payCust.id)) : ""}</span></div>
            <div className="flex justify-between"><span className="text-slate-500">Current Advance Balance</span><span className="tnum font-bold text-emerald-600">{payCust ? money(advOf(payCust.id)) : ""}</span></div>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Amount Received (PKR)" required>
              <Input type="number" step="any" min="1" value={payAmt} onChange={(e) => setPayAmt(e.target.value)} placeholder="0.00" required autoFocus />
            </Field>
            <Field label="Method">
              <Select value={payMethod} onChange={(e) => setPayMethod(e.target.value)}>
                <option>Cash</option><option>Bank Transfer</option><option>Card</option><option>Digital Wallet</option>
              </Select>
            </Field>
          </div>
          <Field label="Note (optional)">
            <Input value={payNote} onChange={(e) => setPayNote(e.target.value)} placeholder="e.g. Advance for upcoming order" />
          </Field>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setPayCust(null)}>Cancel</Button>
            <Button type="submit" variant="green" disabled={saving}>{saving ? "Recording…" : "Save Receipt"}</Button>
          </div>
        </form>
      </Modal>

      <Modal open={!!ledgerCust} onClose={() => setLedgerCust(null)} title={`Ledger — ${ledgerCust?.name || ""}`} sub="Payment & advance history" wide>
        {custEntries.length === 0 ? (
          <p className="py-8 text-center text-sm text-slate-400">No payment or advance entries recorded yet.</p>
        ) : (
          <div className="divide-y divide-slate-100 text-sm dark:divide-slate-800">
            {custEntries.map((e) => (
              <div key={e.id} className="flex items-center justify-between gap-3 py-2.5">
                <div>
                  <p className="font-medium text-slate-800 dark:text-slate-100">{e.kind === "opening" ? "Opening Balance" : e.kind === "return" ? "Sales Return" : e.kind === "advance" ? "Advance Received" : e.kind === "payment+advance" ? "Due + Advance Received" : e.kind === "advance_used" ? "Advance Applied on POS" : "Due Payment Received"} <span className="text-xs text-slate-400">({e.method})</span></p>
                  <p className="text-xs text-slate-400">{fmtDate(e.created_at, true)}{e.note ? ` • ${e.note}` : ""}</p>
                </div>
                <span className={`tnum font-bold ${e.kind === "advance_used" ? "text-amber-600" : e.kind === "opening" ? "text-blue-600" : "text-emerald-600"}`}>{e.kind === "advance_used" ? `−${money(e.amount)}` : e.kind === "opening" ? money(e.amount) : `+${money(e.amount)}`}</span>
              </div>
            ))}
          </div>
        )}
      </Modal>

      <Modal open={!!obCust} onClose={() => setObCust(null)} title="Customer Opening Balance" sub={obCust ? `${obCust.name} — previous balance before using this system` : ""}>
        <form onSubmit={saveOb} className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Opening Balance (PKR)">
              <Input type="number" step="any" min="0" value={obAmt} onChange={(e) => setObAmt(e.target.value)} placeholder="0.00" autoFocus />
            </Field>
            <Field label="Balance Type">
              <Select value={obSide} onChange={(e) => setObSide(e.target.value)}>
                <option value="debit">Receivable (Customer owes you)</option>
                <option value="credit">Advance (You owe customer)</option>
              </Select>
            </Field>
          </div>
          <Field label="As of Date">
            <Input type="date" value={obDate} onChange={(e) => setObDate(e.target.value)} />
          </Field>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setObCust(null)}>Cancel</Button>
            <Button type="submit" disabled={saving}>{saving ? "Saving…" : "Save Opening Balance"}</Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
