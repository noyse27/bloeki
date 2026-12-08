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
  await pool.query("UPDATE round SET status = 'resolved' WHERE game_id = $1", [gameId]);
  await pool.query(
    "INSERT INTO guess (round_id, user_id, guess_type) VALUES ($1, $2, 'position')",
    [state.currentRound.roundId, owner.id],
  );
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
  await finishGame(pool, rematch.latestGameId, guest.user.id);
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
