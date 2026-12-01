import type { ReactNode } from "react";
import { PhoneShell } from "@/components/m/phone-shell";
// The desk's design system, then the phone's own sheet (2026-12-01).
import "@/design-system/styles/fonts.css";
import "@/design-system/styles/tokens.css";
import "@/design-system/styles/components.css";
import "@/design-system/styles/frame.css";
import "@/styles/phone.css";

export default function PhoneLayout({ children }: { children: ReactNode }) {
  return <PhoneShell>{children}</PhoneShell>;
}
