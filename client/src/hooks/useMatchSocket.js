import { useEffect, useRef, useState } from 'react';

function getWsUrl(matchId, since) {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws?matchId=${encodeURIComponent(matchId)}&since=${encodeURIComponent(since)}`;
}

/**
 * Resilient WebSocket hook that tracks `lastSeq` and automatically replays missed balls
 * upon reconnect without losing or duplicating a delivery.
 */
export function useMatchSocket(matchId, initialSince = 0, handlers = {}) {
  const [status, setStatus] = useState('connecting'); // connecting | syncing | live | reconnecting | offline
  const [lastSeq, setLastSeq] = useState(initialSince);
  const [replayedCount, setReplayedCount] = useState(0);

  const lastSeqRef = useRef(initialSince);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    lastSeqRef.current = initialSince;
    setLastSeq(initialSince);
  }, [matchId, initialSince]);

  useEffect(() => {
    if (!matchId) return undefined;

    let cancelled = false;
    let ws = null;
    let reconnectTimer = null;
    let pingTimer = null;
    let attempt = 0;

    function connect() {
      if (cancelled) return;
      if (!navigator.onLine) {
        setStatus('offline');
        return;
      }

      setStatus(attempt === 0 ? 'connecting' : 'reconnecting');
      const since = lastSeqRef.current || 0;
      ws = new WebSocket(getWsUrl(matchId, since));

      ws.onopen = () => {
        if (cancelled) return;
        attempt = 0;
        setStatus('syncing');
        pingTimer = setInterval(() => {
          if (ws?.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 25000);
      };

      ws.onmessage = (event) => {
        if (cancelled) return;
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        if (msg.type === 'ball') {
          if (typeof msg.seq === 'number') {
            if (msg.seq <= lastSeqRef.current) return; // deduplicate
            lastSeqRef.current = msg.seq;
            setLastSeq(msg.seq);
          }
          handlersRef.current.onBall?.(msg);
        } else if (msg.type === 'synced') {
          if (typeof msg.lastSeq === 'number' && msg.lastSeq > lastSeqRef.current) {
            lastSeqRef.current = msg.lastSeq;
            setLastSeq(msg.lastSeq);
          }
          setReplayedCount(msg.replayedCount || 0);
          setStatus('live');
          handlersRef.current.onSynced?.(msg);
        } else if (msg.type === 'commentary') {
          handlersRef.current.onCommentary?.(msg);
        } else if (msg.type === 'chat') {
          handlersRef.current.onChat?.(msg);
        } else if (msg.type === 'leaderboard') {
          handlersRef.current.onLeaderboard?.(msg);
        } else if (msg.type === 'prediction_scored') {
          handlersRef.current.onPredictionScored?.(msg);
        } else if (msg.type === 'innings_summary') {
          handlersRef.current.onInningsSummary?.(msg);
        } else if (msg.type === 'match_reset') {
          handlersRef.current.onMatchReset?.(msg);
        }
      };

      ws.onclose = () => {
        clearInterval(pingTimer);
        if (cancelled) return;
        if (!navigator.onLine) {
          setStatus('offline');
          return;
        }
        attempt += 1;
        setStatus('reconnecting');
        const delay = Math.min(8000, 600 * Math.pow(1.6, attempt));
        reconnectTimer = setTimeout(connect, delay);
      };

      ws.onerror = () => {
        ws?.close();
      };
    }

    const handleOnline = () => {
      if (!cancelled) {
        attempt = 1;
        clearTimeout(reconnectTimer);
        connect();
      }
    };
    const handleOffline = () => {
      if (!cancelled) {
        clearTimeout(reconnectTimer);
        setStatus('offline');
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    connect();

    return () => {
      cancelled = true;
      clearTimeout(reconnectTimer);
      clearInterval(pingTimer);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      ws?.close();
    };
  }, [matchId]);

  return { status, lastSeq, replayedCount };
}
