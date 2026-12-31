import { randomBytes, randomUUID } from 'node:crypto';
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { PoolClient } from 'pg';
import { pool } from '../db/pool';
import { AuthenticatedRequest, JWT_SECRET, requireAuth, requirePlayer } from '../middleware/auth';
import { authLimiter } from '../middleware/rateLimit';
import { broadcastTable } from '../realtime/broadcast';
import { issueDisplayToken } from '../services/displayToken';
import { RoundEngineError } from '../services/errors';
import { loadHostDeviceForApp } from '../services/hostDevices';
import { finishPlayback, pauseParty } from '../services/partyClock';
import { startPartyRound } from '../services/roundEngine';
import { touchTableActivity } from '../services/tableActivity';
import { loadTableDetail } from '../services/tableQueries';
import { startTableGame } from '../services/tableStart';

export const partyRouter = Router();

class PartyError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

const uuidPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

function playerName(value: unknown): string {
  const name = typeof value === 'string' ? value.normalize('NFKC').trim().replace(/ +/g, ' ') : '';
  if (!/^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} _.-]{1,23}$/u.test(name)) {
    throw new PartyError(400, 'Wähle einen Namen mit 2 bis 24 Zeichen.');
  }
  return name;
}

async function joinParty(code: unknown, accountId: string | null, name: unknown) {
  if (typeof code !== 'string' || !/^(?:[\da-f]{8}|[\da-f]{48})$/i.test(code)) {
    throw new PartyError(400, 'Ungültiger Partycode.');
  }
  const username = accountId ? null : playerName(name);
  return transaction(async (client) => {
    const { rows: [table] } = await client.query(
      `SELECT id, state, max_players FROM game_table
       WHERE party_token IS NOT NULL AND (party_token = $1 OR join_code = $2) FOR UPDATE`,
      [code.toLowerCase(), code.toUpperCase()],
    );
    if (!table || table.state === 'closed') throw new PartyError(404, 'Diese Party ist nicht mehr verfügbar.');

    if (accountId) {
      const { rowCount } = await client.query(
        'SELECT 1 FROM table_seat WHERE table_id = $1 AND user_id = $2 AND left_at IS NULL',
        [table.id, accountId],
      );
      if (rowCount) return { tableId: table.id as string };
    }
    if (table.state !== 'open') throw new PartyError(409, 'Die Partie läuft bereits. Warte auf die nächste Partie.');
    const { rows: [seats] } = await client.query(
      'SELECT count(*)::int AS count FROM table_seat WHERE table_id = $1 AND left_at IS NULL',
      [table.id],
    );
    if (seats.count >= table.max_players) throw new PartyError(409, 'Dieser Partytisch ist voll.');

    const userId = accountId ?? randomUUID();
    if (username) {
      await client.query(
        `INSERT INTO app_user (id, username, email, password_hash, guest_table_id)
         VALUES ($1, $2, $3, 'guest', $4)`,
        [userId, username, `${userId}@guest.invalid`, table.id],
      );
    }
    await client.query(
      "INSERT INTO table_seat (table_id, user_id, seat_type, ready) VALUES ($1, $2, 'player', TRUE)",
      [table.id, userId],
    );
    return {
      tableId: table.id as string,
      ...(username ? {
        accessToken: jwt.sign({ kind: 'party_guest', sub: userId, tableId: table.id }, JWT_SECRET, { expiresIn: '12h' }),
        user: { id: userId, username, role: 'user', guestTableId: table.id, canCreateInvites: false, mustChangePassword: false, isSuperAdmin: false },
      } : {}),
    };
  });
}

partyRouter.post('/party/join', authLimiter, async (req, res) => {
  const result = await joinParty(req.body?.code, null, req.body?.name);
  await touchTableActivity(result.tableId);
  await broadcastTable(result.tableId);
  res.status(201).json(result);
});

partyRouter.post('/party/join/account', authLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
  const result = await joinParty(req.body?.code, req.userId as string, null);
  await touchTableActivity(result.tableId);
  await broadcastTable(result.tableId);
  // A valid but nearly expired account session can otherwise run out
  // immediately after joining. Preserve single-session revocation and
  // allow only one renewal per login, never on a guest token.
  const claims = jwt.decode(req.headers.authorization!.slice(7)) as jwt.JwtPayload;
  const accessToken = !claims.partyRenewed && claims.exp && claims.exp < Date.now() / 1000 + 3000
    ? jwt.sign({ sub: req.userId, role: req.userRole, sessionVersion: claims.sessionVersion, partyRenewed: true },
      JWT_SECRET, { expiresIn: '1h' })
    : undefined;
  res.json({ ...result, accessToken });
});

partyRouter.patch('/party/name', requirePlayer, async (req: AuthenticatedRequest, res) => {
  const tableId = req.guestTableId;
  if (!tableId) throw new PartyError(403, 'Nur Gäste können hier ihren Namen ändern.');
  const username = playerName(req.body?.name);
  await transaction(async (client) => {
    const { rows: [table] } = await client.query('SELECT state FROM game_table WHERE id = $1 FOR UPDATE', [tableId]);
    if (table?.state !== 'open') throw new PartyError(409, 'Die Partie läuft bereits.');
    await client.query(
      `UPDATE app_user SET username = $1 WHERE id = $2 AND EXISTS (
         SELECT 1 FROM table_seat WHERE user_id = $2 AND table_id = $3 AND left_at IS NULL
       )`,
      [username, req.userId, tableId],
    );
  });
  await broadcastTable(tableId);
  res.json({ username });
});

async function partyHost(deviceId: string, secret: string | undefined, client: PoolClient) {
  const device = uuidPattern.test(deviceId) && secret
    ? await loadHostDeviceForApp(deviceId, secret, client)
    : null;
  if (device?.status !== 'authorized' || !device.authorized_user_id) {
    throw new PartyError(403, 'Kopple zuerst dieses Hostgerät.');
  }
  const { rowCount } = await client.query(
    "SELECT 1 FROM app_user WHERE id = $1 AND status = 'active' AND NOT must_change_password AND guest_table_id IS NULL",
    [device.authorized_user_id],
  );
  if (!rowCount) throw new PartyError(403, 'Dieses Hostkonto ist nicht verfügbar.');
  return device;
}

partyRouter.post('/host-devices/app/:deviceId/party', async (req, res) => {
  const result = await transaction(async (client) => {
    const device = await partyHost(req.params.deviceId, req.header('X-Host-Device-Secret'), client);
    if (device.current_table_id) throw new PartyError(409, 'Auf diesem Gerät ist bereits ein Tisch geöffnet.');
    const joinCode = randomBytes(4).toString('hex').toUpperCase();
    const partyToken = randomBytes(24).toString('hex');
    const { rows: [table] } = await client.query(
      `INSERT INTO game_table
         (owner_user_id, name, visibility, join_code, party_token, allow_spectators, max_spectators)
       VALUES ($1, 'Partytisch', 'private', $2, $3, FALSE, 0) RETURNING id`,
      [device.authorized_user_id, joinCode, partyToken],
    );
    const tableId: string = table.id;
    await client.query(
      'UPDATE host_device SET current_table_id = $1, current_display_token = $2 WHERE id = $3',
      [tableId, issueDisplayToken(tableId, device.id), device.id],
    );
    return { tableId };
  });
  res.status(201).json(result);
});

partyRouter.post('/host-devices/app/:deviceId/party/:action', async (req, res) => {
  const { action, deviceId } = req.params;
  const secret = req.header('X-Host-Device-Secret');
  const { tableId, owner, gameId } = await transaction(async (client) => {
    const device = await partyHost(deviceId, secret, client);
    const { rows: [table] } = await client.query(
      'SELECT id, state, owner_user_id FROM game_table WHERE id = $1 AND party_token IS NOT NULL',
      [device.current_table_id],
    );
    if (!table || table.owner_user_id !== device.authorized_user_id) {
      throw new PartyError(404, 'Auf diesem Gerät ist keine Party geöffnet.');
    }
    if (action === 'end') {
      // Lock the active round before the game, matching round resolution.
      await client.query(
        `SELECT r.id FROM round r JOIN game g ON g.id = r.game_id
         WHERE g.table_id = $1 AND g.status = 'active' FOR UPDATE OF r`,
        [table.id],
      );
      await client.query(
        `UPDATE round SET status = 'failed', ended_at = NOW()
         WHERE status NOT IN ('resolved', 'failed')
           AND game_id IN (SELECT id FROM game WHERE table_id = $1 AND status = 'active')`,
        [table.id],
      );
      await client.query("UPDATE game SET status = 'aborted', ended_at = NOW() WHERE table_id = $1 AND status = 'active'", [table.id]);
      await client.query("UPDATE game_table SET state = 'closed' WHERE id = $1", [table.id]);
      await client.query('UPDATE table_seat SET left_at = NOW() WHERE table_id = $1 AND left_at IS NULL', [table.id]);
      await client.query(
        'UPDATE host_device SET current_table_id = NULL, current_display_token = NULL WHERE id = $1',
        [device.id],
      );
    } else if (action === 'rematch') {
      const result = await client.query(
        "UPDATE game_table SET state = 'open', match_ended_at = NULL WHERE id = $1 AND state = 'finished'",
        [table.id],
      );
      if (!result.rowCount) throw new PartyError(409, 'Die Partie ist noch nicht beendet.');
    } else if (!['start','round','played','pause','resume'].includes(action)) {
      throw new PartyError(404, 'Unbekannte Aktion.');
    }
    const { rows: [game] } = await client.query(
      "SELECT id FROM game WHERE table_id = $1 AND status = 'active'",
      [table.id],
    );
    return { tableId: table.id as string, owner: table.owner_user_id as string, gameId: game?.id as string | undefined };
  });

  if (action === 'start') {
    const result = await startTableGame(tableId);
    if (!result.ok) throw new PartyError(result.status, result.message);
  } else if (action === 'round') {
    if (!gameId) throw new PartyError(409, 'Starte zuerst die Partie.');
    if (req.body?.gameId && req.body.gameId !== gameId) throw new PartyError(409, 'Partie gewechselt.');
    await startPartyRound(gameId, owner, req.body?.previousRoundId);
  } else if (action === 'played' || action === 'pause' || action === 'resume') {
    if (!gameId || req.body?.gameId !== gameId) throw new PartyError(409, 'Partie gewechselt.');
    if (action === 'played') {
      if (!uuidPattern.test(req.body?.roundId)) throw new PartyError(400, 'Ungültige Runde.');
      await finishPlayback(gameId, req.body.roundId);
    } else await pauseParty(gameId, action === 'pause');
  }
  await touchTableActivity(tableId);
  await broadcastTable(tableId);
  res.status(204).end();
});

export async function loadHostParty(tableId: string) {
  const { rows: [party] } = await pool.query(
    'SELECT party_token FROM game_table WHERE id = $1 AND party_token IS NOT NULL',
    [tableId],
  );
  if (!party) return null;
  const table = await loadTableDetail(tableId);
  if (!table) return null;
  const { rows: [round] } = await pool.query(
    'SELECT status FROM round WHERE game_id = $1 ORDER BY index_no DESC LIMIT 1',
    [table.latestGameId],
  );
  return {
    tableId,
    code: table.joinCode,
    token: party.party_token as string,
    state: table.state,
    seats: table.seats,
    canStartRound: table.state === 'running' && (!round || ['resolved', 'failed'].includes(round.status)),
    maxPlayers: table.maxPlayers,
  };
}

partyRouter.use(((error, _req, res, next) => {
  if (error instanceof PartyError) {
    res.status(error.status).json({ error: error.message });
  } else if (error instanceof RoundEngineError) {
    res.status(409).json({ error: error.message });
  } else if (error?.code === '23505' && ['party_guest_name', 'app_user_username_key'].includes(error.constraint)) {
    res.status(409).json({ error: 'Dieser Name ist vergeben. Wähle oder würfle einen anderen.' });
  } else {
    next(error);
  }
}) satisfies import('express').ErrorRequestHandler);
