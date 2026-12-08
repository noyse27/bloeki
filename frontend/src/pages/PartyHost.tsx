import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { DisplayPage } from './DisplayPage';

export interface HostParty {
  tableId: string;
  code: string;
  token: string;
  state: 'open' | 'running' | 'finished' | 'closed';
  seats: { userId: string; username: string; isGuest: boolean }[];
  canStartRound: boolean;
  maxPlayers: number;
}

export type PartyAction = 'create' | 'start' | 'round' | 'rematch' | 'end';

export function PartyHost({ party, displayToken, act, error, busy }: {
  party: HostParty;
  displayToken: string | null;
  act: (action: PartyAction) => void;
  error: string | null;
  busy: boolean;
}) {
  const [qr, setQr] = useState('');
  const [confirmEnd, setConfirmEnd] = useState(false);
  const url = `${window.location.origin}/party#${party.token}`;
  useEffect(() => {
    let active = true;
    QRCode.toDataURL(url, { width: 320, margin: 3 })
      .then((image) => { if (active) setQr(image); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [url]);

  if (party.state === 'open') {
    return (
      <div className="app-shell">
        <section className="sh-card" style={{ maxWidth: 650, textAlign: 'center' }}>
          <h1>Partytisch</h1>
          {qr && <img src={qr} alt="QR-Code zum Mitspielen" width={320} height={320} style={{ maxWidth: '100%', height: 'auto' }} />}
          <p>{window.location.host}/party · Code <strong>{party.code}</strong></p>
          <h2>{party.seats.length} / {party.maxPlayers} Spieler</h2>
          <ul style={{ listStyle: 'none', padding: 0 }}>
            {party.seats.map((seat) => <li key={seat.userId}>{seat.username}{seat.isGuest ? ' · Gast' : ''}</li>)}
          </ul>
          {error && <p className="sh-error" role="alert">{error}</p>}
          <button autoFocus className="sh-submit" disabled={busy || party.seats.length < 2} onClick={() => act('start')}>Partie starten</button>
          <p><button className="admin-btn-sm" disabled={busy} onClick={() => act('end')}>Party schließen</button></p>
        </section>
      </div>
    );
  }

  return (
    <>
      {displayToken && <DisplayPage displayToken={displayToken} />}
      <div style={{ position: 'fixed', bottom: 12, right: 12, zIndex: 30000, display: 'flex', flexWrap: 'wrap', gap: 8 }} aria-label="Party-Steuerung">
        {error && <span className="sh-error" role="alert">{error}</span>}
        {party.state === 'running' && (
          <button className="admin-btn-sm" disabled={busy || !party.canStartRound} onClick={() => act('round')}>Runde starten</button>
        )}
        {party.state === 'finished' && (
          <button className="admin-btn-sm" disabled={busy} onClick={() => act('rematch')}>Neue Partie</button>
        )}
        {confirmEnd ? <>
          <button className="admin-btn-sm" disabled={busy} onClick={() => act('end')}>Party jetzt beenden</button>
          <button className="admin-btn-sm" disabled={busy} onClick={() => setConfirmEnd(false)}>Weiterspielen</button>
        </> : (
          <button className="admin-btn-sm" disabled={busy} onClick={() => setConfirmEnd(true)}>Party beenden</button>
        )}
      </div>
    </>
  );
}
