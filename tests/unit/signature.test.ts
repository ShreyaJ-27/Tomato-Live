import { describe, expect, it } from 'vitest';
import { sign, verifySignature } from '../../src/services/payment/signature.js';

const body = '{"id":"evt_1"}';
const now = 1_800_000_000;
const header = (at = now, secret = 'secret') => `t=${at},v1=${sign(body, at, secret)}`;
const verify = (value: string | undefined, raw = body) => () => verifySignature(value, raw, 'secret', now);

describe('webhook signature', () => {
  it('accepts a correct one', () => expect(verify(header())).not.toThrow());
  it('accepts one inside the 5 minute window', () => expect(verify(header(now - 299))).not.toThrow());
  it('rejects a wrong secret', () => expect(verify(header(now, 'other'))).toThrow('does not match'));
  it('rejects a changed body', () => expect(verify(header(), body.replace('1', '2'))).toThrow('does not match'));
  it('rejects a changed time', () =>
    expect(verify(header(now - 1000).replace(String(now - 1000), String(now)))).toThrow('does not match'));
  it('rejects an old event', () => expect(verify(header(now - 301))).toThrow('too old'));
  it('rejects a far-future event', () => expect(verify(header(now + 301))).toThrow('too old'));
  it('rejects missing and broken headers', () => {
    for (const bad of [undefined, '', 't=1', 'v1=abc', `t=x,v1=${'a'.repeat(64)}`, `t=${now},v1=abc`]) {
      expect(verify(bad)).toThrow('missing or malformed');
    }
  });
});
