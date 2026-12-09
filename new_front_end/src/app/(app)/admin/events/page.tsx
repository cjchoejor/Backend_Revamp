"use client";

import { Suspense } from "react";
import { Help } from "@/components/ds/help";
import { SubTabs } from "@/components/ds/steps/kit";
import { useSession } from "@/hooks/use-session";
import { EventItemsEditor } from "@/components/admin/event-items-editor";
import { HallsEditor } from "@/components/admin/halls-editor";
import { SettingsList } from "@/components/admin/settings-list";

/**
 * Events and catering (2026-12-10, docs/claude-notes/events-and-catering.md): the hotel's own list
 * — the meals, tea breaks, day packages and extras that price an event for anyone without a list of
 * their own (a guest's wedding, a direct customer, an agency's group). A company's own list is on its
 * page (Corporate accounts › Price list).
 */
export default function AdminEventsPage() {
  const { session } = useSession();
  if (!session || session.actorLevel !== "L4") return null;
  return (
    <div className="space-y-8 pb-16">
      <div>
        <p className="admin-eyebrow mb-2">Rates and limits</p>
        <h1 className="admin-display flex items-center gap-2 text-3xl">
          Events and catering
          <Help label="Events and catering">
            The hotel&rsquo;s own prices for events: meals, tea breaks, day packages and extras. They price an event for anyone with no
            price list of their own. A company&rsquo;s own list is on its page, under Price list. Rates are before service charge and GST.
          </Help>
        </h1>
      </div>
      <Suspense>
        <SubTabs
          label="Events and catering"
          param="tab"
          tabs={[
            { key: "list", label: "Hotel's list", content: <EventItemsEditor ratePackageId={null} whose="the hotel's list" /> },
            { key: "halls", label: "Halls", content: <HallsEditor /> },
            { key: "settings", label: "Settings", content: <SettingsList groups={[{ keys: ["events.finalNumbersDue"] }]} /> },
          ]}
        />
      </Suspense>
    </div>
  );
}
