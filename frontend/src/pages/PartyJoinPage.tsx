import { FormEvent, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { ApiError, apiFetch } from '../api';
import { AuthUser, useAuth } from '../auth/AuthContext';
import './pages.css';

const prefixes = ['Disco', 'Popcorn', 'Bass', 'Retro', 'Kino', 'Glitzer', 'Tanz', 'Neon', 'Tonband', 'Film', 'Groove'];
const animals = ['Dachs', 'Biber', 'Krake', 'Otter', 'Panda', 'Fuchs', 'Lama', 'Igel', 'Pinguin', 'Koala', 'Kakadu'];

function randomName() {
  const pick = (items: string[]) => items[Math.floor(Math.random() * items.length)];
  return `${pick(prefixes)}-${pick(animals)}`;
}

function partyError(error: unknown) {
  if (error instanceof ApiError) {
    const body = error.body as { error?: string } | null;
    if (body?.error) return body.error;
  }
  return 'Verbindung zur Party fehlgeschlagen. Versuch es noch einmal.';
}

export function PartyJoinPage() {
  const { auth, startGuest } = useAuth();
  const { search, hash } = useLocation();
  const navigate = useNavigate();
  const invite = hash.slice(1) || new URLSearchParams(search).get('code');
  const [code, setCode] = useState(invite ?? '');
  const [name, setName] = useState(randomName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const account = auth && !auth.user.guestTableId ? auth : null;

  async function join(asAccount: boolean) {
    setBusy(true);
    setError('');
    try {
      if (asAccount && account) {
        const result = await apiFetch<{ tableId: string }>('/party/join/account', {
          method: 'POST', token: account.accessToken, body: { code: code.trim() },
        });
        navigate(`/party/room/${result.tableId}`, { replace: true });
      } else {
        const guest = await apiFetch<{ tableId: string; accessToken: string; user: AuthUser }>('/party/join', {
          method: 'POST', body: { code: code.trim(), name },
        });
        startGuest(guest);
        navigate(`/party/room/${guest.tableId}`, { replace: true });
      }
    } catch (failure) {
      setError(partyError(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="app-shell">
      <form className="sh-card" onSubmit={(event) => { event.preventDefault(); void join(false); }}>
        <h1>Party beitreten</h1>
        {auth?.user.guestTableId && (
          <p><Link to={`/party/room/${auth.user.guestTableId}`}>Zu meiner laufenden Party</Link></p>
        )}
        {(!invite || error) && (
          <p><label>Partycode <input value={code} onChange={(event) => setCode(event.target.value)} required /></label></p>
        )}
        <p><label>Dein Spielername <input value={name} onChange={(event) => setName(event.target.value)} maxLength={24} required /></label></p>
        <p><button className="admin-btn-sm" type="button" onClick={() => setName(randomName())}>Namen würfeln</button></p>
        {error && <p className="sh-error" role="alert">{error}</p>}
        <button className="sh-submit" type="submit" disabled={busy || !code.trim()}>Als Gast mitspielen</button>
        {account ? (
          <p><button className="admin-btn-sm" type="button" disabled={busy || !code.trim()} onClick={() => void join(true)}>
            Als {account.user.username} mitspielen
          </button></p>
        ) : (
          <p><Link to="/login" state={{ next: `/party#${encodeURIComponent(code.trim())}` }}>Mit meinem Konto anmelden</Link></p>
        )}
      </form>
    </div>
  );
}

interface PartyRoom {
  state: string;
  latestGameId: string | null;
  seats: { userId: string; username: string; isGuest: boolean }[];
}

export function PartyRoomPage() {
  const { auth, updateUser, endGuest } = useAuth();
  const { tableId } = useParams();
  const navigate = useNavigate();
  const [room, setRoom] = useState<PartyRoom | null>(null);
  const [error, setError] = useState('');
  const [nameError, setNameError] = useState('');
  const [newName, setNewName] = useState(auth?.user.username ?? '');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!auth || !tableId) return;
    let active = true;
    let timer: number | undefined;
    const token = auth.accessToken;
    async function refresh() {
      try {
        const table = await apiFetch<PartyRoom>(`/tables/${tableId}`, { token });
        if (!active) return;
        if (table.state === 'running' && table.latestGameId) {
          navigate(`/spiel/${table.latestGameId}`, { replace: true });
          return;
        }
        setRoom(table);
        setError('');
      } catch (failure) {
        if (!active) return;
        if (failure instanceof ApiError && [401, 403, 404].includes(failure.status)) {
          setError('Diese Party ist nicht mehr verfügbar.');
          return;
        }
        setError(partyError(failure));
      }
      timer = window.setTimeout(refresh, 2000);
    }
    void refresh();
    return () => { active = false; window.clearTimeout(timer); };
  }, [auth, navigate, tableId]);

  async function changeName(event: FormEvent) {
    event.preventDefault();
    if (!auth) return;
    setBusy(true);
    setNameError('');
    try {
      const { username } = await apiFetch<{ username: string }>('/party/name', {
        method: 'PATCH', token: auth.accessToken, body: { name: newName },
      });
      updateUser({ username });
      setNewName(username);
    } catch (failure) {
      setNameError(partyError(failure));
    } finally {
      setBusy(false);
    }
  }

  async function leave() {
    if (!auth) return;
    setBusy(true);
    try {
      await apiFetch(`/tables/${tableId}/leave`, { method: 'POST', token: auth.accessToken });
      if (auth.user.guestTableId) endGuest();
      navigate('/party', { replace: true });
    } catch (failure) {
      setNameError(partyError(failure));
      setBusy(false);
    }
  }

  return (
    <div className="app-shell">
      <section className="sh-card">
        <h1>Partytisch</h1>
        {error && <p className="sh-error" role="alert">{error}</p>}
        {auth && !error && <>
          <p>Warte, bis der Host die Partie startet.</p>
          <ul>{room?.seats.map((seat) => <li key={seat.userId}>{seat.username}{seat.isGuest ? ' · Gast' : ''}</li>)}</ul>
          {auth.user.guestTableId && room?.state === 'open' && (
            <form onSubmit={changeName}>
              <p><label>Dein Spielername <input value={newName} onChange={(event) => setNewName(event.target.value)} maxLength={24} required /></label></p>
              <button type="button" className="admin-btn-sm" onClick={() => setNewName(randomName())}>Namen würfeln</button>{' '}
              <button className="admin-btn-sm" disabled={busy || newName === auth.user.username}>Namen speichern</button>
            </form>
          )}
          {nameError && <p className="sh-error" role="alert">{nameError}</p>}
          <p><button className="admin-btn-sm" disabled={busy} onClick={() => void leave()}>Tisch verlassen</button></p>
        </>}
        {(!auth || error) && <Link to="/party" onClick={endGuest}>Zurück zum Party-Beitritt</Link>}
      </section>
    </div>
  );
}
