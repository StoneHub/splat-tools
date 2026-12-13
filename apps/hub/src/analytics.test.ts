/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import headersContent from '../public/_headers?raw';
import indexHtml from '../index.html?raw';
import mainSource from './main.ts?raw';

function parseCspDirectives(headers: string): Map<string, string[]> {
  const match = headers.match(/^\s*Content-Security-Policy:\s*(.+)$/m);
  if (!match) throw new Error('Content-Security-Policy header not found in _headers');
  const directives = new Map<string, string[]>();
  for (const part of match[1].split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length > 0) {
      directives.set(tokens[0], tokens.slice(1));
    }
  }
  return directives;
}

describe('@splat-tools/hub — Analytics CSP & tracker guardrails', () => {
  it('minimally scopes CSP to Cloudflare Web Analytics and bundled PostHog without relaxing unrelated directives', () => {
    const csp = parseCspDirectives(headersContent);

    expect(csp.get('default-src')).toEqual(["'self'"]);
    expect(csp.get('script-src')).toEqual([
      "'self'",
      "'wasm-unsafe-eval'",
      'https://static.cloudflareinsights.com'
    ]);
    expect(csp.get('connect-src')).toEqual([
      "'self'",
      'blob:',
      'https://cloudflareinsights.com',
      'https://us.i.posthog.com',
      'https://us-assets.i.posthog.com'
    ]);
    expect(csp.get('object-src')).toEqual(["'none'"]);
    expect(csp.get('base-uri')).toEqual(["'self'"]);
    expect(csp.get('worker-src')).toEqual(["'self'", 'blob:']);

    // Preserve isolation and privacy headers
    expect(headersContent).toMatch(/^\s*Cross-Origin-Opener-Policy:\s*same-origin$/m);
    expect(headersContent).toMatch(/^\s*Cross-Origin-Embedder-Policy:\s*require-corp$/m);
    expect(headersContent).toMatch(/^\s*Referrer-Policy:\s*no-referrer$/m);
  });

  it('does not embed duplicate client-side analytics scripts in index.html', () => {
    expect(indexHtml).not.toMatch(/cloudflareinsights|beacon\.min\.js|googletagmanager|gtag|firebase-analytics|plausible/i);
  });

  it('does not advertise a false zero-analytics claim in the hub shell', () => {
    expect(mainSource).not.toMatch(/zero analytics|no analytics/i);
    expect(mainSource).toContain('class="privacy-pill"');
  });
});
