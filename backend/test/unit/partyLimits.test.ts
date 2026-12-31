import express from 'express';
import request from 'supertest';
import { apiLimiter } from '../../src/middleware/rateLimit';

it('keeps host controls available after shared-IP stream, poll and API bursts', async () => {
  const app = express();
  app.use('/api/v1', apiLimiter, (_req, res) => res.sendStatus(204));
  const previous = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'development';
    for (const path of ['trailers/id/stream', 'tables/id', 'host-devices/app/id', 'games/id']) {
      for (let i = 0; i < 120; i++) await request(app).get('/api/v1/' + path).expect(204);
    }
    await request(app).get('/api/v1/games/id').expect(429);
    await request(app).post('/api/v1/host-devices/app/id/party/round').expect(204);
  } finally { process.env.NODE_ENV = previous; }
}, 20000);
