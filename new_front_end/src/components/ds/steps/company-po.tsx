"use client";

import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/design-system";
import { useSession } from "@/hooks/use-session";
import { Help } from "@/components/ds/help";
import { setCompanyPo } from "@/lib/api/company-po";
import { companyNameOf, companyPoAnswered, companyPoAsked, companyPoWords } from "@/lib/desk/company-po";
import type { EntryDetail } from "@/types/api";
import { ReqMark } from "./new-inquiry-parts";
import { toastRefusal, useRefreshEntry } from "./kit";

/**
 * The company's PO (2026-12-10, operator: "make it optional and ask before the bill"). Shown where the
 * company's bill is made — settling the company's share, issuing a tax invoice — and on the booking's
 * details at any step. `waiting` marks it as what holds the bill: a red mark and a red line until the PO
 * is typed or the desk says they gave none. Nothing shows on a booking with no company on it.
 */
export function CompanyPoAsk({ entry, waiting = false, editable = true }: { entry: EntryDetail; waiting?: boolean; editable?: boolean }) {
  const { session } = useSession();
  const refresh = useRefreshEntry(entry.id);
  const stored = entry.inquiry?.corporateClientRef?.trim() ?? "";
  const [editing, setEditing] = useState(false);
  const [typed, setTyped] = useState(stored);
  useEffect(() => {
    if (!editing) setTyped(stored);
  }, [stored, editing]);

  const save = useMutation({
    mutationFn: (body: { reference?: string; none?: boolean }) => setCompanyPo(session!, entry.id, body),
    onSuccess: (r) => {
      setEditing(false);
      if (r.papersKept.length) {
        toast.warning(`Saved — tax invoice ${r.papersKept.join(", ")} was made before and keeps the PO it printed`, { duration: 9000 });
      } else if (r.changed) {
        toast.success(r.none ? "Recorded — they gave no PO" : "PO saved — it prints on their tax invoice");
      }
      refresh();
    },
    onError: (e) => toastRefusal(e, "The PO was not saved"),
  });

  if (!companyPoAsked(entry)) return null;
  const answered = companyPoAnswered(entry);
  const words = companyPoWords(entry);
  const company = companyNameOf(entry);
  const open = editable && (!answered || editing);
  const label = (
    <label>
      Their PO
      {open && waiting && !answered ? <ReqMark /> : null}
      <Help label="About the PO">
        The company&rsquo;s purchase order or approval number for this booking. It prints on their tax invoice. If they have
        none, say so.
      </Help>
    </label>
  );

  if (!open) {
    return (
      <div className="field" data-company-po>
        {label}
        <div className="row-acts">
          <b className={words ? undefined : "stop-ink"}>{words ?? "not asked yet"}</b>
          {editable ? (
            <Button kind="quiet" compact onClick={() => setEditing(true)}>
              Change
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  const busy = save.isPending;
  return (
    <div className="field" data-company-po>
      {label}
      <div className="row-acts" style={{ flexWrap: "wrap" }}>
        <input
          className="input"
          style={{ maxWidth: 260 }}
          value={typed}
          maxLength={200}
          placeholder="PO or approval number"
          aria-label="Their PO"
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && typed.trim() && !busy) save.mutate({ reference: typed.trim() });
          }}
        />
        <Button className="go" compact state={busy ? "working" : typed.trim() ? "default" : "inert"} workingLabel="Saving…" onClick={() => save.mutate({ reference: typed.trim() })}>
          Save
        </Button>
        <Button kind="quiet" compact state={busy ? "inert" : "default"} onClick={() => save.mutate({ none: true })}>
          They gave none
        </Button>
        {editing ? (
          <Button kind="quiet" compact state={busy ? "inert" : "default"} onClick={() => setEditing(false)}>
            Cancel
          </Button>
        ) : null}
      </div>
      {waiting && !answered ? (
        <span className="stop-ink" role="alert" style={{ fontWeight: 700 }}>
          Ask {company} for their PO before their bill is made
        </span>
      ) : null}
    </div>
  );
}
