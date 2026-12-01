"use client";

/**
 * Change my PIN (2026-12-01, operator: "the person chooses their own PIN at first sign-in, and can
 * change it themselves"): the current PIN, the new one, and the new one again. Four digits, not the
 * current one and not one anyone would try first (the server says so). From the desk's user menu and
 * the phone's menu.
 */
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/design-system";
import { useSession } from "@/hooks/use-session";
import { changeMyPin } from "@/lib/api/auth";
import { DsDialog, toastRefusal } from "@/components/ds/steps/kit";

function PinBox({ label, value, onChange, autoFocus }: { label: string; value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  return (
    <div className="field">
      <label>{label}</label>
      <input
        className="input"
        type="password"
        inputMode="numeric"
        pattern="[0-9]*"
        autoComplete="off"
        maxLength={4}
        value={value}
        autoFocus={autoFocus}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, 4))}
        style={{ fontSize: 18, letterSpacing: "0.4em", maxWidth: 160 }}
      />
    </div>
  );
}

export function ChangePinDialog({ onClose }: { onClose: () => void }) {
  const { session } = useSession();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const mismatch = again.length === 4 && next !== again;
  const ready = current.length === 4 && next.length === 4 && again === next;
  const save = useMutation({
    mutationFn: () => changeMyPin(session!, { currentPin: current, newPin: next }),
    onSuccess: () => {
      toast.success("Your PIN is changed");
      onClose();
    },
    onError: (e) => toastRefusal(e, "The PIN was not changed"),
  });
  return (
    <DsDialog
      open
      onClose={onClose}
      closeX
      busy={save.isPending}
      width={420}
      title="Change my PIN"
      footer={
        <>
          <Button kind="quiet" state={save.isPending ? "inert" : "default"} onClick={onClose}>
            Not now
          </Button>
          <Button className={ready ? "go" : undefined} state={save.isPending ? "working" : ready ? "default" : "inert"} workingLabel="Changing…" onClick={() => save.mutate()}>
            Change my PIN
          </Button>
        </>
      }
    >
      <PinBox label="My PIN now" value={current} onChange={setCurrent} autoFocus />
      <PinBox label="My new PIN" value={next} onChange={setNext} />
      <PinBox label="The new PIN again" value={again} onChange={setAgain} />
      {mismatch ? <span className="stop-ink sm" role="alert">The two new PINs are not the same</span> : null}
    </DsDialog>
  );
}
