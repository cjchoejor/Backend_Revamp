/** The reasons the free-room check gives, in the desk's words (2026-11-30). */
export function focWords(reasons: readonly string[]): string {
  if (reasons.includes("FOC_DISABLED")) return "Free rooms for groups are switched off in the admin console";
  if (reasons.includes("FOC_ENTITLEMENT_EXCEEDED")) return "The group asks for more free rooms than its size allows — take some off";
  return "The free rooms asked for can't be given — check the group's size and the free rooms asked";
}
