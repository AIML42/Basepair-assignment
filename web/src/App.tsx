import { Link, NavLink, Route, Routes } from 'react-router-dom';
import { useLiveUpdates } from './lib/live';
import { NewPipelinePage } from './pages/NewPipelinePage';
import { PipelineDetailPage } from './pages/PipelineDetailPage';
import { PipelinesPage } from './pages/PipelinesPage';
import { RunPage } from './pages/RunPage';

export function App() {
  const live = useLiveUpdates();
  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-inner">
          <Link to="/" className="brand">
            <svg width="22" height="22" viewBox="0 0 32 32" aria-hidden>
              <rect width="32" height="32" rx="8" fill="var(--accent)" />
              <circle cx="9" cy="16" r="3.5" fill="#fff" />
              <circle cx="23" cy="9" r="3.5" fill="#fff" />
              <circle cx="23" cy="23" r="3.5" fill="#fff" />
              <path d="M12 15l8-5M12 17l8 5" stroke="#fff" strokeWidth="2" />
            </svg>
            Pipelines
          </Link>
          <nav className="nav">
            <NavLink to="/" end>
              All pipelines
            </NavLink>
            <NavLink to="/pipelines/new">New pipeline</NavLink>
          </nav>
          <span className={`live live-${live}`} title="Real-time updates via Server-Sent Events">
            <span className="live-dot" />
            {live === 'live' ? 'Live' : live === 'connecting' ? 'Connecting…' : 'Reconnecting…'}
          </span>
        </div>
      </header>
      <main className="main">
        <Routes>
          <Route path="/" element={<PipelinesPage />} />
          <Route path="/pipelines/new" element={<NewPipelinePage />} />
          <Route path="/pipelines/:id" element={<PipelineDetailPage />} />
          <Route path="/runs/:id" element={<RunPage />} />
          <Route
            path="*"
            element={
              <div className="empty">
                <h2>Page not found</h2>
                <Link to="/">Back to pipelines</Link>
              </div>
            }
          />
        </Routes>
      </main>
    </div>
  );
}
