import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Facts } from '../../src/services/support/facts.js';
import { askModel } from '../../src/services/support/llm.js';
import { config } from '../../src/shared/config.js';

const facts = {
  order_id: 'x', status: 'READY', total: 200, refund_due: false, rider_assigned: true, rider_online: true,
  eta_minutes: 12, timeline: [], delay: { reason: 'ON_TIME', explanation: 'On time.', minutes_late: 0 },
} as unknown as Facts;

/** Stands in for Groq: returns each scripted message in turn and keeps what was sent. */
function script(...messages: object[]) {
  config.GROQ_API_KEY = 'test-key';
  const sent: any[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: messages.shift() }] });
  });
  return sent;
}
const toolCall = (name: string) => ({ tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: '{}' } }] });
const final = { content: '{"answer": "Ready, 12 minutes away.", "status": "READY", "eta_minutes": 12}' };

afterEach(() => {
  config.GROQ_API_KEY = '';
  vi.unstubAllGlobals();
});

describe('model tool loop', () => {
  it('runs the tool the model asks for and feeds it the real facts', async () => {
    const sent = script(toolCall('get_order_status'), final);
    expect(await askModel('where is it?', facts)).toMatchObject({ status: 'READY', toolsUsed: ['get_order_status'] });
    expect(JSON.parse(sent[1].messages.at(-1).content)).toMatchObject({ status: 'READY', eta_minutes: 12 });
  });

  it('refuses an answer given without looking anything up', async () => {
    script(final);
    expect(await askModel('where is it?', facts)).toBeNull();
  });

  it('falls back when the model is down, rambles or invents a tool', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    script(toolCall('get_order_status'), { content: 'no json here' });
    expect(await askModel('?', facts)).toBeNull();
    script(toolCall('drop_tables'), final);
    expect(await askModel('?', facts)).toBeNull();
    vi.stubGlobal('fetch', async () => new Response('busy', { status: 429 }));
    expect(await askModel('?', facts)).toBeNull();
  });
});
