import { rateLimit } from 'express-rate-limit';

// Integration tests exercise many endpoints in quick succession within a
// single Jest run; rate limiting them would test the limiter, not the
// feature under test. Jest sets NODE_ENV=test automatically.
const skipInTests = () => process.env.NODE_ENV === 'test';

// Baseline limiter for every API route (NFR from the Feinkonzept: rate
// limits on auth and game actions).
const streamLimit = rateLimit({ windowMs: 60000, limit: 3000, skip: skipInTests });
const pollingLimit = rateLimit({ windowMs: 60000, limit: 600, skip: skipInTests });
const controlLimit = rateLimit({ windowMs: 60000, limit: 120, skip: skipInTests });

export const apiLimiter: import('express').RequestHandler = (req, res, next) => {
  const path = req.path;
  if (req.method === 'GET') {
    if (/^\/trailers\/[^/]+\/stream\/?$/.test(path)) return streamLimit(req, res, next);
    if (/^\/(host-devices\/app|tables)\/[^/]+\/?$/.test(path)) return pollingLimit(req, res, next);
  }
  if (req.method === 'POST' && /^\/host-devices\/app\/[^/]+\/party(\/[^/]+)?\/?$/.test(path)) {
    return controlLimit(req, res, next);
  }
  return generalLimit(req, res, next);
};

const generalLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInTests,
});

// Tighter limiter for credential- and invite-guessing surfaces.
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInTests,
});
