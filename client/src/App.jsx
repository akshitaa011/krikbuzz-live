import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  Bell,
  BellOff,
  Bot,
  ClipboardList,
  LogOut,
  MessageSquare,
  Radio,
  Target,
  User,
  WifiOff,
} from 'lucide-react';
import {
  api,
  getStoredToken,
  getStoredUser,
  loadOfflineSnapshot,
  saveOfflineSnapshot,
  setAuth,
} from './api.js';
import { useMatchSocket } from './hooks/useMatchSocket.js';
import { Scoreboard } from './components/Scoreboard.jsx';
import { BallFeed, ScorecardView } from './components/BallFeed.jsx';
import { Predictions } from './components/Predictions.jsx';
import { FanChat } from './components/FanChat.jsx';
import { AskMatch } from './components/AskMatch.jsx';
import { AuthModal } from './components/AuthModal.jsx';
import { AdminPanel } from './components/AdminPanel.jsx';

export default function App() {
  const [matches, setMatches] = useState([]);
  const [activeMatchId, setActiveMatchId] = useState('demo');
  const [match, setMatch] = useState(null);
  const [scoreboard, setScoreboard] = useState(null);
  const [balls, setBalls] = useState([]);
  const [initialSeq, setInitialSeq] = useState(0);
  const [inningsSummaries, setInningsSummaries] = useState([]);
  const [chatMessages, setChatMessages] = useState([]);
  const [leaderboard, setLeaderboard] = useState([]);
  const [predictions, setPredictions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [usingOfflineCache, setUsingOfflineCache] = useState(false);

  const [user, setUser] = useState(() => getStoredUser());
  const [authOpen, setAuthOpen] = useState(false);

  const [mobileTab, setMobileTab] = useState('feed'); // feed | scorecard | predict | chat | ask
  const [primaryDesktopTab, setPrimaryDesktopTab] = useState('feed'); // feed | scorecard
  const [sideDesktopTab, setSideDesktopTab] = useState('predict'); // predict | chat | ask
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(min-width: 1024px)').matches : true
  );

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = (e) => setIsDesktop(e.matches);
    setIsDesktop(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const [lastFlash, setLastFlash] = useState(null);
  const [toast, setToast] = useState(null);
  const [alertsEnabled, setAlertsEnabled] = useState(() => {
    try {
      return localStorage.getItem('krikbuzz_alerts') === 'true';
    } catch {
      return false;
    }
  });

  const flashTimerRef = useRef(null);
  const toastTimerRef = useRef(null);

  const showToast = useCallback((message, variant = 'info') => {
    setToast({ message, variant });
    clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 4200);
  }, []);

  const triggerWicketNotification = useCallback(
    (ball) => {
      const title = `WICKET! ${ball.bowler} strikes`;
      const body = `${ball.batter} is out (${ball.dismissal || 'out'}) · ${ball.scoreboard?.runs ?? ''}/${ball.scoreboard?.wickets ?? ''} (${ball.overLabel})`;
      showToast(`${title} — ${body}`, 'wicket');

      if (alertsEnabled && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        try {
          if (navigator.serviceWorker?.controller) {
            navigator.serviceWorker.ready.then((reg) => {
              reg.showNotification(title, {
                body,
                icon: '/icon.svg',
                tag: `wicket-${ball.seq}`,
              });
            });
          } else {
            new Notification(title, { body, icon: '/icon.svg' });
          }
        } catch {
          // Notification API unavailable
        }
      }
    },
    [alertsEnabled, showToast]
  );

  const toggleAlerts = async () => {
    if (typeof Notification === 'undefined') {
      showToast('Browser notifications are not supported here. In-app wicket toasts stay active.');
      return;
    }
    if (alertsEnabled) {
      setAlertsEnabled(false);
      localStorage.setItem('krikbuzz_alerts', 'false');
      showToast('Wicket push notifications muted.');
      return;
    }
    if (Notification.permission === 'granted') {
      setAlertsEnabled(true);
      localStorage.setItem('krikbuzz_alerts', 'true');
      showToast('Wicket push notifications enabled!');
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm === 'granted') {
      setAlertsEnabled(true);
      localStorage.setItem('krikbuzz_alerts', 'true');
      showToast('Wicket push notifications enabled!');
    } else {
      showToast('Permission denied — you will still see in-app wicket alerts.');
    }
  };

  // Validate stored auth token on boot
  useEffect(() => {
    const token = getStoredToken();
    if (!token) return;
    api
      .me(token)
      .then((res) => {
        setUser(res.user);
        setAuth(token, res.user);
      })
      .catch((err) => {
        if (err.status === 401) {
          setUser(null);
          setAuth('', null);
        }
      });
  }, []);

  // Load match data + lobby
  const loadMatchData = useCallback(async (matchId) => {
    setLoading(true);
    setError('');
    try {
      const [matchesRes, matchRes, chatRes, lbRes] = await Promise.all([
        api.listMatches(),
        api.getMatch(matchId),
        api.getChat(matchId),
        api.getLeaderboard(matchId),
      ]);

      setMatches(matchesRes.matches || []);
      setMatch(matchRes.match);
      setScoreboard(matchRes.scoreboard);
      const recent = matchRes.recentBalls || [];
      setBalls(recent);
      setInitialSeq(matchRes.scoreboard?.lastSeq || recent[recent.length - 1]?.seq || 0);
      setInningsSummaries(matchRes.inningsSummaries || []);
      setChatMessages(chatRes.messages || []);
      setLeaderboard(lbRes.leaderboard || []);
      setUsingOfflineCache(false);

      saveOfflineSnapshot(matchId, {
        match: matchRes.match,
        scoreboard: matchRes.scoreboard,
        balls: recent,
        inningsSummaries: matchRes.inningsSummaries || [],
      });
    } catch (err) {
      const cached = loadOfflineSnapshot(matchId);
      if (cached) {
        setMatch(cached.match);
        setScoreboard(cached.scoreboard);
        setBalls(cached.balls || []);
        setInningsSummaries(cached.inningsSummaries || []);
        setUsingOfflineCache(true);
        setError('');
      } else {
        setError(err.message || 'Unable to load match data.');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadMatchData(activeMatchId);
  }, [activeMatchId, loadMatchData]);

  // Load user's predictions when signed in or match changes
  useEffect(() => {
    if (!user) {
      setPredictions([]);
      return;
    }
    api
      .getPredictions(activeMatchId)
      .then((res) => setPredictions(res.predictions || []))
      .catch(() => {});
  }, [activeMatchId, user]);

  // Persist offline snapshot whenever scoreboard updates
  useEffect(() => {
    if (match && scoreboard && !usingOfflineCache) {
      saveOfflineSnapshot(activeMatchId, {
        match,
        scoreboard,
        balls: balls.slice(-40),
        inningsSummaries,
      });
    }
  }, [activeMatchId, match, scoreboard, balls, inningsSummaries, usingOfflineCache]);

  const { status: wsStatus, lastSeq, replayedCount } = useMatchSocket(activeMatchId, initialSeq, {
    onBall: (ballEvt) => {
      setUsingOfflineCache(false);
      setBalls((prev) => {
        if (prev.some((b) => b.seq === ballEvt.seq)) return prev;
        const next = [...prev, ballEvt].slice(-120);
        return next;
      });
      if (ballEvt.scoreboard) {
        setScoreboard(ballEvt.scoreboard);
      }

      if (!ballEvt.isReplay) {
        if (ballEvt.wicket) {
          setLastFlash('wicket');
          triggerWicketNotification(ballEvt);
        } else if (ballEvt.runs === 6 && !ballEvt.extraType) {
          setLastFlash('six');
        } else if (ballEvt.runs === 4 && !ballEvt.extraType) {
          setLastFlash('four');
        } else {
          setLastFlash(null);
        }
        clearTimeout(flashTimerRef.current);
        flashTimerRef.current = setTimeout(() => setLastFlash(null), 1300);
      }
    },
    onCommentary: ({ seq, commentary }) => {
      setBalls((prev) => prev.map((b) => (b.seq === seq ? { ...b, commentary } : b)));
    },
    onChat: ({ message }) => {
      setChatMessages((prev) => {
        if (prev.some((m) => m.id === message.id)) return prev;
        return [...prev, message].slice(-100);
      });
    },
    onLeaderboard: ({ leaderboard: nextLb }) => {
      setLeaderboard(nextLb || []);
    },
    onPredictionScored: ({ innings, over, actualRuns, scored, leaderboard: nextLb }) => {
      setLeaderboard(nextLb || []);
      if (user) {
        const mine = scored.find((s) => s.userId === user.id);
        if (mine) {
          setPredictions((prev) =>
            prev.map((p) =>
              p.id === mine.id
                ? {
                    ...p,
                    scored: true,
                    actualRuns,
                    actualBucket: mine.actualBucket,
                    points: mine.points,
                    outcome: mine.outcome,
                  }
                : p
            )
          );
          showToast(
            `Inn ${innings} Ov ${over} scored (${actualRuns} runs): you earned +${mine.points} pts!`
          );
        }
      }
    },
    onInningsSummary: (sum) => {
      setInningsSummaries((prev) => {
        const filtered = prev.filter((x) => !(x.cycle === sum.cycle && x.innings === sum.innings));
        return [...filtered, sum];
      });
      showToast(`Innings ${sum.innings} AI summary ready with 3 highlights!`);
    },
    onMatchReset: ({ scoreboard: resetSb }) => {
      setScoreboard(resetSb);
      setInningsSummaries([]);
      showToast(`New live match cycle #${resetSb.cycle} started!`);
    },
    onSynced: ({ replayedCount: count, scoreboard: syncedSb }) => {
      if (syncedSb) {
        setScoreboard(syncedSb);
      } else if (count > 0) {
        api
          .getMatch(activeMatchId)
          .then((res) => {
            if (res.scoreboard) setScoreboard(res.scoreboard);
          })
          .catch(() => {});
      }
      if (count > 0) {
        showToast(`Caught up ${count} missed ball${count === 1 ? '' : 's'}!`);
      }
    },
  });

  const handleAuthenticated = (token, authedUser) => {
    setAuth(token, authedUser);
    setUser(authedUser);
    showToast(`Welcome, ${authedUser.name}!`);
  };

  const handleLogout = () => {
    setAuth('', null);
    setUser(null);
    setPredictions([]);
    showToast('Signed out.');
  };

  const statusLabel =
    wsStatus === 'live'
      ? 'LIVE'
      : wsStatus === 'syncing'
      ? 'SYNCING'
      : wsStatus === 'reconnecting'
      ? 'RECONNECTING'
      : wsStatus === 'offline'
      ? 'OFFLINE'
      : 'CONNECTING';

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              <Radio size={17} />
            </span>
            <span>
              Krikbuzz <span className="brand-sub">Live</span>
            </span>
          </div>

          <div className="topbar-actions">
            <span
              className={`status-pill ${wsStatus}`}
              title={`WebSocket status: ${statusLabel} · Last seq #${lastSeq}${replayedCount ? ` (${replayedCount} replayed)` : ''}`}
              role="status"
            >
              <span className="pulse-dot" aria-hidden="true" />
              {statusLabel}
            </span>

            <button
              type="button"
              className={`icon-btn ${alertsEnabled ? 'active' : ''}`}
              onClick={toggleAlerts}
              aria-label={alertsEnabled ? 'Disable wicket push notifications' : 'Enable wicket push notifications'}
              title="Wicket Push Notifications"
            >
              {alertsEnabled ? <Bell size={15} aria-hidden="true" /> : <BellOff size={15} aria-hidden="true" />}
            </button>

            {user ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span className="badge-pill" title={`${user.email} (${user.role})`}>
                  {user.name}
                  {user.role === 'admin' ? ' · ADMIN' : ''}
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={handleLogout}
                  aria-label="Sign out"
                  title="Sign out"
                >
                  <LogOut size={15} aria-hidden="true" />
                </button>
              </div>
            ) : (
              <button type="button" className="icon-btn" onClick={() => setAuthOpen(true)}>
                <User size={15} aria-hidden="true" />
                Sign In
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="main-container">
        {usingOfflineCache && (
          <div className="banner offline" role="alert">
            <WifiOff size={16} aria-hidden="true" />
            <span>
              Offline mode — showing your last cached scorecard. Live updates will catch up automatically when you reconnect.
            </span>
          </div>
        )}

        {error && (
          <div className="banner error" role="alert">
            <span>{error}</span>
            <button type="button" className="ghost-btn" onClick={() => loadMatchData(activeMatchId)}>
              Retry
            </button>
          </div>
        )}

        {matches.length > 1 && (
          <div className="match-strip" role="tablist" aria-label="Select match">
            {matches.map((m) => (
              <button
                key={m.id}
                type="button"
                role="tab"
                aria-selected={m.id === activeMatchId}
                className={`match-chip ${m.id === activeMatchId ? 'active' : ''}`}
                onClick={() => setActiveMatchId(m.id)}
              >
                <span
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: 999,
                    background: m.id === 'demo' || m.scoreboard?.status === 'live' ? '#f43f5e' : '#64748b',
                  }}
                  aria-hidden="true"
                />
                <span>
                  {m.teamA} vs {m.teamB}
                </span>
                {m.scoreboard && (
                  <span className="tabular muted">
                    {m.scoreboard.runs}/{m.scoreboard.wickets}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}

        <Scoreboard match={match} scoreboard={scoreboard} lastFlash={lastFlash} lastSeq={lastSeq} />

        <AdminPanel
          matchId={activeMatchId}
          user={user}
          onError={(msg) => showToast(msg, 'wicket')}
        />

        <div className="workspace-grid">
          {/* Primary Column (Feed / Scorecard) */}
          {(isDesktop || mobileTab === 'feed' || mobileTab === 'scorecard') && (
            <div>
              {isDesktop && (
                <div className="primary-col-tabs" style={{ display: 'flex' }} role="tablist" aria-label="Match view">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={primaryDesktopTab === 'feed'}
                    className={`tab-btn ${primaryDesktopTab === 'feed' ? 'active' : ''}`}
                    onClick={() => setPrimaryDesktopTab('feed')}
                  >
                    <Activity size={15} aria-hidden="true" />
                    Live Feed
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={primaryDesktopTab === 'scorecard'}
                    className={`tab-btn ${primaryDesktopTab === 'scorecard' ? 'active' : ''}`}
                    onClick={() => setPrimaryDesktopTab('scorecard')}
                  >
                    <ClipboardList size={15} aria-hidden="true" />
                    Full Scorecard
                  </button>
                </div>
              )}

              {(isDesktop ? primaryDesktopTab : mobileTab) === 'feed' ? (
                <BallFeed balls={balls} inningsSummaries={inningsSummaries} loading={loading} />
              ) : (
                <ScorecardView scoreboard={scoreboard} />
              )}
            </div>
          )}

          {/* Secondary Column (Predictions / Fan Chat / Ask the Match) */}
          {(isDesktop || mobileTab === 'predict' || mobileTab === 'chat' || mobileTab === 'ask') && (
            <div>
              {isDesktop && (
                <div className="desktop-side-tabs" style={{ display: 'flex' }} role="tablist" aria-label="Interactive match panel">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={sideDesktopTab === 'predict'}
                    className={`tab-btn ${sideDesktopTab === 'predict' ? 'active' : ''}`}
                    onClick={() => setSideDesktopTab('predict')}
                  >
                    <Target size={15} aria-hidden="true" />
                    Predict
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={sideDesktopTab === 'chat'}
                    className={`tab-btn ${sideDesktopTab === 'chat' ? 'active' : ''}`}
                    onClick={() => setSideDesktopTab('chat')}
                  >
                    <MessageSquare size={15} aria-hidden="true" />
                    Chat
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={sideDesktopTab === 'ask'}
                    className={`tab-btn ${sideDesktopTab === 'ask' ? 'active' : ''}`}
                    onClick={() => setSideDesktopTab('ask')}
                  >
                    <Bot size={15} aria-hidden="true" />
                    Ask AI
                  </button>
                </div>
              )}

              {(isDesktop ? sideDesktopTab : mobileTab) === 'predict' && (
                <Predictions
                  matchId={activeMatchId}
                  scoreboard={scoreboard}
                  user={user}
                  predictions={predictions}
                  leaderboard={leaderboard}
                  onPredictionCreated={(p) => setPredictions((prev) => [p, ...prev])}
                  onRequireAuth={() => setAuthOpen(true)}
                />
              )}

              {(isDesktop ? sideDesktopTab : mobileTab) === 'chat' && (
                <FanChat
                  matchId={activeMatchId}
                  user={user}
                  messages={chatMessages}
                  onRequireAuth={() => setAuthOpen(true)}
                  onMessageSent={(msg) =>
                    setChatMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]))
                  }
                />
              )}

              {(isDesktop ? sideDesktopTab : mobileTab) === 'ask' && (
                <AskMatch matchId={activeMatchId} />
              )}
            </div>
          )}
        </div>
      </main>

      {/* Mobile Bottom Navigation */}
      <nav className="mobile-nav" aria-label="Primary navigation">
        {[
          { id: 'feed', label: 'Live', Icon: Activity },
          { id: 'scorecard', label: 'Card', Icon: ClipboardList },
          { id: 'predict', label: 'Predict', Icon: Target },
          { id: 'chat', label: 'Chat', Icon: MessageSquare },
          { id: 'ask', label: 'Ask AI', Icon: Bot },
        ].map(({ id, label, Icon }) => (
          <button
            key={id}
            type="button"
            className={`nav-item ${mobileTab === id ? 'active' : ''}`}
            aria-current={mobileTab === id ? 'page' : undefined}
            onClick={() => setMobileTab(id)}
          >
            <Icon size={18} aria-hidden="true" />
            <span>{label}</span>
          </button>
        ))}
      </nav>

      <AuthModal
        open={authOpen}
        onClose={() => setAuthOpen(false)}
        onAuthenticated={handleAuthenticated}
      />

      {toast && (
        <div className={`toast ${toast.variant}`} role="status" aria-live="assertive">
          {toast.message}
        </div>
      )}
    </div>
  );
}
