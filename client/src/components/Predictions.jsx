import React, { useState } from 'react';
import { Lock, Trophy, Target, CheckCircle2 } from 'lucide-react';
import { api } from '../api.js';

const BUCKETS = [
  { id: '0-5', label: '0–5', hint: 'Quiet over' },
  { id: '6-10', label: '6–10', hint: 'Steady over' },
  { id: '11+', label: '11+', hint: 'Big over' },
];

export function Predictions({
  matchId,
  scoreboard,
  user,
  predictions,
  leaderboard,
  onPredictionCreated,
  onRequireAuth,
}) {
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState(null);

  const openPred = scoreboard?.openPrediction || null;
  const activeCycle = scoreboard?.cycle ?? 1;

  const alreadyPredictedForOpen = openPred
    ? predictions.find(
        (p) =>
          p.cycle === activeCycle &&
          p.innings === openPred.innings &&
          p.over === openPred.over
      )
    : null;

  async function handlePick(bucket) {
    if (!user) {
      onRequireAuth();
      return;
    }
    if (!openPred || alreadyPredictedForOpen || submitting) return;

    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await api.submitPrediction(matchId, {
        innings: openPred.innings,
        over: openPred.over,
        bucket,
      });
      setFeedback({ type: 'info', text: `Locked in ${bucket} runs for ${openPred.label}!` });
      onPredictionCreated?.(res.prediction);
    } catch (err) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="card">
        <div className="card-header">
          <h3 className="card-title">
            <Target size={17} color="#f59e0b" aria-hidden="true" />
            Over Predictor
          </h3>
          <span className="badge-pill">10 pts exact · 3 pts close</span>
        </div>

        {openPred ? (
          <>
            <div style={{ fontSize: '0.84rem', marginBottom: 4 }}>
              Predict runs in <strong>{openPred.label}</strong>
            </div>
            <div className="muted small">
              Locks automatically the moment the first ball of over {openPred.over} is bowled.
            </div>

            <div className="bucket-grid" role="group" aria-label="Choose predicted runs bucket">
              {BUCKETS.map((b) => {
                const isSelected = alreadyPredictedForOpen?.bucket === b.id;
                return (
                  <button
                    key={b.id}
                    type="button"
                    className={`bucket-btn ${isSelected ? 'selected' : ''}`}
                    disabled={Boolean(alreadyPredictedForOpen) || submitting}
                    onClick={() => handlePick(b.id)}
                    aria-pressed={isSelected}
                  >
                    <span className="bucket-value tabular">{b.label}</span>
                    <span className="bucket-hint">{b.hint}</span>
                  </button>
                );
              })}
            </div>

            {alreadyPredictedForOpen && (
              <div className="banner info" style={{ marginTop: 6 }}>
                <CheckCircle2 size={15} aria-hidden="true" />
                <span>
                  Your pick for {openPred.label}: <strong>{alreadyPredictedForOpen.bucket}</strong> runs. Scoring after the over ends!
                </span>
              </div>
            )}
          </>
        ) : (
          <div className="banner offline">
            <Lock size={15} aria-hidden="true" />
            <span>No open over right now — next cycle opens shortly!</span>
          </div>
        )}

        {!user && (
          <button
            type="button"
            className="primary-btn"
            style={{ width: '100%', marginTop: 8 }}
            onClick={onRequireAuth}
          >
            Sign in to save predictions
          </button>
        )}

        {feedback && (
          <div className={`banner ${feedback.type}`} style={{ marginTop: 10 }} role="status">
            {feedback.text}
          </div>
        )}

        {user && predictions.length > 0 && (
          <div style={{ marginTop: 14 }}>
            <div className="muted small" style={{ fontWeight: 700, marginBottom: 6 }}>
              Your Recent Picks
            </div>
            <div className="lb-list">
              {predictions.slice(0, 5).map((p) => (
                <div key={p.id} className="lb-row">
                  <span className="tabular">
                    Inn {p.innings} · Ov {p.over} — <strong>{p.bucket}</strong>
                  </span>
                  {p.scored ? (
                    <span className={`badge-pill tabular ${p.outcome}`}>
                      {p.actualRuns}r · +{p.points}
                    </span>
                  ) : (
                    <span className="badge-pill">Pending</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-header">
          <h3 className="card-title">
            <Trophy size={17} color="#f59e0b" aria-hidden="true" />
            Live Leaderboard
          </h3>
          <span className="muted small tabular">{leaderboard.length} fans</span>
        </div>

        {leaderboard.length === 0 ? (
          <div className="empty-state">
            No predictions scored yet. Make the first pick to claim #1!
          </div>
        ) : (
          <div className="lb-list" role="list" aria-label="Prediction leaderboard">
            {leaderboard.map((row) => (
              <div key={row.userId} className="lb-row" role="listitem">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="lb-rank tabular">#{row.rank}</span>
                  <div>
                    <div style={{ fontWeight: 700 }}>
                      {row.name}
                      {user?.id === row.userId && (
                        <span className="muted small" style={{ marginLeft: 6 }}>
                          (you)
                        </span>
                      )}
                    </div>
                    <div className="muted" style={{ fontSize: '0.68rem' }}>
                      {row.exactHits} exact · {row.closeHits} close · {row.totalPredictions} picks
                    </div>
                  </div>
                </div>
                <strong className="tabular" style={{ color: '#6ee7b7' }}>
                  {row.points} pts
                </strong>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
