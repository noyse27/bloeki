import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../../src/middleware/auth';
import { tickParties } from '../../src/services/partyClock';
import request from 'supertest';
import { createApp } from '../../src/app';
import { pool } from '../../src/db/pool';
import { finishGame } from '../../src/services/matchOutcome';
import { deleteInactiveTables } from '../../src/services/tableCleanup';
import { authHeader, createUserDirect, uniqueSuffix } from '../helpers/testUtils';

const app = createApp();
const api = '/api/v1';

afterAll(async () => { await pool.end(); });

it('hosts a mixed party with scoped guests, host-controlled rounds, scoring and cleanup', async () => {
  const owner = await createUserDirect({});
  owner.username = 'Party-Host';
  await pool.query('UPDATE app_user SET username = $1 WHERE id = $2', [owner.username, owner.id]);
  const account = authHeader(owner.id, 'user');
  const { body: device } = await request(app).post(`${api}/host-devices/pairings`)
    .send({ label: 'Party test', installId: `party-test-install-${uniqueSuffix()}` }).expect(201);
  const host = `${api}/host-devices/app/${device.deviceId}`;
  const party = `${host}/party`;
  const deviceAuth = { 'X-Host-Device-Secret': device.deviceSecret };
  await request(app).post(party).set(deviceAuth).expect(403);
  await request(app).post(`${api}/host-devices/authorize`).set(account)
    .send({ pairingCode: device.pairingCode }).expect(200);
  const { body: { tableId } } = await request(app).post(party).set(deviceAuth).expect(201);
  const { body: snapshot } = await request(app).get(host).set(deviceAuth).expect(200);
  const { code, token } = snapshot.party;
  expect(snapshot.party.seats).toEqual([]);
  await request(app).post(`${party}/start`).set(deviceAuth).expect(400);

  const join = `${api}/party/join`;
  await request(app).post(join).send({ code, name: owner.username.toLowerCase() }).expect(409);
  const { body: guest } = await request(app).post(join).send({ code: token, name: 'Disco-Dachs' }).expect(201);
  const guestAuth = { Authorization: `Bearer ${guest.accessToken}` };
  await request(app).post(join).send({ code, name: ' disco-dachs ' }).expect(409);
  await request(app).patch(`${api}/party/name`).set(guestAuth).send({ name: 'Neon-Dachs' }).expect(200);
  await request(app).get(`${api}/users/me`).set(guestAuth).expect(401);
  await request(app).get(`${api}/tables/lobby`).set(guestAuth).expect(401);
  await request(app).post(`${join}/account`).set(account).send({ code }).expect(200);
  await request(app).post(`${join}/account`).set(account).send({ code }).expect(200);
  const old = jwt.sign({ sub: owner.id, role: 'user', sessionVersion:
    (jwt.decode(account.Authorization.slice(7)) as jwt.JwtPayload).sessionVersion }, JWT_SECRET, { expiresIn: 60 });
  const renewed = await request(app).post(`${join}/account`).set('Authorization', 'Bearer ' + old).send({ code }).expect(200);
  expect(renewed.body.accessToken).toBeTruthy();
  const renewedAuth = { Authorization: 'Bearer ' + renewed.body.accessToken };
  await request(app).get(`${api}/tables/${tableId}`).set(renewedAuth).expect(200);
  const { body: other } = await request(app).post(`${api}/tables`).set(account)
    .send({ name: 'Anderer Tisch', visibility: 'private' }).expect(201);
  await request(app).get(`${api}/tables/${other.tableId}`).set(guestAuth).expect(404);
  await request(app).get(`${api}/tables/${tableId}`).set(guestAuth).expect(200);

  await pool.query(
    `INSERT INTO trailer_ref (imdb_id, title, year_value, clip_path)
     VALUES ($1, 'Party-Test', 1990, 'party-test.mp4')`,
    [`tt_${uniqueSuffix()}`],
  );
  await request(app).post(`${api}/tables/${tableId}/start`).set(account).expect(403);
  await request(app).post(`${party}/start`).set(deviceAuth).expect(204);
  await request(app).post(join).send({ code, name: 'Zu spät' }).expect(409);
  await request(app).patch(`${api}/party/name`).set(guestAuth).send({ name: 'Zu spät' }).expect(409);
  const { body: { latestGameId: gameId } } = await request(app).get(`${api}/tables/${tableId}`).set(guestAuth).expect(200);
  await request(app).post(`${api}/games/${gameId}/ready`).set(account).send({ ready: true }).expect(403);
  await request(app).post(`${api}/games/${gameId}/rounds`).set(account).expect(403);
  await request(app).post(`${party}/round`).set(deviceAuth).expect(204);
  await request(app).post(`${party}/round`).set(deviceAuth).expect(409);

  const { body: state } = await request(app).get(`${api}/games/${gameId}/state`).set(guestAuth).expect(200);
  expect(state.isParty).toBe(true);
  expect(state.players).toEqual(expect.arrayContaining([expect.objectContaining({ username: 'Neon-Dachs', isGuest: true })]));
  const roundId = state.currentRound.roundId;
  const guessPath = `${api}/games/${gameId}/rounds/${roundId}/guess`;
  await request(app).post(`${party}/pause`).set(deviceAuth).send({ gameId }).expect(204);
  await pool.query("UPDATE round SET started_at=now()-interval '6 seconds' WHERE id=$1", [roundId]);
  await tickParties();
  const phase = async () => (await pool.query('SELECT status FROM round WHERE id=$1', [roundId])).rows[0].status;
  expect(await phase()).toBe('countdown');
  await request(app).post(`${party}/resume`).set(deviceAuth).send({ gameId }).expect(204);
  await tickParties();
  expect(await phase()).toBe('playing');
  await request(app).post(guessPath).set(account).send({ value: 0, confirmed: false }).expect(200);
  await request(app).post(`${party}/played`).set(account).send({ gameId, roundId }).expect(403);
  await request(app).post(`${party}/played`).set(deviceAuth).send({ gameId, roundId }).expect(204);
  expect(await phase()).toBe('guessing');
  await request(app).post(`${party}/pause`).set(deviceAuth).send({ gameId }).expect(204);
  await request(app).post(guessPath).set(account).send({ value: 0, confirmed: true }).expect(409);
  await request(app).post(`${party}/resume`).set(deviceAuth).send({ gameId }).expect(204);
  await request(app).post(guessPath).set(renewedAuth).send({ value: 0, confirmed: true }).expect(200);
  await tickParties();
  expect(await phase()).toBe('guessing');
  await request(app).post(guessPath).set(guestAuth).send({ value: 1, confirmed: true }).expect(200);
  await tickParties();
  expect(await phase()).toBe('resolved');
  await request(app).get(`${api}/games/${gameId}/state`).set(renewedAuth).expect(200);
  await request(app).post(`${party}/round`).set(deviceAuth).send({ gameId, previousRoundId: null }).expect(409);
  await finishGame(pool, gameId, owner.id);
  const accounts = () => pool.query(
    'SELECT username, score_points, karma_points, games_played FROM app_user WHERE id IN ($1, $2)',
    [owner.id, guest.user.id],
  );
  expect((await accounts()).rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ username: owner.username, score_points: 1, karma_points: 5, games_played: 1 }),
    expect.objectContaining({ username: 'Neon-Dachs', score_points: 0, karma_points: 0, games_played: 0 }),
  ]));
  const ranking = await request(app).get(`${api}/leaderboard`).set(account).expect(200);
  expect(JSON.stringify(ranking.body)).not.toContain('Neon-Dachs');

  await request(app).post(`${party}/rematch`).set(deviceAuth).expect(204);
  await request(app).post(`${party}/start`).set(deviceAuth).expect(204);
  const { body: rematch } = await request(app).get(`${api}/tables/${tableId}`).set(guestAuth).expect(200);
  // A real rematch with a disconnected TV during the final trailer.
  const secondId = rematch.latestGameId;
  await pool.query('UPDATE game SET finalists=$2 WHERE id=$1', [secondId, [owner.id, guest.user.id]]);
  await request(app).post(`${party}/round`).set(deviceAuth).send({ gameId: secondId, previousRoundId: null }).expect(204);
  const { rows: [final] } = await pool.query(
    `UPDATE round SET started_at=now()-interval '10 seconds' WHERE game_id=$1 RETURNING id, trailer_id`, [secondId]);
  await tickParties();
  const { rows: [film] } = await pool.query('SELECT year_value FROM trailer_ref WHERE id=$1', [final.trailer_id]);
  const answer = `${api}/games/${secondId}/rounds/${final.id}/guess`;
  await request(app).post(answer).set(renewedAuth).send({ type: 'year', value: film.year_value - 2, confirmed: true }).expect(200);
  await pool.query("UPDATE round SET started_at=now()-interval '5 minutes' WHERE id=$1", [final.id]);
  await tickParties();
  const view = await request(app).get(`${api}/games/${secondId}/state`).set(renewedAuth).expect(200);
  expect(view.body.currentRound.status).toBe('guessing');
  expect(view.body.currentRound.trailerYear).toBeNull();
  await request(app).post(answer).set(guestAuth).send({ type: 'year', value: film.year_value, confirmed: true }).expect(200);
  await tickParties();
  const result = await request(app).get(`${api}/games/${secondId}/state`).set(renewedAuth).expect(200);
  expect(result.body.winnerUserId).toBe(guest.user.id);
  expect((await accounts()).rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ username: owner.username, score_points: 1 }),
    expect.objectContaining({ username: 'Neon-Dachs', score_points: 0, karma_points: 0, games_played: 0 }),
  ]));
  await request(app).post(`${party}/end`).set(deviceAuth).expect(204);
  await request(app).get(`${api}/tables/${tableId}`).set(guestAuth).expect(401);
  await request(app).post(join).send({ code, name: 'Zu spät' }).expect(404);
  await pool.query("UPDATE game_table SET last_activity_at = NOW() - INTERVAL '10 days' WHERE id = $1", [tableId]);
  await deleteInactiveTables();
  expect((await pool.query('SELECT id FROM app_user WHERE id = $1', [guest.user.id])).rowCount).toBe(0);
});
