/**
 * Halls, event bookings, and their meals and refreshments (2026-12-10).
 * docs/claude-notes/events-and-catering.md — every figure here is the server's.
 */
import type { Session } from "@/types/session";
import { apiRequest } from "./client";

export type HallHireKind = "FULL_DAY" | "HALF_DAY" | "HOURLY";
export type HallState = "QUOTED" | "HELD" | "CONFIRMED" | "RELEASED";

export type DiaryBooking = {
  allocationId: string;
  entryId: string;
  stage: string;
  status: string;
  title: string;
  who: string | null;
  people: number | null;
  date: string;
  startTime: string | null;
  endTime: string | null;
  hireKind: HallHireKind | null;
  state: HallState;
};
export type DiaryHall = {
  id: string;
  code: string;
  name: string;
  capacity: number;
  isAvailable: boolean;
  isDeficient: boolean;
  turnaroundMinutes: number;
  fullDayRate: string | null;
  halfDayRate: string | null;
  hourlyRate: string | null;
  comesWith: string | null;
  bookings: DiaryBooking[];
};
export type HallDiary = { from: string; to: string; halls: DiaryHall[] };

export async function getHallDiary(session: Session, from: string, to: string) {
  return apiRequest<HallDiary>(`/api/halls/diary?from=${from}&to=${to}`, { session });
}
