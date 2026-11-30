"use client";

/**
 * Make room in a room for some nights (2026-11-30, the hotel's ENT-20261129-0002: "even after moving the
 * other booking, and fulfilling its number of rooms, still the above message shows"; "even tried by pick
 * room, on the day occupied by other, picked other room to swap later. that too is not working").
 *
 * The desk moved a booking, but not the one in the way, because nothing said which. This names each
 * booking holding the room on the nights this booking needs it — the server's
 * (`POST /entries/:id/room-holders`) — with the rooms free for their nights there, same type first, never
 * a room this booking will take. "Move their booking" hands the picks to the room move (`RoomMoveDialog`,
 * `POST /room-moves`) for just those nights: their booking walks its own pass back to its step, keeps its
 * price for the same type, and its papers are made again and held. Nothing changes for this booking; the
 * house is asked again afterwards.
 */
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/design-system";
import { Help } from "@/components/ds/help";
import { RoomMoveDialog } from "@/components/ds/rooms/room-move-dialog";
import { useSession } from "@/hooks/use-session";
import { getRoomHolders, type RoomHolderOnNights } from "@/lib/api/booking-rooms";
import type { RoomMoveLegInput } from "@/lib/api/room-moves";
import { nightsListWords } from "@/lib/ds/format";
import { STEP_NAMES } from "@/lib/ds/steps";
import { DsDialog } from "./kit";

export type MakeRoomTarget = { roomId: string; roomNumber: string; nights: string[] };

const stepWord = (stage: string) => STEP_NAMES[Number(stage.replace(/\D/g, "")) - 1] ?? stage;
const keyOf = (roomId: string, h: RoomHolderOnNights) => `${roomId}|${h.entryId}`;

export function MakeRoomOnNights({
  entryId,
  targets,
  avoidRoomIds,
  onClose,
  onMoved,
}: {
  entryId: string;
  targets: MakeRoomTarget[];
  /** Rooms this booking will take — never offered as a place to move a holder to. */
  avoidRoomIds: string[];
  onClose: () => void;
  /** After the room move closes, whether it ran or not: ask the house again. */
  onMoved: () => void;
}) {
  const { session } = useSession();
  const body = useMemo(() => ({ targets: targets.map((t) => ({ roomId: t.roomId, nights: t.nights })), avoidRoomIds }), [targets, avoidRoomIds]);
  const q = useQuery({
    queryKey: ["room-holders", entryId, JSON.stringify(body)],
    queryFn: () => getRoomHolders(session!, entryId, body),
    enabled: !!session,
    staleTime: 0,
  });
  const d = q.data;
  /** The room picked for each booking in each room — nothing until the desk picks. */
  const [to, setTo] = useState<Record<string, string>>({});
  const [legs, setLegs] = useState<RoomMoveLegInput[] | null>(null);

  const rows = useMemo(() => (d?.targets ?? []).flatMap((t) => t.heldBy.map((h) => ({ t, h, k: keyOf(t.roomId, h) }))), [d]);
  const stuck = rows.find((x) => !x.h.swappable);
  const missing = rows.find((x) => x.h.swappable && !to[x.k]);
  const meet = (a: string[], b: string[]) => a.some((n) => b.includes(n));
  const why = !d
    ? q.isError
      ? "Who holds it could not be read"
      : "Reading who holds it…"
    : rows.length === 0
      ? "Nobody holds it on those nights any more — the house is asked again when you close this"
      : stuck
        ? `Room ${stuck.t.roomNumber}: ${stuck.h.why}`
        : missing
          ? `Pick a room for ${missing.h.guestName ?? missing.h.entryId}`
          : null;
  const title = targets.length === 1 ? `Make room in Room ${targets[0]!.roomNumber}` : `Make room in Rooms ${targets.map((t) => t.roomNumber).join(", ")}`;

  return (
    <>
      <DsDialog
        open={!legs}
        onClose={() => {
          if (d && rows.length === 0) onMoved();
          onClose();
        }}
        closeX
        title={title}
        help={
          <>
            <p>
              Each booking in the way moves to another room for just those nights, through the room move: it goes back a step and comes back to
              where it was, keeps its price for a room of the same type, and its papers are made again and held for the desk to send or not.
              Another type asks whether it keeps its price.
            </p>
            <p>Nothing changes for this booking. The house is asked again once the move is done.</p>
          </>
        }
        footer={
          <>
            {why ? <span className={stuck || q.isError ? "stop-ink" : "meta"}>{why}</span> : null}
            <Button kind="secondary" onClick={onClose}>
              Close
            </Button>
            <Button
              kind="primary"
              className={why ? undefined : "go"}
              state={why ? "inert" : "default"}
              reason={why ?? undefined}
              onClick={() => setLegs(rows.map((x) => ({ entryId: x.h.entryId, fromRoomId: x.t.roomId, toRoomId: to[x.k]!, nights: x.h.nightsInRoom })))}
            >
              {rows.length > 1 ? `Move ${rows.length} bookings` : "Move their booking"}
            </Button>
          </>
        }
        width={640}
      >
        {d ? (
          <div className="make-room">
            {d.targets.map((t) => (
              <div key={t.roomId} className="make-room-room">
                <div className="make-room-head">
                  <b>Room {t.roomNumber}</b>
                  <span className="meta">
                    {t.roomTypeName ? `${t.roomTypeName} · ` : ""}needed on {nightsListWords(t.nights)}
                  </span>
                  {t.heldBy.length ? null : <span className="ok-ink">free now</span>}
                </div>
                {t.heldBy.map((h) => {
                  const k = keyOf(t.roomId, h);
                  // A free room picked for another booking on a night they share is not offered again.
                  const taken = new Set(rows.filter((y) => y.k !== k && to[y.k] && meet(y.h.nightsInRoom, h.nightsInRoom)).map((y) => to[y.k]!));
                  const open = h.rooms.filter((x) => !taken.has(x.roomId));
                  const same = open.filter((x) => x.sameType);
                  const other = open.filter((x) => !x.sameType);
                  return (
                    <div key={h.entryId} className="make-room-who">
                      <div>
                        <b>{h.guestName ?? h.entryId}</b>
                        {h.partyName ? <span> · {h.partyName}</span> : null}
                        <span className="meta">
                          {" "}
                          · {h.entryId} · at {stepWord(h.stage)} · in this room on {nightsListWords(h.nightsInRoom.length ? h.nightsInRoom : t.nights)}
                        </span>
                      </div>
                      {h.swappable ? (
                        <div className="field make-room-to">
                          <label>Move them to</label>
                          <select className="input" value={to[k] ?? ""} onChange={(e) => setTo((cur) => ({ ...cur, [k]: e.target.value }))}>
                            <option value="">Pick a free room…</option>
                            {same.length ? (
                              <optgroup label="Same type — keeps their price">
                                {same.map((x) => (
                                  <option key={x.roomId} value={x.roomId}>
                                    Room {x.roomNumber} · {x.roomTypeName}
                                  </option>
                                ))}
                              </optgroup>
                            ) : null}
                            {other.length ? (
                              <optgroup label="Another type — the FOM's, the price is asked">
                                {other.map((x) => (
                                  <option key={x.roomId} value={x.roomId}>
                                    Room {x.roomNumber} · {x.roomTypeName}
                                  </option>
                                ))}
                              </optgroup>
                            ) : null}
                          </select>
                        </div>
                      ) : (
                        <p className="stop-ink make-room-why" role="alert">
                          {h.why}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
            <Help label="What the room move does">
              Each booking moved walks its own new pass and comes back to its step, its papers made again and held. A move to another type, or
              moving two bookings at once, is the FOM&rsquo;s.
            </Help>
          </div>
        ) : null}
      </DsDialog>
      <RoomMoveDialog
        legs={legs}
        onClose={() => {
          setLegs(null);
          onMoved();
          onClose();
        }}
      />
    </>
  );
}
