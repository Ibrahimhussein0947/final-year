import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { clientIp } from '../middleware/clientIp';

const secret = 's'.repeat(40);
const app = express();
app.set('trust proxy', 1);
app.use(clientIp({ header: 'fly-client-ip', signingSecret: secret }));
app.get('/ip', (req, res) => void res.send(req.ip));

const sign = (key = secret, issuer = 'netlify', expiresIn = 60) => jwt.sign({}, key, { algorithm: 'HS256', issuer, expiresIn });
const ask = (headers: Record<string, string>) => request(app).get('/ip').set({ 'x-forwarded-for': '198.51.100.9', ...headers }).then((r) => r.text);

describe('the visitor address behind hosting proxies', () => {
  it('uses the header the platform sets, not the forwarded list', async () => {
    expect(await ask({ 'fly-client-ip': '203.0.113.5' })).toBe('203.0.113.5');
  });

  it('takes the visitor named by a signed proxy request', async () => {
    expect(await ask({ 'fly-client-ip': '203.0.113.5', 'x-nf-sign': sign(), 'x-nf-client-connection-ip': '192.0.2.44' })).toBe('192.0.2.44');
  });

  it('ignores a named visitor without a valid signature', async () => {
    for (const token of [undefined, 'junk', sign('x'.repeat(40)), sign(secret, 'someone'), sign(secret, 'netlify', -60)]) {
      const headers: Record<string, string> = { 'fly-client-ip': '203.0.113.5', 'x-nf-client-connection-ip': '192.0.2.44' };
      if (token) headers['x-nf-sign'] = token;
      expect(await ask(headers)).toBe('203.0.113.5');
    }
  });

  it('falls back to the normal address when headers are missing or not addresses', async () => {
    expect(await ask({})).toBe('198.51.100.9');
    expect(await ask({ 'fly-client-ip': 'not-an-address' })).toBe('198.51.100.9');
  });
});
