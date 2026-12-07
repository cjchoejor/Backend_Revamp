"use client";

/**
 * Admin › Outlets and tills (2026-12-04, POS integration; operator: "we have currently two outlets …
 * make the database in such a way that in the future if new outlet is opened, it can handle that").
 * Not an ACIG section — the operator's own request; docs/claude-notes/pos.md.
 *
 * Outlets: each place that sells (the main restaurant, the Kharpandi canteen), its own bill header,
 * whether its bills may go to a guest's room. Tills: each tablet, its bill prefix, and the one-time
 * pairing code it is joined with. Menus: what each outlet's tills sent, with the photos. Till app
 * (2026-12-05): a new version of the till app published here reaches every tablet, which offers to
 * install it.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AdmField } from "@/components/admin/field-title";
import { SettingsList } from "@/components/admin/settings-list";
import { Help } from "@/components/ds/help";
import { PhoneField } from "@/components/ds/phone-field";
import { useConfirm } from "@/components/providers/dialog-provider";
import { Choice, SubTabs } from "@/components/ds/steps/kit";
import { PartDone, PartHead } from "@/components/ds/steps/s7-extend";
import { useSession } from "@/hooks/use-session";
import { useHotelClock } from "@/hooks/use-hotel-clock";
import { ApiError } from "@/lib/api/client";
import { fmtDateTime, money } from "@/lib/ds/format";
import {
  createPosOutlet,
  createPosTill,
  deletePosOutlet,
  deletePosTill,
  fetchMenuImageUrl,
  getOutletMenu,
  listPosAppReleases,
  listPosOutlets,
  listPosTills,
  newPosPairingCode,
  publishPosAppRelease,
  revokePosTill,
  updatePosOutlet,
  updatePosTill,
  withdrawPosAppRelease,
  type OutletMenu,
  type PairingCode,
  type PosAppRelease,
  type PosOutlet,
  type PosOutletInput,
  type PosTill,
} from "@/lib/api/pos";

const errText = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);
const LINE_WORDS: Record<string, string> = { F_AND_B: "Food and beverage", SERVICE: "A service", OTHER: "Other" };

export default function AdminPosPage() {
  const { session } = useSession();
  const outlets = useQuery({ queryKey: ["admin", "pos", "outlets"], queryFn: () => listPosOutlets(session!), enabled: !!session && session.actorLevel === "L4" });
  const tills = useQuery({
    queryKey: ["admin", "pos", "tills"],
    queryFn: () => listPosTills(session!),
    enabled: !!session && session.actorLevel === "L4",
    refetchInterval: 30_000,
  });
  const releases = useQuery({
    queryKey: ["admin", "pos", "app-releases"],
    queryFn: () => listPosAppReleases(session!),
    enabled: !!session && session.actorLevel === "L4",
    refetchInterval: 30_000,
  });
  if (!session || session.actorLevel !== "L4") return null;
  const outletList = outlets.data?.outlets ?? [];
  const tillList = tills.data?.tills ?? [];
  const releaseList = releases.data?.releases ?? [];
  const offered = offeredRelease(releaseList);
  const behind = tillList.filter((t) => t.isActive && t.paired && isBehind(t.appVersion, offered)).length;
  return (
    <div className="space-y-6 pb-16">
      <div>
        <p className="admin-eyebrow mb-2">Money and daily running</p>
        <h1 className="admin-display flex items-center gap-2 text-3xl">
          Outlets and tills
          <Help label="Outlets and tills">
            Each place that sells — the restaurant, the Kharpandi canteen — is an outlet, with its own menu, its own bills and its own bill header. A till is a
            tablet at an outlet; it is joined to the PMS once, with a code shown here. A bill a till charges to a guest&rsquo;s room goes on the guest&rsquo;s bill by
            itself.
          </Help>
        </h1>
      </div>
      {outlets.isError ? <p className="text-sm text-red-700">{errText(outlets.error, "Could not read the outlets")}</p> : null}
      <SubTabs
        label="Outlets and tills"
        param="tab"
        tabs={[
          { key: "outlets", label: `Outlets · ${outletList.length}`, content: <OutletsTab outlets={outletList} loading={outlets.isLoading} /> },
          { key: "tills", label: `Tills · ${tillList.length}`, content: <TillsTab tills={tillList} outlets={outletList} loading={tills.isLoading} offered={offered} /> },
          { key: "menus", label: "Menus", content: <MenusTab outlets={outletList} /> },
          {
            key: "app",
            label: behind ? `Till app · ${behind} behind` : "Till app",
            content: <TillAppTab releases={releaseList} tills={tillList} loading={releases.isLoading} error={releases.error} />,
          },
          {
            key: "access",
            label: "Who sees POS",
            content: <SettingsList groups={[{ title: "The POS tab on the desk", keys: ["access.posDashboard.roles"] }]} />,
          },
        ]}
      />
    </div>
  );
}

// ── Outlets ──────────────────────────────────────────────────────────────────────────────────────

function OutletsTab({ outlets, loading }: { outlets: PosOutlet[]; loading: boolean }) {
  const { session } = useSession();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const tz = useHotelClock(60_000).tz;
  // Delete (2026-12-05, operator): only an outlet with no bills; its tills and menu go with it.
  const remove = useMutation({
    mutationFn: (o: PosOutlet) => deletePosOutlet(session!, o.id),
    onSuccess: (r) => {
      toast.success(`${r.name} deleted`);
      void qc.invalidateQueries({ queryKey: ["admin", "pos"] });
    },
    onError: (e) => toast.error(errText(e, "Not deleted")),
  });
  return (
    <div className="space-y-4">
      {editing !== "new" ? (
        <div className="flex justify-end">
          <button type="button" className="admin-btn" onClick={() => setEditing("new")}>
            Add an outlet
          </button>
        </div>
      ) : (
        <OutletForm initial={null} onDone={() => setEditing(null)} />
      )}
      {loading ? <p className="admin-muted text-sm">Loading…</p> : null}
      {!loading && !outlets.length && editing !== "new" ? <div className="admin-panel p-4 text-sm">No outlet yet. Add the restaurant first.</div> : null}
      {outlets.map((o) =>
        editing === o.id ? (
          <OutletForm key={o.id} initial={o} onDone={() => setEditing(null)} />
        ) : (
          <div key={o.id} className="admin-panel p-4" data-outlet={o.code}>
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <div className="flex flex-wrap items-baseline gap-3">
                <h2 className="admin-display text-lg">{o.name}</h2>
                <span className="admin-tag">{o.code}</span>
                {o.isActive ? null : <span className="admin-tag admin-tag-bad">Switched off</span>}
                <span className={`admin-tag ${o.allowsRoomCharges ? "admin-tag-ok" : "admin-tag-warn"}`}>
                  {o.allowsRoomCharges ? "Bills may go to rooms" : "Bills do not go to rooms"}
                </span>
              </div>
              <span className="whitespace-nowrap">
                <button type="button" className="admin-btn admin-btn-ghost" onClick={() => setEditing(o.id)}>
                  Change
                </button>{" "}
                <button
                  type="button"
                  className="admin-btn admin-btn-danger"
                  data-delete-outlet={o.id}
                  disabled={o.bills > 0 || remove.isPending}
                  title={o.bills > 0 ? `It has ${o.bills} bill${o.bills === 1 ? "" : "s"} — kept as the restaurant's records; switch it off instead` : undefined}
                  onClick={async () => {
                    const ok = await confirm({
                      title: `Delete ${o.name}?`,
                      message: [
                        "It is removed from the PMS for good.",
                        o.tills ? `Its till${o.tills === 1 ? "" : "s"} (${o.tills}) go with it.` : null,
                        o.menuItems ? `Its menu (${o.menuItems} items) goes with it.` : null,
                      ]
                        .filter(Boolean)
                        .join(" "),
                      confirmLabel: "Delete",
                      variant: "danger",
                    });
                    if (ok) remove.mutate(o);
                  }}
                >
                  Delete
                </button>
              </span>
            </div>
            <dl className="mt-3 grid gap-x-6 gap-y-1 text-sm md:grid-cols-2">
              <Row k="Name on the old server">{o.legacyName}</Row>
              <Row k="Room charges post as">{LINE_WORDS[o.lineType]}</Row>
              <Row k="Bill header">{[o.billTitle, o.address].filter(Boolean).join(" · ") || null}</Row>
              <Row k="Contacts">{[o.phone, o.email, o.gstTpn ? `TPN ${o.gstTpn}` : null].filter(Boolean).join(" · ") || null}</Row>
              <Row k="Tills">{String(o.tills)}</Row>
              <Row k="Menu">{o.menuItems ? `${o.menuItems} items` : null}</Row>
              <Row k="Bills received">{o.bills ? `${o.bills}${o.lastBillAt ? ` · last ${fmtDateTime(o.lastBillAt, tz)}` : ""}` : null}</Row>
            </dl>
          </div>
        ),
      )}
    </div>
  );
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-2">
      <dt className="admin-muted min-w-[11rem]">{k}</dt>
      <dd>{children ?? <span className="admin-muted">—</span>}</dd>
    </div>
  );
}

function OutletForm({ initial, onDone }: { initial: PosOutlet | null; onDone: () => void }) {
  const { session } = useSession();
  const qc = useQueryClient();
  const [f, setF] = useState<PosOutletInput>(() =>
    initial
      ? { ...initial }
      : { code: "", name: "", legacyName: "", lineType: "F_AND_B", allowsRoomCharges: true, billTitle: "", address: "", phone: "", email: "", gstTpn: "", isActive: true },
  );
  // Two parts, one at a time: the outlet, then its bill header (the house rule for forms).
  const [part, setPart] = useState<1 | 2>(1);
  const set = (k: keyof PosOutletInput) => (v: unknown) => setF((x) => ({ ...x, [k]: v }));
  const missing = !f.name?.trim() ? "type its name" : !/^[A-Za-z][A-Za-z0-9_]{1,19}$/.test(f.code?.trim() ?? "") ? "type its code, like MAIN" : null;
  const save = useMutation({
    mutationFn: () => {
      const body: PosOutletInput = {
        ...f,
        code: f.code?.trim().toUpperCase(),
        legacyName: f.legacyName?.trim() || null,
        billTitle: f.billTitle?.trim() || null,
        address: f.address?.trim() || null,
        phone: f.phone?.trim() || null,
        email: f.email?.trim() || null,
        gstTpn: f.gstTpn?.trim() || null,
      };
      return initial ? updatePosOutlet(session!, initial.id, body) : createPosOutlet(session!, body);
    },
    onSuccess: (o) => {
      toast.success(initial ? `${o.name} saved` : `${o.name} added — add its till next`);
      void qc.invalidateQueries({ queryKey: ["admin", "pos"] });
      onDone();
    },
    onError: (e) => toast.error(errText(e, "Not saved")),
  });
  return (
    <div className="admin-panel space-y-4 p-5" data-outlet-form>
      <h2 className="admin-display text-lg">{initial ? `Change ${initial.name}` : "Add an outlet"}</h2>
      <PartHead n={1} title="The outlet" state={part === 1 ? "open" : "done"} summary={`${f.name} · ${f.code?.toUpperCase()}`} onEdit={() => setPart(1)} />
      {part === 1 ? (
        <div className="grid gap-4 md:grid-cols-2">
          <AdmField label="Name" required hint="as the desk says it">
            <input className="admin-input" value={f.name ?? ""} placeholder="Restaurant" onChange={(e) => set("name")(e.target.value)} />
          </AdmField>
          <AdmField label="Code" required hint="short, never changes">
            <input
              className="admin-input"
              value={f.code ?? ""}
              placeholder="MAIN"
              disabled={!!initial && initial.bills > 0}
              onChange={(e) => set("code")(e.target.value.toUpperCase())}
            />
          </AdmField>
          <AdmField label="Name on the old server" hint="its bills' outlet name there">
            <input className="admin-input" value={f.legacyName ?? ""} placeholder="as the old POS sends it" onChange={(e) => set("legacyName")(e.target.value)} />
          </AdmField>
          <AdmField label="Its bills go to rooms">
            <Choice options={[["yes", "Yes, for guests staying"], ["no", "No"]] as const} value={f.allowsRoomCharges ? "yes" : "no"} onChange={(v) => set("allowsRoomCharges")(v === "yes")} />
          </AdmField>
          <AdmField label="On the guest's bill as">
            <Choice options={[["F_AND_B", "Food and beverage"], ["SERVICE", "A service"], ["OTHER", "Other"]] as const} value={f.lineType ?? "F_AND_B"} onChange={set("lineType")} />
          </AdmField>
          <AdmField label="Open">
            <Choice options={[["yes", "Open"], ["no", "Switched off"]] as const} value={f.isActive === false ? "no" : "yes"} onChange={(v) => set("isActive")(v === "yes")} />
          </AdmField>
          <div className="col-span-full">
            <PartDone ready={!missing} why={missing} onDone={() => setPart(2)} />
          </div>
        </div>
      ) : null}
      <PartHead n={2} title="Its bill header" state={part === 2 ? "open" : "waiting"} waitsFor="the outlet" />
      {part === 2 ? (
        <div className="grid gap-4 md:grid-cols-2">
          <AdmField label="Title on the bill">
            <input className="admin-input" value={f.billTitle ?? ""} placeholder="LEGPHEL HOTEL" onChange={(e) => set("billTitle")(e.target.value)} />
          </AdmField>
          <AdmField label="Address">
            <input className="admin-input" value={f.address ?? ""} placeholder="Rinchending, Phuentsholing" onChange={(e) => set("address")(e.target.value)} />
          </AdmField>
          <AdmField label="Phone">
            <PhoneField value={f.phone ?? ""} onChange={set("phone")} inputClass="admin-input" ariaLabel="The outlet's phone" />
          </AdmField>
          <AdmField label="Email">
            <input className="admin-input" type="email" value={f.email ?? ""} onChange={(e) => set("email")(e.target.value)} />
          </AdmField>
          <AdmField label="GST TPN">
            <input className="admin-input" value={f.gstTpn ?? ""} placeholder="C10082014" onChange={(e) => set("gstTpn")(e.target.value)} />
          </AdmField>
        </div>
      ) : null}
      <div className="flex justify-end gap-2">
        <button type="button" className="admin-btn admin-btn-ghost" onClick={onDone}>
          Not now
        </button>
        <button
          type="button"
          className={`admin-btn ${part === 2 && !missing ? "admin-btn-success" : ""}`}
          disabled={part !== 2 || !!missing || save.isPending}
          title={part !== 2 ? "finish the outlet first" : missing ?? undefined}
          onClick={() => save.mutate()}
        >
          {save.isPending ? "Saving…" : initial ? "Save" : "Add the outlet"}
        </button>
      </div>
    </div>
  );
}

// ── Tills ────────────────────────────────────────────────────────────────────────────────────────

function CodeBox({ code, until }: { code: PairingCode; until?: string }) {
  const tz = useHotelClock(30_000).tz;
  return (
    <div className="admin-callout mt-3" role="status" data-pairing-code>
      <p className="text-sm">On the tablet: Settings › PMS, type the PMS address and this code. It works once, until {fmtDateTime(until ?? code.pairingExpiresAt, tz)}.</p>
      <p className="admin-display mt-2 text-4xl tracking-[0.2em]" style={{ fontVariantNumeric: "tabular-nums" }}>
        {code.pairingCode}
      </p>
    </div>
  );
}

function TillsTab({ tills, outlets, loading, offered }: { tills: PosTill[]; outlets: PosOutlet[]; loading: boolean; offered: PosAppRelease | null }) {
  const { session } = useSession();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const tz = useHotelClock(60_000).tz;
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ outletId: "", name: "", billPrefix: "" });
  const [codes, setCodes] = useState<Record<string, PairingCode>>({});
  const refresh = () => void qc.invalidateQueries({ queryKey: ["admin", "pos"] });
  const open = outlets.filter((o) => o.isActive);
  useEffect(() => {
    if (!form.outletId && open.length === 1) setForm((f) => ({ ...f, outletId: open[0]!.id }));
  }, [open, form.outletId]);

  const create = useMutation({
    mutationFn: () => createPosTill(session!, { ...form, billPrefix: form.billPrefix.trim().toUpperCase() }),
    onSuccess: (r) => {
      setCodes((c) => ({ ...c, [r.till.id]: { pairingCode: r.pairingCode, pairingExpiresAt: r.pairingExpiresAt } }));
      setAdding(false);
      setForm({ outletId: "", name: "", billPrefix: "" });
      toast.success(`${r.till.name} added — pair the tablet with its code`);
      refresh();
    },
    onError: (e) => toast.error(errText(e, "Not added")),
  });
  const newCode = useMutation({
    mutationFn: (t: PosTill) => newPosPairingCode(session!, t.id),
    onSuccess: (r, t) => {
      setCodes((c) => ({ ...c, [t.id]: r }));
      refresh();
    },
    onError: (e) => toast.error(errText(e, "No code made")),
  });
  const revoke = useMutation({
    mutationFn: (t: PosTill) => revokePosTill(session!, t.id),
    onSuccess: (t) => {
      toast.success(`${t.name} is unpaired — its tablet is refused until it is paired again`);
      refresh();
    },
    onError: (e) => toast.error(errText(e, "Not unpaired")),
  });
  const toggle = useMutation({
    mutationFn: (t: PosTill) => updatePosTill(session!, t.id, { isActive: !t.isActive }),
    onSuccess: () => refresh(),
    onError: (e) => toast.error(errText(e, "Not changed")),
  });
  // Delete (2026-12-05, operator): only a till that has never sent a bill.
  const remove = useMutation({
    mutationFn: (t: PosTill) => deletePosTill(session!, t.id),
    onSuccess: (r) => {
      toast.success(`${r.name} deleted`);
      refresh();
    },
    onError: (e) => toast.error(errText(e, "Not deleted")),
  });

  const missing = !form.outletId ? "pick the outlet" : !form.name.trim() ? "type its name" : !/^[A-Za-z]{2,4}$/.test(form.billPrefix.trim()) ? "type a bill prefix of 2 to 4 letters" : null;
  return (
    <div className="space-y-4">
      {adding ? (
        <div className="admin-panel space-y-4 p-5" data-till-form>
          <h2 className="admin-display text-lg">Add a till</h2>
          <div className="grid gap-4 md:grid-cols-2">
            <AdmField label="Outlet" required>
              {open.length ? (
                <Choice options={open.map((o) => [o.id, o.name] as const)} value={form.outletId || null} onChange={(v) => setForm({ ...form, outletId: v })} />
              ) : (
                <p className="text-sm text-red-700">Add an outlet first.</p>
              )}
            </AdmField>
            <AdmField label="Name" required hint="e.g. Restaurant tablet 1">
              <input className="admin-input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </AdmField>
            <AdmField label="Bill prefix" required hint="the till's bill numbers: FNB-…">
              <input className="admin-input" maxLength={4} value={form.billPrefix} placeholder="FNB" onChange={(e) => setForm({ ...form, billPrefix: e.target.value.toUpperCase() })} />
            </AdmField>
          </div>
          <div className="flex items-center justify-end gap-2">
            {missing ? <span className="admin-muted text-sm">{missing}</span> : null}
            <button type="button" className="admin-btn admin-btn-ghost" onClick={() => setAdding(false)}>
              Not now
            </button>
            <button type="button" className={`admin-btn ${missing ? "" : "admin-btn-success"}`} disabled={!!missing || create.isPending} onClick={() => create.mutate()}>
              {create.isPending ? "Adding…" : "Add the till"}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex justify-end">
          <button type="button" className="admin-btn" onClick={() => setAdding(true)}>
            Add a till
          </button>
        </div>
      )}
      {loading ? <p className="admin-muted text-sm">Loading…</p> : null}
      {!loading && !tills.length && !adding ? <div className="admin-panel p-4 text-sm">No till yet.</div> : null}
      {tills.length ? (
        <table className="admin-table w-full text-sm" data-tills>
          <thead>
            <tr>
              <th>Till</th>
              <th>Outlet</th>
              <th>Bill prefix</th>
              <th>Paired</th>
              <th>Last heard from</th>
              <th>Bills</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {tills.map((t) => {
              const code = codes[t.id];
              const skew = t.clockSkewSeconds != null && Math.abs(t.clockSkewSeconds) > 120 ? t.clockSkewSeconds : null;
              return (
                <tr key={t.id} data-till={t.id}>
                  <td>
                    <b>{t.name}</b>
                    <div className="admin-muted">{[t.id, t.deviceName, t.appVersion ? `app ${t.appVersion}` : null].filter(Boolean).join(" · ")}</div>
                    {t.isActive && t.paired && isBehind(t.appVersion, offered) ? (
                      <span className="admin-tag admin-tag-warn" data-till-behind>
                        {offered!.versionName} waiting to be installed
                      </span>
                    ) : null}
                    {code ? <CodeBox code={code} /> : null}
                  </td>
                  <td>{t.outletName}</td>
                  <td>
                    <span className="admin-tag">{t.billPrefix}</span>
                  </td>
                  <td>
                    {!t.isActive ? (
                      <span className="admin-tag admin-tag-bad">Switched off</span>
                    ) : t.paired ? (
                      <span className="admin-tag admin-tag-ok">Paired</span>
                    ) : t.pairingWaitingUntil ? (
                      <span className="admin-tag admin-tag-warn">Code waiting</span>
                    ) : (
                      <span className="admin-tag admin-tag-bad">Not paired</span>
                    )}
                  </td>
                  <td>
                    {t.lastSeenAt ? fmtDateTime(t.lastSeenAt, tz) : <span className="admin-muted">—</span>}
                    {skew != null ? (
                      <div className="text-red-700" role="alert">
                        <b>Its clock is {Math.round(Math.abs(skew) / 60)} min {skew > 0 ? "ahead" : "behind"}</b>
                      </div>
                    ) : null}
                  </td>
                  <td>{t.bills ? `${t.bills}${t.lastBillReceivedAt ? ` · last ${fmtDateTime(t.lastBillReceivedAt, tz)}` : ""}` : "—"}</td>
                  <td className="whitespace-nowrap text-right">
                    <button type="button" className="admin-btn admin-btn-ghost" disabled={!t.isActive || newCode.isPending} onClick={() => newCode.mutate(t)}>
                      {t.paired ? "Pair again" : "New code"}
                    </button>{" "}
                    {t.paired ? (
                      <button
                        type="button"
                        className="admin-btn admin-btn-danger"
                        disabled={revoke.isPending}
                        onClick={async () => {
                          const ok = await confirm({
                            title: `Unpair ${t.name}?`,
                            message: "Its tablet is refused at once: its bills wait on the tablet until it is paired again with a new code. Nothing is lost.",
                            confirmLabel: "Unpair",
                            variant: "danger",
                          });
                          if (ok) revoke.mutate(t);
                        }}
                      >
                        Unpair
                      </button>
                    ) : null}{" "}
                    <button type="button" className="admin-btn admin-btn-ghost" disabled={toggle.isPending} onClick={() => toggle.mutate(t)}>
                      {t.isActive ? "Switch off" : "Switch on"}
                    </button>{" "}
                    <button
                      type="button"
                      className="admin-btn admin-btn-danger"
                      data-delete-till={t.id}
                      disabled={t.bills > 0 || remove.isPending}
                      title={t.bills > 0 ? `It has sent ${t.bills} bill${t.bills === 1 ? "" : "s"} — kept as the restaurant's records; unpair it and switch it off instead` : undefined}
                      onClick={async () => {
                        const ok = await confirm({
                          title: `Delete ${t.name}?`,
                          message: `It is removed from the PMS for good${t.paired ? ", and its tablet is refused at once" : ""}. Its bill prefix ${t.billPrefix} becomes free for another till.`,
                          confirmLabel: "Delete",
                          variant: "danger",
                        });
                        if (ok) remove.mutate(t);
                      }}
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}

// ── Till app ─────────────────────────────────────────────────────────────────────────────────────

/** The version tills are offered: the newest not withdrawn whose file is kept (the server's rule). */
function offeredRelease(releases: PosAppRelease[]): PosAppRelease | null {
  return releases.find((r) => !r.withdrawnAt && r.hasFile) ?? null;
}

/** "3.4.0" against "3.5.1", part by part. A till that has not said its version is not called behind. */
function isBehind(appVersion: string | null, offered: PosAppRelease | null): boolean {
  if (!offered || !appVersion) return false;
  const a = appVersion.split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  const b = offered.versionName.split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length, 3); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}

const megabytes = (n: number) => `${(n / 1_048_576).toFixed(1)} MB`;

function TillAppTab({ releases, tills, loading, error }: { releases: PosAppRelease[]; tills: PosTill[]; loading: boolean; error: unknown }) {
  const { session } = useSession();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const tz = useHotelClock(60_000).tz;
  const fileInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [notes, setNotes] = useState("");
  const offered = offeredRelease(releases);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["admin", "pos"] });

  const publish = useMutation({
    mutationFn: () => publishPosAppRelease(session!, file!, notes),
    onSuccess: (r) => {
      toast.success(`Version ${r.versionName} published — each tablet offers to install it`);
      setFile(null);
      setNotes("");
      if (fileInput.current) fileInput.current.value = "";
      refresh();
    },
    onError: (e) => toast.error(errText(e, "Not published")),
  });
  const withdraw = useMutation({
    mutationFn: (r: PosAppRelease) => withdrawPosAppRelease(session!, r.id),
    onSuccess: (r) => {
      toast.success(`Version ${r.versionName} withdrawn`);
      refresh();
    },
    onError: (e) => toast.error(errText(e, "Not withdrawn")),
  });

  const active = tills.filter((t) => t.isActive && t.paired);
  const missing = !file ? "choose the app file" : !/\.apk$/i.test(file.name) ? "that is not an app file (.apk)" : null;
  return (
    <div className="space-y-4">
      <div className="admin-panel p-4 text-sm" data-app-offered>
        {offered ? (
          <>
            Tablets are offered <b>version {offered.versionName}</b>, published {fmtDateTime(offered.publishedAt, tz)}
            {offered.publishedByName ? ` by ${offered.publishedByName}` : ""}.
          </>
        ) : (
          <>No version is offered — each tablet keeps the app it has.</>
        )}
        <Help label="How an update reaches a tablet">
          Each tablet asks the PMS for a new version when it starts and every few hours (or at once from Settings › App update). When there is one, it shows
          &ldquo;Update ready&rdquo;; someone at the tablet taps Install, the tablet downloads it, checks it is exactly the file published here, backs up its
          bills, and Android asks to install it. The bills and settings stay. Android accepts it only if it was built with the till app&rsquo;s own signing key.
        </Help>
      </div>

      <div className="admin-panel space-y-4 p-5" data-app-publish>
        <h2 className="admin-display text-lg">Publish a new version</h2>
        <AdmField label="App file" required hint="app-release.apk">
          <div className="flex flex-wrap items-center gap-3">
            <input
              ref={fileInput}
              type="file"
              accept=".apk,application/vnd.android.package-archive"
              className="sr-only"
              id="till-app-file"
              data-app-file
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
            <label htmlFor="till-app-file" className="admin-btn admin-btn-ghost cursor-pointer">
              {file ? "Choose another file" : "Choose the app file"}
            </label>
            {file ? (
              <span className="text-sm">
                <b>{file.name}</b> · {megabytes(file.size)}
              </span>
            ) : null}
          </div>
        </AdmField>
        <AdmField label="What changed" hint="shown on the tablet">
          <textarea
            className="admin-textarea w-full"
            rows={2}
            maxLength={1000}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="e.g. Two kinds of packing box"
          />
        </AdmField>
        <div className="flex items-center justify-end gap-2">
          {missing ? <span className="admin-muted text-sm">{missing}</span> : null}
          <button
            type="button"
            className={`admin-btn ${missing ? "" : "admin-btn-success"}`}
            data-app-publish-go
            disabled={!!missing || publish.isPending}
            onClick={() => publish.mutate()}
          >
            {publish.isPending ? "Publishing…" : "Publish"}
          </button>
        </div>
      </div>

      {active.length ? (
        <div className="admin-panel p-4">
          <h3 className="admin-display text-base">Tablets</h3>
          <table className="admin-table mt-2 w-full text-sm" data-app-tills>
            <thead>
              <tr>
                <th>Till</th>
                <th>Outlet</th>
                <th>App on the tablet</th>
                <th>Last heard from</th>
              </tr>
            </thead>
            <tbody>
              {active.map((t) => {
                const late = isBehind(t.appVersion, offered);
                return (
                  <tr key={t.id} data-app-till={t.id}>
                    <td>
                      <b>{t.name}</b>
                    </td>
                    <td>{t.outletName}</td>
                    <td>
                      {t.appVersion ?? <span className="admin-muted">not said yet</span>}{" "}
                      {late ? (
                        <span className="admin-tag admin-tag-warn">{offered!.versionName} waiting</span>
                      ) : offered && t.appVersion ? (
                        <span className="admin-tag admin-tag-ok">Up to date</span>
                      ) : null}
                    </td>
                    <td>{t.lastSeenAt ? fmtDateTime(t.lastSeenAt, tz) : <span className="admin-muted">—</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {error ? <p className="text-sm text-red-700">{errText(error, "Could not read the versions")}</p> : null}
      {loading ? <p className="admin-muted text-sm">Loading…</p> : null}
      {releases.length ? (
        <div className="admin-panel p-4">
          <h3 className="admin-display text-base">Versions published</h3>
          <table className="admin-table mt-2 w-full text-sm" data-app-releases>
            <thead>
              <tr>
                <th>Version</th>
                <th>Published</th>
                <th>Size</th>
                <th>What changed</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {releases.map((r) => (
                <tr key={r.id} data-app-release={r.id}>
                  <td>
                    <b>{r.versionName}</b>{" "}
                    {r.withdrawnAt ? (
                      <span className="admin-tag admin-tag-bad">Withdrawn</span>
                    ) : r.id === offered?.id ? (
                      <span className="admin-tag admin-tag-ok">Offered</span>
                    ) : !r.hasFile ? (
                      <span className="admin-tag">File not kept</span>
                    ) : null}
                    {r.withdrawnAt ? (
                      <div className="admin-muted">
                        withdrawn {fmtDateTime(r.withdrawnAt, tz)}
                        {r.withdrawnByName ? ` by ${r.withdrawnByName}` : ""}
                      </div>
                    ) : null}
                  </td>
                  <td>
                    {fmtDateTime(r.publishedAt, tz)}
                    {r.publishedByName ? <div className="admin-muted">{r.publishedByName}</div> : null}
                  </td>
                  <td>{megabytes(r.byteSize)}</td>
                  <td>{r.notes ?? <span className="admin-muted">—</span>}</td>
                  <td className="whitespace-nowrap text-right">
                    {!r.withdrawnAt ? (
                      <button
                        type="button"
                        className="admin-btn admin-btn-danger"
                        data-app-withdraw={r.id}
                        disabled={withdraw.isPending}
                        onClick={async () => {
                          const before = releases.find((x) => x.id !== r.id && !x.withdrawnAt && x.hasFile && x.versionCode < r.versionCode);
                          const ok = await confirm({
                            title: `Withdraw version ${r.versionName}?`,
                            message:
                              r.id === offered?.id
                                ? `Tablets stop being offered it${before ? `; version ${before.versionName} is offered again to any tablet older than that` : ""}. A tablet that already installed it keeps it.`
                                : "It is no longer offered. A tablet that already installed it keeps it.",
                            confirmLabel: "Withdraw",
                            variant: "danger",
                          });
                          if (ok) withdraw.mutate(r);
                        }}
                      >
                        Withdraw
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : !loading ? (
        <div className="admin-panel p-4 text-sm">No version published yet.</div>
      ) : null}
    </div>
  );
}

// ── Menus ────────────────────────────────────────────────────────────────────────────────────────

function MenusTab({ outlets }: { outlets: PosOutlet[] }) {
  if (!outlets.length) return <div className="admin-panel p-4 text-sm">No outlet yet.</div>;
  return (
    <SubTabs
      label="Menus"
      param="outlet"
      tabs={outlets.map((o) => ({ key: o.id, label: `${o.name} · ${o.menuItems}`, content: <OutletMenuView outletId={o.id} /> }))}
    />
  );
}

type MenuCategory = OutletMenu["categories"][number];
type MenuItemRow = MenuCategory["items"][number];

/**
 * An outlet's menu as tabs (2026-12-05, operator: "categories as well and subcategories inside, make it
 * as tabs"): a tab per category, and inside a category with sub categories a tab per sub category after
 * All. The till's "availability" flag is not shown: the old POS never acted on it ("Not Available" items
 * were sold every day), so a label for it said something untrue.
 */
function OutletMenuView({ outletId }: { outletId: string }) {
  const { session } = useSession();
  const [showOff, setShowOff] = useState(false);
  const q = useQuery({ queryKey: ["admin", "pos", "menu", outletId], queryFn: () => getOutletMenu(session!, outletId), enabled: !!session });
  const cats = useMemo(
    () =>
      (q.data?.categories ?? [])
        .map((c) => ({ ...c, items: c.items.filter((i) => showOff || i.isActive) }))
        .filter((c) => (showOff || c.isActive) && c.items.length),
    [q.data, showOff],
  );
  if (q.isLoading) return <p className="admin-muted text-sm">Loading…</p>;
  if (q.isError) return <p className="text-sm text-red-700">{errText(q.error, "Could not read the menu")}</p>;
  const total = cats.reduce((a, c) => a + c.items.length, 0);
  return (
    <div className="space-y-4" data-outlet-menu={outletId}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-sm">
          <b>{total}</b> items in {cats.length} categories
        </span>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={showOff} onChange={(e) => setShowOff(e.target.checked)} />
          Show items taken off the menu
        </label>
      </div>
      {!total ? (
        <div className="admin-panel p-4 text-sm">No menu yet — a till sends it from Settings › PMS › Send the menu.</div>
      ) : (
        <SubTabs
          label="Categories"
          param="cat"
          tabs={cats.map((c) => ({ key: c.id, label: `${c.name} · ${c.items.length}`, content: <MenuCategoryView category={c} /> }))}
        />
      )}
    </div>
  );
}

/** One category: its items, by sub category when it has them. */
function MenuCategoryView({ category }: { category: MenuCategory }) {
  const subs = category.subcategories
    .map((s) => ({ ...s, items: category.items.filter((i) => i.subcategory === s.name) }))
    .filter((s) => s.items.length);
  const without = category.items.filter((i) => !i.subcategory || !subs.some((s) => s.name === i.subcategory));
  if (!subs.length) return <MenuItemsTable items={category.items} />;
  return (
    <SubTabs
      label={`${category.name}: sub categories`}
      param="sub"
      tabs={[
        { key: "all", label: `All · ${category.items.length}`, content: <MenuItemsTable items={category.items} withSub /> },
        ...subs.map((s) => ({ key: s.id, label: `${s.name} · ${s.items.length}`, content: <MenuItemsTable items={s.items} /> })),
        without.length ? { key: "none", label: `No sub category · ${without.length}`, content: <MenuItemsTable items={without} /> } : null,
      ]}
    />
  );
}

function MenuItemsTable({ items, withSub = false }: { items: MenuItemRow[]; withSub?: boolean }) {
  return (
    <div className="admin-panel p-4">
      <table className="admin-table w-full text-sm" data-menu-items>
        <thead>
          <tr>
            <th style={{ width: 64 }}>Photo</th>
            <th>Code</th>
            <th>Item</th>
            <th>Where it prints</th>
            <th className="text-right">Price</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.id} style={i.isActive ? undefined : { opacity: 0.55 }}>
              <td>{i.imageId ? <MenuPhoto imageId={i.imageId} alt={i.name} /> : <span className="admin-muted">—</span>}</td>
              <td>{i.code}</td>
              <td>
                <b>{i.name}</b>
                {withSub && i.subcategory ? <span className="admin-muted"> · {i.subcategory}</span> : null}
                {!i.isActive ? <span className="admin-tag admin-tag-bad ml-2">Off the menu</span> : null}
              </td>
              <td>{i.destination ?? "—"}</td>
              <td className="text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                {money(i.price)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A menu photo, read with the sign-in once it scrolls into view (a menu can have hundreds). */
function MenuPhoto({ imageId, alt }: { imageId: string; alt: string }) {
  const { session } = useSession();
  const box = useRef<HTMLSpanElement | null>(null);
  const [seen, setSeen] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const io = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting)) {
        setSeen(true);
        io.disconnect();
      }
    });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  useEffect(() => {
    if (!seen || !session) return;
    let made: string | null = null;
    let live = true;
    fetchMenuImageUrl(session, imageId)
      .then((u) => {
        made = u;
        if (live) setUrl(u);
        else URL.revokeObjectURL(u);
      })
      .catch(() => {});
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [seen, session, imageId]);
  return (
    <span ref={box} style={{ display: "inline-block", width: 56, height: 42, borderRadius: 4, overflow: "hidden", background: "var(--admin-line, #eee)" }}>
      {url ? <img src={url} alt={alt} style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : null}
    </span>
  );
}
