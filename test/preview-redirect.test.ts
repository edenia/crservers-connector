import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { PreviewService, type LiveFetch } from '../src/preview/preview.js';
import type { SiteRepo } from '../src/sites.js';

/** Previews of a site whose live server redirects between example.com and www.example.com. */
const P = '/p/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
let server: Server | undefined;

afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

async function open(live: (u: URL) => Response) {
  const fetched: string[] = [];
  const fetchLive: LiveFetch = async (url) => {
    fetched.push(url);
    return live(new URL(url));
  };
  const pool = { query: async (sql: string) => ({ rows: sql.includes('preview_links') ? [{ draft_id: 'd', site_id: 's' }] : [] }) } as unknown as Pool;
  const sites = { byId: async () => ({ status: 'active', domain: 'site.example' }) } as unknown as SiteRepo;
  const service = new PreviewService(pool, sites, 'https://connect.example', fetchLive);
  const app = express();
  app.use('/p', (req, res, next) => void service.handle(req, res).catch(next));
  server = createServer(app);
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { fetched, get: (path: string) => fetch(`${base}${P}${path}`, { redirect: 'manual' }) };
}

const moved = (location: string) => new Response(null, { status: 301, headers: { location } });
const css = () => new Response('a{background:url(/bg.png)}', { headers: { 'content-type': 'text/css' } });

describe('preview of a site that redirects between its two hosts', () => {
  it('serves the file from www instead of redirecting the preview to itself', async () => {
    const t = await open((u) => (u.hostname === 'site.example' ? moved(`https://www.site.example${u.pathname}${u.search}`) : css()));
    const res = await t.get('/a%20b/site.css?v=2');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(`a{background:url(${P}/bg.png)}`);
    expect(t.fetched).toEqual(['https://site.example/a%20b/site.css?v=2', 'https://www.site.example/a%20b/site.css?v=2']);
  });

  it('serves the home page, and always fetches www over HTTPS', async () => {
    const t = await open((u) => (u.hostname === 'site.example' ? moved('http://www.site.example/') : new Response('<h1>x</h1>', { headers: { 'content-type': 'text/html' } })));
    expect((await t.get('/')).status).toBe(200);
    expect(t.fetched).toEqual(['https://site.example/', 'https://www.site.example/']);
  });

  it('still redirects when the path changes, including after the host change', async () => {
    const t = await open((u) => (u.hostname === 'site.example' ? moved(`https://www.site.example${u.pathname}`) : moved('https://www.site.example/blog/')));
    const res = await t.get('/blog');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${P}/blog/`);
  });

  it('stops when the two hosts redirect to each other', async () => {
    const t = await open((u) => moved(`https://${u.hostname === 'site.example' ? 'www.' : ''}site.example${u.pathname}`));
    expect((await t.get('/x.js')).status).toBe(502);
    expect(t.fetched).toHaveLength(2);
  });

  it('never fetches another host', async () => {
    for (const to of ['https://evil.example/x.js', 'https://www.site.example.evil.example/x.js', 'https://www.site.example:8443/x.js']) {
      const t = await open(() => moved(to));
      await t.get('/x.js');
      expect(t.fetched).toEqual(['https://site.example/x.js']);
      await new Promise<void>((r) => server!.close(() => r()));
      server = undefined;
    }
  });
});
