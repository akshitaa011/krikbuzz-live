import React from 'react';
import { Activity, Sparkles, ClipboardList } from 'lucide-react';
import { getPillClass } from './Scoreboard.jsx';

function formatBadge(ball) {
  if (ball.wicket) return 'W';
  if (ball.extraType === 'wide') {
    const extra = Math.max(0, (ball.totalRuns ?? 1) - 1);
    return extra > 0 ? `${extra}Wd` : 'Wd';
  }
  if (ball.extraType === 'no-ball') {
    return (ball.runs ?? 0) > 0 ? `${ball.runs}Nb` : 'Nb';
  }
  return ball.runs === 0 ? '•' : String(ball.runs ?? 0);
}

export function BallFeed({ balls, inningsSummaries, loading }) {
  const ordered = [...balls].sort((a, b) => b.seq - a.seq);

  return (
    <div className="card">
      <div className="card-header">
        <h3 className="card-title">
          <Activity size={17} color="#10b981" aria-hidden="true" />
          Ball-by-Ball Commentary
        </h3>
        <span className="muted small tabular">{ordered.length} balls</span>
      </div>

      {inningsSummaries?.length > 0 &&
        inningsSummaries
          .slice()
          .reverse()
          .map((sum) => (
            <div key={`${sum.cycle}-${sum.innings}`} className="summary-card" role="region" aria-label={`Innings ${sum.innings} AI Summary`}>
              <h4>
                <Sparkles size={14} aria-hidden="true" />
                AI Innings {sum.innings} Summary · 3 Highlights
              </h4>
              <p>{sum.summary}</p>
              <ul>
                {(sum.highlights || []).map((h, i) => (
                  <li key={i}>{h}</li>
                ))}
              </ul>
            </div>
          ))}

      {loading ? (
        <div className="ball-list">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="skeleton" style={{ height: 58 }} />
          ))}
        </div>
      ) : ordered.length === 0 ? (
        <div className="empty-state">
          Waiting for the first delivery to be bowled...
        </div>
      ) : (
        <div className="ball-list" role="log" aria-live="polite" aria-label="Live ball commentary feed">
          {ordered.map((ball) => {
            const badge = formatBadge(ball);
            const pillCls = getPillClass({ ...ball, badge });
            const highlightCls = ball.wicket
              ? 'highlight-wicket'
              : ball.runs === 6 && !ball.extraType
              ? 'highlight-six'
              : ball.runs === 4 && !ball.extraType
              ? 'highlight-four'
              : '';

            return (
              <article key={ball.seq} className={`ball-row ${highlightCls}`}>
                <div className="ball-left">
                  <span className={`ball-pill tabular ${pillCls}`}>{badge}</span>
                  <span className="ball-ov tabular">{ball.overLabel}</span>
                </div>
                <div>
                  <div className="ball-head">
                    <span>
                      {ball.bowler} to {ball.batter}
                    </span>
                    <span className="ball-seq tabular">
                      Inn {ball.innings} · #{ball.seq}
                    </span>
                  </div>
                  <div className={`ball-comm ${ball.commentary ? '' : 'pending'}`}>
                    {ball.commentary || 'Generating AI commentary...'}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

function InningsTable({ inn }) {
  if (!inn || (inn.batters.length === 0 && inn.bowlers.length === 0)) {
    return (
      <div className="empty-state">
        Innings {inn?.innings ?? ''} hasn&apos;t started yet.
      </div>
    );
  }

  return (
    <div>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 8,
          fontSize: '0.86rem',
          fontWeight: 800,
        }}
      >
        <span>
          Inn {inn.innings}: {inn.battingTeamName}
        </span>
        <span className="tabular">
          {inn.runs}/{inn.wickets} ({inn.overs} ov · RR {inn.runRate})
        </span>
      </div>

      <div className="sc-table-wrap">
        <table className="sc-table" aria-label={`${inn.battingTeamName} batting scorecard`}>
          <thead>
            <tr>
              <th>Batter</th>
              <th className="num">R</th>
              <th className="num">B</th>
              <th className="num">4s</th>
              <th className="num">6s</th>
              <th className="num">SR</th>
            </tr>
          </thead>
          <tbody>
            {inn.batters.map((b) => (
              <tr key={b.name}>
                <td>
                  <div style={{ fontWeight: 700 }}>{b.name}</div>
                  <div className="muted" style={{ fontSize: '0.68rem' }}>
                    {b.out ? b.dismissal : 'not out'}
                  </div>
                </td>
                <td className="num" style={{ fontWeight: 800 }}>
                  {b.runs}
                </td>
                <td className="num muted">{b.balls}</td>
                <td className="num muted">{b.fours}</td>
                <td className="num muted">{b.sixes}</td>
                <td className="num muted">{b.strikeRate}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="sc-table-wrap">
        <table className="sc-table" aria-label={`${inn.bowlingTeamName} bowling scorecard`}>
          <thead>
            <tr>
              <th>Bowler</th>
              <th className="num">O</th>
              <th className="num">R</th>
              <th className="num">W</th>
              <th className="num">Econ</th>
            </tr>
          </thead>
          <tbody>
            {inn.bowlers.map((bw) => (
              <tr key={bw.name}>
                <td style={{ fontWeight: 700 }}>{bw.name}</td>
                <td className="num muted">{bw.overs}</td>
                <td className="num muted">{bw.runsConceded}</td>
                <td className="num" style={{ fontWeight: 800, color: bw.wickets > 0 ? '#fda4af' : undefined }}>
                  {bw.wickets}
                </td>
                <td className="num muted">{bw.economy}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="muted small tabular" style={{ marginBottom: 14 }}>
        Extras: {inn.extras.total} ({inn.extras.wides} Wd, {inn.extras.noBalls} Nb)
        {inn.fallOfWickets?.length > 0 && (
          <>
            {' · '}FOW:{' '}
            {inn.fallOfWickets.map((f) => `${f.wicketNumber}-${f.runs} (${f.over})`).join(', ')}
          </>
        )}
      </div>
    </div>
  );
}

export function ScorecardView({ scoreboard }) {
  return (
    <div className="card">
      <div className="card-header">
        <h3 className="card-title">
          <ClipboardList size={17} color="#38bdf8" aria-hidden="true" />
          Full Scorecard
        </h3>
        <span className="muted small">Updated to the ball</span>
      </div>
      {!scoreboard ? (
        <div className="skeleton" style={{ height: 180 }} />
      ) : (
        <>
          {scoreboard.innings === 2 && <InningsTable inn={scoreboard.innings2} />}
          <InningsTable inn={scoreboard.innings1} />
          {scoreboard.innings === 1 && scoreboard.innings2?.batters?.length > 0 && (
            <InningsTable inn={scoreboard.innings2} />
          )}
        </>
      )}
    </div>
  );
}
