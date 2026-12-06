"use client";

import { usePathname } from "next/navigation";
import { useEffect } from "react";

/**
 * Keeps the browser/tab title in sync with the page you're on, e.g.
 * "Orders · Rasoio", "Rooms · Rasoio". Ordered from most specific to broadest.
 */
const ROUTES: Array<[RegExp, string]> = [
  [/^\/orders\/table\//, "Table bill"],
  [/^\/orders/, "Orders"],
  [/^\/kitchen/, "Kitchen"],
  [/^\/menu/, "Menu"],
  [/^\/inventory/, "Inventory"],
  [/^\/payments/, "Payments"],
  [/^\/invoices/, "Invoices"],
  [/^\/crm/, "CRM"],
  [/^\/insights/, "Insights"],
  [/^\/whatsapp/, "WhatsApp"],
  [/^\/reports/, "Reports"],
  [/^\/templates/, "Templates"],
  [/^\/waiters/, "Waiters"],
  [/^\/waiter/, "Take order"],
  [/^\/rooms\/setup/, "Room setup"],
  [/^\/rooms/, "Rooms"],
  [/^\/hotel\/rates/, "Rates"],
  [/^\/hotel\/reports/, "Hotel reports"],
  [/^\/hotel\/maintenance/, "Maintenance"],
  [/^\/hotel/, "Hotel"],
  [/^\/housekeeping/, "Housekeeping"],
  [/^\/banquet\/halls/, "Halls"],
  [/^\/banquet/, "Banquet"],
  [/^\/settings/, "Settings"],
  [/^\/onboarding/, "Onboarding"],
  [/^\/login/, "Sign in"],
  [/^\/forgot-password/, "Forgot password"],
  [/^\/reset-password/, "Reset password"],
  [/^\/book\//, "Book a room"],
  [/^\/dashboard/, "Dashboard"]
];

export function PageTitle({ appName = "Rasoio" }: { appName?: string }) {
  const pathname = usePathname() || "/";

  useEffect(() => {
    const tableMatch = /^\/orders\/table\/(.+)$/.exec(pathname);
    const label = tableMatch
      ? `Table ${decodeURIComponent(tableMatch[1])}`
      : ROUTES.find(([pattern]) => pattern.test(pathname))?.[1] ?? "Dashboard";
    const next = appName ? `${label} · ${appName}` : label;
    if (document.title !== next) document.title = next;
  }, [pathname, appName]);

  return null;
}
