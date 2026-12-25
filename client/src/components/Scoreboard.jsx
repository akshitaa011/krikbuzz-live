import React from 'react';
import { Flame, MapPin, Shield } from 'lucide-react';

export function getPillClass(ball) {
  if (ball.wicket || ball.badge === 'W') return 'wicket';
  if (ball.extraType) return 'extra';
  const badge = ball.badge ?? String(ball.runs ?? 0);
  if (badge === '6') return 'six';
  if (badge === '4') return 'four';
  if (badge === '•' || badge === '0') return 'dot';
  return '';
}

export function Scoreboard({ match, scoreboard, lastFlash, lastSeq }) {
  if (!scoreboard) {
    return (
      <section className="scoreboard" aria-busy="true" aria-label="Loading scoreboard">
        <div className="skeleton" style={{ width: '48%', marginBottom: 12 }} />
        <div className="skeleton" style={{ width: '36%', height: 42, marginBottom: 12 }} />
        <div className="skeleton" style={{ width: '100%', height: 32 }} />
      </section>
    );
  }

  const flashClass =
    lastFlash === 'wicket'
      ? 'flash-wicket'
      : lastFlash === 'six'
      ? 'flash-six'
      : lastFlash === 'four'
      ? 'flash-four'
      : '';

  const inn1 = scoreboard.innings1;
  const isChase = scoreboard.innings === 2 && scoreboard.target !== null;

  return (
    <section
      className={`scoreboard ${flashClass}`}
      aria-label="Live match scoreboard"
      aria-live="polite"
    >
      <div className="sb-top">
        <div>
          <div className="sb-meta">
            <span>{match?.format || 'T20 Blitz'}</span>
            <span>·</span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <MapPin size={12} aria-hidden="true" />
              {match?.venue || 'Wankhede Stadium'}
            </span>
            {scoreboard.cycle > 1 && (
              <>
                <span>·</span>
                <span className="badge-pill">Cycle #{scoreboard.cycle}</span>
              </>
            )}
          </div>

          <div className="sb-teams">
            <span className={`team-badge ${scoreboard.battingTeam}`}>{scoreboard.battingTeam}</span>
            <span className="muted small" style={{ fontWeight: 700 }}>
              vs
            </span>
            <span className={`team-badge ${scoreboard.bowlingTeam}`}>{scoreboard.bowlingTeam}</span>
            {isChase && inn1 && (
              <span className="muted small tabular">
                ({inn1.battingTeam} {inn1.runs}/{inn1.wickets})
              </span>
            )}
          </div>

          <div className="sb-score-row">
            <span className="sb-score tabular">
              {scoreboard.runs}/{scoreboard.wickets}
            </span>
            <span className="sb-overs tabular">
              ({scoreboard.overs} / {scoreboard.oversPerInnings} ov)
            </span>
          </div>
        </div>

        <div className="sb-rates">
          <div className="rate-chip tabular">CRR {scoreboard.runRate.toFixed(2)}</div>
          {scoreboard.requiredRunRate !== null && !scoreboard.result && (
            <div className="rate-chip tabular" style={{ color: '#6ee7b7' }}>
              RRR {scoreboard.requiredRunRate.toFixed(2)}
            </div>
          )}
          <div className="muted tabular" style={{ fontSize: '0.69rem' }}>
            Seq #{lastSeq || scoreboard.lastSeq || 0}
          </div>
        </div>
      </div>

      {scoreboard.result ? (
        <div className="sb-result-bar" role="status">
          <Flame size={14} style={{ verticalAlign: -2, marginRight: 6 }} aria-hidden="true" />
          {scoreboard.result} — next live cycle starting shortly!
        </div>
      ) : isChase ? (
        <div className="sb-chase-bar">
          <span>
            Target {scoreboard.target}: need{' '}
            <strong className="tabular">{scoreboard.requiredRuns}</strong> off{' '}
            <strong className="tabular">{scoreboard.ballsRemaining}</strong> balls
          </span>
          <span className="tabular">
            Inn 2 · {scoreboard.battingTeamName}
          </span>
        </div>
      ) : null}

      <div className="sb-over-strip">
        <div className="over-balls" aria-label={`Current over ${scoreboard.currentOver}`}>
          <span className="over-label">Over {scoreboard.currentOver}</span>
          {scoreboard.currentOverBalls?.length ? (
            scoreboard.currentOverBalls.map((b) => (
              <span
                key={b.seq}
                className={`ball-pill tabular ${getPillClass(b)}`}
                title={`Ball #${b.seq}: ${b.badge}`}
              >
                {b.badge}
              </span>
            ))
          ) : (
            <span className="muted small">Awaiting first ball...</span>
          )}
        </div>
        <span className="muted small tabular" style={{ fontWeight: 700 }}>
          {scoreboard.currentOverRuns} runs this over
        </span>
      </div>

      <div className="sb-players">
        <div className="player-mini">
          <div>
            <div className="role">Striker *</div>
            <div style={{ fontWeight: 700 }}>{scoreboard.striker?.name || '—'}</div>
          </div>
          <div className="stat tabular">
            {scoreboard.striker?.runs ?? 0}
            <span className="muted" style={{ fontWeight: 500 }}>
              {' '}
              ({scoreboard.striker?.balls ?? 0})
            </span>
          </div>
        </div>

        <div className="player-mini">
          <div>
            <div className="role">Non-Striker</div>
            <div style={{ fontWeight: 700 }}>{scoreboard.nonStriker?.name || '—'}</div>
          </div>
          <div className="stat tabular">
            {scoreboard.nonStriker?.runs ?? 0}
            <span className="muted" style={{ fontWeight: 500 }}>
              {' '}
              ({scoreboard.nonStriker?.balls ?? 0})
            </span>
          </div>
        </div>

        <div className="player-mini">
          <div>
            <div className="role" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <Shield size={10} aria-hidden="true" />
              Bowler
            </div>
            <div style={{ fontWeight: 700 }}>{scoreboard.currentBowler?.name || '—'}</div>
          </div>
          <div className="stat tabular">
            {scoreboard.currentBowler?.wickets ?? 0}/{scoreboard.currentBowler?.runsConceded ?? 0}
            <span className="muted" style={{ fontWeight: 500 }}>
              {' '}
              ({scoreboard.currentBowler?.overs ?? '0.0'})
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
