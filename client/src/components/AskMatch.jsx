import React, { useRef, useState } from 'react';
import { Bot, Mic, MicOff, Send, ShieldCheck, AlertTriangle } from 'lucide-react';
import { api } from '../api.js';

const QUICK_PROMPTS = [
  'Who is the top scorer?',
  'Who is the best bowler?',
  'What is the current run rate?',
  'How many sixes and fours?',
  'What happened on the last ball?',
  'What is the weather forecast?',
];

export function AskMatch({ matchId }) {
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [listening, setListening] = useState(false);
  const [history, setHistory] = useState([]);
  const [error, setError] = useState('');
  const recognitionRef = useRef(null);

  const SpeechRecognition =
    typeof window !== 'undefined'
      ? window.SpeechRecognition || window.webkitSpeechRecognition
      : null;

  async function askQuestion(rawQ) {
    const q = String(rawQ || '').trim();
    if (!q || loading) return;

    setLoading(true);
    setError('');
    try {
      const res = await api.askMatch(matchId, q);
      setHistory((prev) => [
        ...prev,
        {
          id: `${Date.now()}-${Math.random()}`,
          question: q,
          answer: res.answer,
          refused: Boolean(res.refused),
          grounded: Boolean(res.grounded),
          sources: res.sources || [],
          engine: res.engine || 'grounded',
        },
      ]);
      setQuestion('');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  function handleVoiceToggle() {
    if (!SpeechRecognition) {
      setError('Voice input is not supported in this browser. Try Chrome or Edge.');
      return;
    }

    if (listening) {
      recognitionRef.current?.stop();
      setListening(false);
      return;
    }

    setError('');
    const recognition = new SpeechRecognition();
    recognition.lang = 'en-IN';
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => setListening(true);
    recognition.onend = () => setListening(false);
    recognition.onerror = () => {
      setListening(false);
      setError('Could not capture voice. Please check microphone permissions.');
    };
    recognition.onresult = (event) => {
      const transcript = event.results?.[0]?.[0]?.transcript || '';
      if (transcript) {
        setQuestion(transcript);
        void askQuestion(transcript);
      }
    };

    recognitionRef.current = recognition;
    recognition.start();
  }

  return (
    <div className="card">
      <div className="card-header">
        <h3 className="card-title">
          <Bot size={17} color="#10b981" aria-hidden="true" />
          Ask the Match
        </h3>
        <span className="badge-pill" title="Every number is verified against stored ball records">
          <ShieldCheck size={11} aria-hidden="true" />
          Grounded AI
        </span>
      </div>

      <div className="muted small" style={{ marginBottom: 9 }}>
        Answers strictly from stored ball-by-ball records — refuses anything outside the data.
      </div>

      <div className="chip-row" aria-label="Suggested match questions">
        {QUICK_PROMPTS.map((prompt) => (
          <button
            key={prompt}
            type="button"
            className="prompt-chip"
            onClick={() => askQuestion(prompt)}
            disabled={loading}
          >
            {prompt}
          </button>
        ))}
      </div>

      <div className="qa-list" role="log" aria-live="polite" aria-label="Ask the match conversation">
        {history.length === 0 ? (
          <div className="empty-state">
            Ask a question or tap the mic button to use voice Q&amp;A.
          </div>
        ) : (
          history.map((item) => (
            <div key={item.id} className="qa-item">
              <div className="qa-q">{item.question}</div>
              <div className={`qa-a ${item.refused ? 'refused' : ''}`}>
                {item.answer}
                <div className="qa-meta">
                  {item.refused ? (
                    <AlertTriangle size={11} color="#f59e0b" aria-hidden="true" />
                  ) : (
                    <ShieldCheck size={11} color="#10b981" aria-hidden="true" />
                  )}
                  <span>
                    {item.refused ? 'Safely refused (out of data scope)' : 'Verified against stored data'}
                  </span>
                </div>
              </div>
            </div>
          ))
        )}
        {loading && <div className="skeleton" style={{ height: 42, width: '80%' }} />}
      </div>

      {error && (
        <div className="banner error" style={{ marginBottom: 8 }} role="alert">
          {error}
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void askQuestion(question);
        }}
        className="input-row"
      >
        <label htmlFor="ask-match-input" className="sr-only">
          Ask a question about the match
        </label>
        <input
          id="ask-match-input"
          className="text-input"
          type="text"
          maxLength={300}
          placeholder={listening ? 'Listening...' : 'Ask about scorers, wickets, run rate...'}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          disabled={loading}
        />
        <button
          type="button"
          className={`icon-btn mic-btn ${listening ? 'listening' : ''}`}
          onClick={handleVoiceToggle}
          title={listening ? 'Stop listening' : 'Voice Ask the Match'}
          aria-label={listening ? 'Stop voice input' : 'Start voice input'}
        >
          {listening ? <MicOff size={16} aria-hidden="true" /> : <Mic size={16} aria-hidden="true" />}
        </button>
        <button
          type="submit"
          className="primary-btn"
          disabled={loading || !question.trim()}
          aria-label="Ask question"
        >
          <Send size={15} aria-hidden="true" />
        </button>
      </form>
    </div>
  );
}
