import React, { useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { api } from '../api.js';

export function AdminPanel({ matchId, user, onError }) {
  const [busy, setBusy] = useState(false);

  if (!user || user.role !== 'admin') return null;

  async function trigger(payload) {
    if (busy) return;
    setBusy(true);
    try {
      await api.simulate(matchId, payload);
    } catch (err) {
      onError?.(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="admin-bar" aria-label="Admin match simulator controls">
      <div className="admin-title">
        <SlidersHorizontal size={14} aria-hidden="true" />
        Admin Simulator
      </div>
      <div className="admin-actions">
        <button type="button" className="sim-btn" disabled={busy} onClick={() => trigger({})}>
          Next Ball
        </button>
        <button type="button" className="sim-btn" disabled={busy} onClick={() => trigger({ runs: 4 })}>
          Four (4)
        </button>
        <button type="button" className="sim-btn" disabled={busy} onClick={() => trigger({ runs: 6 })}>
          Six (6)
        </button>
        <button type="button" className="sim-btn" disabled={busy} onClick={() => trigger({ wicket: true })}>
          Wicket (W)
        </button>
        <button type="button" className="sim-btn" disabled={busy} onClick={() => trigger({ extraType: 'wide', runs: 0 })}>
          Wide
        </button>
        <button type="button" className="sim-btn" disabled={busy} onClick={() => trigger({ extraType: 'no-ball', runs: 0 })}>
          No-Ball
        </button>
        <button type="button" className="sim-btn" disabled={busy} onClick={() => trigger({ count: 6 })}>
          +1 Over
        </button>
      </div>
    </section>
  );
}
