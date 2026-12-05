import { isIP } from 'node:net';
import type { RequestHandler } from 'express';
import jwt from 'jsonwebtoken';

/**
 * Finds the visitor's address on hosts where "trust proxy" is not enough. Rate limits are kept per address, so
 * getting this wrong makes every visitor share one limit.
 *
 * `header` is one the hosting platform itself sets to the connecting address (Fly.io: fly-client-ip). When a second
 * proxy sits in front (Netlify), that is the proxy's address; Netlify then signs each request (x-nf-sign), and only a
 * validly signed request may name the visitor. Without the signature anyone could invent an address to dodge limits.
 */
export function clientIp(opts: { header?: string; signingSecret?: string }): RequestHandler {
  const address = (v: string | undefined) => (v && isIP(v.trim()) ? v.trim() : undefined);

  const signed = (token: string | undefined) => {
    if (!token || !opts.signingSecret) return false;
    try {
      jwt.verify(token, opts.signingSecret, { algorithms: ['HS256'], issuer: 'netlify' });
      return true;
    } catch {
      return false;
    }
  };

  return (req, _res, next) => {
    const visitor = signed(req.get('x-nf-sign')) ? address(req.get('x-nf-client-connection-ip')) : undefined;
    const ip = visitor ?? (opts.header ? address(req.get(opts.header)) : undefined);
    if (ip) Object.defineProperty(req, 'ip', { value: ip, configurable: true });
    next();
  };
}
