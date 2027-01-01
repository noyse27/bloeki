import { useState } from 'react';
import { apiFetch } from '../api';
import type { GameState } from './types';

export function Tiebreak({ state, userId, token }: { state: GameState; userId?: string; token?: string }) {
  const [year, setYear] = useState('');
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState(false);
  const round = state.currentRound;
  const ids = round?.finalists ?? state.finalists;
  if (!ids || state.status === 'finished') return null;
  const names = state.players.filter(p => ids.includes(p.userId)).map(p => p.username);
  const eligible = userId && ids.includes(userId);
  const submitted = locked || (userId && round?.submittedUserIds.includes(userId));
  return (
    <section style={{ textAlign: 'center', padding: 12, background: '#231841', color: 'white', borderRadius: 16, position: 'relative', zIndex: 5 }}>
      <strong>Stechen · {names.join(' / ')}</strong>
      <div>In welchem Jahr erschien der Film? Die kleinste Abweichung gewinnt. Bei Gleichstand zählt die schnellste Antwort.</div>
      {userId && !eligible && <div>Du schaust bei dieser Stichfrage zu.</div>}
      {eligible && token && round?.finalists && (round.status === 'playing' || round.status === 'guessing') && (
        submitted ? <strong>Antwort eingeloggt</strong> :
        <form onSubmit={async event => {
          event.preventDefault();
          if (locked || state.pausedAt || year.length !== 4) return;
          setLocked(true);
          setError(false);
          try {
            await apiFetch(`/games/${state.gameId}/rounds/${round.roundId}/guess`, {
              token, method: 'POST', body: { type: 'year', value: Number(year), confirmed: true },
            });
          } catch { setLocked(false); setError(true); }
        }}>
          <input aria-label="Erscheinungsjahr" placeholder="JJJJ" inputMode="numeric" pattern="[1-9][0-9]{3}" required
            style={{ fontSize: 24, width: '6ch', textAlign: 'center' }} maxLength={4} value={year}
            onChange={event => setYear(event.target.value.replace(/\D/g, ''))} />
          <button className="sh-submit" disabled={!!state.pausedAt || year.length !== 4}>Einloggen</button>
          {error && <div role="alert">Antwort konnte nicht gespeichert werden.</div>}
        </form>
      )}
    </section>
  );
}
