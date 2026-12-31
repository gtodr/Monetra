/* The headers every page and API reply carries when deployed (vercel.json). npm run preview sends the same ones. */
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { securityHeaders } from '../server/vite-plugin';

const headers = Object.fromEntries(securityHeaders().map(h => [h.key.toLowerCase(), h.value]));
const csp = new Map((headers['content-security-policy'] ?? '').split(';').map(d => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));

describe('content security policy', () => {
  it('blocks everything that isn’t listed', () => { expect(csp.get('default-src')).toEqual(["'none'"]); });

  it('runs only the app’s own scripts and talks only to its own server', () => {
    expect(csp.get('script-src')).toEqual(["'self'"]);
    expect(csp.get('worker-src')).toEqual(["'self'"]);
    expect(csp.get('connect-src')).toEqual(["'self'"]);
    expect(csp.get('style-src')).toEqual(["'self'"]);
  });

  it('can’t be framed, rebased, or made to submit a form elsewhere', () => {
    expect(csp.get('frame-ancestors')).toEqual(["'none'"]);
    expect(csp.get('base-uri')).toEqual(["'none'"]);
    expect(csp.get('form-action')).toEqual(["'self'"]);
  });

  it('allows no other host, wildcard or eval anywhere; inline is for style attributes only', () => {
    for (const [name, values] of csp) for (const v of values) {
      expect(["'self'", "'none'", 'data:', 'blob:', ...(name === 'style-src-attr' ? ["'unsafe-inline'"] : [])], `${name} ${v}`).toContain(v);
      if (v === 'data:' || v === 'blob:') expect(name).toBe('img-src');
    }
  });

  it('the page has no inline script, event handler or style element that it would break', () => {
    const html = readFileSync('index.html', 'utf8');
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)|<style|\son[a-z]+=/i);
    const files = readdirSync('src', { recursive: true }).map(String).filter(f => /\.(js|ts)$/.test(f));
    for (const f of files) expect(readFileSync(`src/${f}`, 'utf8'), f).not.toMatch(/<[^>]*\son(click|error|load|input|change|submit)=|<style|createElement\(['"]style|\beval\(|new Function/i);
  });
});

it('the other headers', () => {
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
  expect(headers['permissions-policy']).toBe('camera=(), microphone=(), geolocation=()');
});
