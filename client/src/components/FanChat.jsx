import React, { useEffect, useRef, useState } from 'react';
import { MessageSquare, Send, ShieldAlert } from 'lucide-react';
import { api } from '../api.js';

function formatTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function FanChat({ matchId, user, messages, onRequireAuth, onMessageSent }) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  const endRef = useRef(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [messages.length]);

  async function handleSubmit(e) {
    e.preventDefault();
    if (!user) {
      onRequireAuth();
      return;
    }
    const trimmed = text.trim();
    if (!trimmed || sending) return;

    setSending(true);
    setError(null);
    try {
      const res = await api.sendChat(matchId, trimmed);
      setText('');
      onMessageSent?.(res.message);
    } catch (err) {
      if (err.status === 422) {
        setError({ type: 'moderation', text: err.message });
      } else if (err.status === 429) {
        setError({ type: 'rate', text: err.message });
      } else {
        setError({ type: 'generic', text: err.message });
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="card">
      <div className="card-header">
        <h3 className="card-title">
          <MessageSquare size={17} color="#38bdf8" aria-hidden="true" />
          Fan Chat
        </h3>
        <span className="muted small">AI moderated · 5 / 10s</span>
      </div>

      <div className="chat-messages" role="log" aria-live="polite" aria-label="Fan chat messages">
        {messages.length === 0 ? (
          <div className="empty-state">
            No messages yet. Start the stadium roar!
          </div>
        ) : (
          messages.map((m) => (
            <div key={m.id} className="chat-item">
              <div className="chat-item-head">
                <span className="chat-author">
                  {m.userName}
                  {m.userRole === 'admin' && <span className="role-tag">Admin</span>}
                </span>
                <span className="muted tabular" style={{ fontSize: '0.68rem' }}>
                  {formatTime(m.createdAt)}
                </span>
              </div>
              <div className="chat-text">{m.text}</div>
            </div>
          ))
        )}
        <div ref={endRef} />
      </div>

      {error && (
        <div className="banner error" style={{ marginBottom: 9 }} role="alert">
          <ShieldAlert size={15} aria-hidden="true" style={{ flexShrink: 0 }} />
          <span>
            {error.type === 'moderation' ? 'Blocked (422): ' : error.type === 'rate' ? 'Slow down (429): ' : ''}
            {error.text}
          </span>
        </div>
      )}

      <form onSubmit={handleSubmit} className="input-row">
        <label htmlFor="fan-chat-input" className="sr-only">
          Chat message
        </label>
        <input
          id="fan-chat-input"
          className="text-input"
          type="text"
          maxLength={300}
          placeholder={user ? 'Cheer, react, banter (keep it respectful)...' : 'Sign in to join fan chat...'}
          value={text}
          onChange={(e) => setText(e.target.value)}
          disabled={sending}
        />
        <button type="submit" className="primary-btn" disabled={sending || (user && !text.trim())} aria-label="Send message">
          <Send size={15} aria-hidden="true" />
        </button>
      </form>
    </div>
  );
}
