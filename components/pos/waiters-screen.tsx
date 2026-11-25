"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";

export type WaiterRow = { id: string; name: string; phone: string; isActive: boolean };

export function WaitersScreen({ waiters }: { waiters: WaiterRow[] }) {
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");

  async function send(url: string, method: string, body?: unknown) {
    setSaving(true);
    setError(null);
    const response = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined
    });
    const data = await response.json().catch(() => ({}));
    setSaving(false);
    if (!response.ok) {
      setError(data?.error || "Request failed");
      return false;
    }
    router.refresh();
    return true;
  }

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold text-text-primary">Waiters</h1>
      {error ? <p className="text-sm font-semibold text-danger">{error}</p> : null}

      <section className="surface-card p-4">
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-sm">
            <span className="font-medium text-text-secondary">Name</span>
            <input
              className="mt-1 h-9 w-48 rounded-xl border border-border-subtle bg-white px-3 text-sm"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="text-sm">
            <span className="font-medium text-text-secondary">Phone</span>
            <input
              className="mt-1 h-9 w-40 rounded-xl border border-border-subtle bg-white px-3 text-sm"
              inputMode="tel"
              value={phone}
              onChange={(event) => setPhone(event.target.value)}
            />
          </label>
          <Button
            size="sm"
            disabled={saving || !name.trim()}
            onClick={async () => {
              const done = await send("/api/waiters", "POST", { name: name.trim(), phone: phone.trim() });
              if (done) {
                setName("");
                setPhone("");
              }
            }}
          >
            Add waiter
          </Button>
        </div>

        <table className="mt-4 w-full text-sm">
          <tbody>
            {waiters.length === 0 ? (
              <tr>
                <td className="py-6 text-center text-text-muted" colSpan={3}>
                  No waiters yet
                </td>
              </tr>
            ) : null}
            {waiters.map((waiter) => (
              <tr key={waiter.id} className="border-t border-border-subtle">
                <td className="py-2 font-medium text-text-primary">{waiter.name}</td>
                <td className="py-2 text-text-secondary">{waiter.phone || "—"}</td>
                <td className="py-2 text-right">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={saving}
                    onClick={() =>
                      void send(`/api/waiters/${waiter.id}`, "PATCH", { isActive: !waiter.isActive })
                    }
                  >
                    {waiter.isActive ? "Deactivate" : "Activate"}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
