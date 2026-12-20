import { describe, it, expect } from 'vitest';
import { buildCsp } from './csp';

describe('buildCsp', () => {
  it('matches the production snapshot', () => {
    const csp = buildCsp({ isDev: false, nonce: 'test-nonce' });
    expect(csp).toMatchSnapshot();
  });

  it('matches the development snapshot', () => {
    const csp = buildCsp({ isDev: true, nonce: 'test-nonce' });
    expect(csp).toMatchSnapshot();
  });

  it('does not include unsafe-eval in production', () => {
    const csp = buildCsp({ isDev: false, nonce: 'test-nonce' });
    expect(csp).not.toContain('unsafe-eval');
  });

  it('includes a nonce in script-src', () => {
    const csp = buildCsp({ isDev: false, nonce: 'test-nonce' });
    expect(csp).toContain("'nonce-test-nonce'");
  });

  it('includes strict-dynamic in script-src', () => {
    const csp = buildCsp({ isDev: false, nonce: 'test-nonce' });
    expect(csp).toContain("'strict-dynamic'");
  });

  it('includes a report-uri directive', () => {
    const csp = buildCsp({ isDev: false, nonce: 'test-nonce' });
    expect(csp).toMatch(/report-uri\s+\S+/);
  });
});