import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

const valid = { description: 'It crashed.', version: '1.2.3', system: 'macOS 15' };
let instances = 0;
let calls;
let resendStatus;

beforeEach(() => {
  process.env.RESEND_API_KEY = 'test-key';
  process.env.REPORT_TO = 'owner@example.test';
  calls = [];
  resendStatus = 200;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, ...options });
    return new Response('{}', { status: resendStatus });
  };
  console.error = () => {};
});

async function load() {
  const module = await import(`../api/report.mjs?instance=${instances++}`);
  return module.default;
}

function post(handler, body, headers = {}) {
  return handler.fetch(
    new Request('https://site.test/api/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
}

async function expectError(response, status) {
  assert.equal(response.status, status);
  const { error } = await response.json();
  assert.equal(typeof error, 'string');
}

test('sends a plain text email to the configured address only', async () => {
  const response = await post(await load(), {
    ...valid,
    contact: 'a@b.test\r\nBcc: x@y.test',
    log: '<b>log</b>',
    to: 'x@y.test',
    subject: 'spoofed',
    html: '<p>spoofed</p>',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  const email = JSON.parse(calls[0].body);
  assert.deepEqual(Object.keys(email).sort(), ['from', 'subject', 'text', 'to']);
  assert.deepEqual(email.to, ['owner@example.test']);
  assert.equal(email.subject, 'Bug report');
  assert.match(email.text, /It crashed\./);
  assert.match(email.text, /<b>log<\/b>/);
});

test('rejects other methods', async () => {
  const response = await (await load()).fetch(new Request('https://site.test/api/report'));
  assert.equal(response.headers.get('allow'), 'POST');
  await expectError(response, 405);
});

test('returns 503 when not configured', async () => {
  const handler = await load();
  for (const name of ['RESEND_API_KEY', 'REPORT_TO']) {
    const value = process.env[name];
    delete process.env[name];
    await expectError(await post(handler, valid), 503);
    process.env[name] = value;
  }
  assert.equal(calls.length, 0);
});

test('rejects invalid input', async () => {
  const handler = await load();
  const bodies = [
    'not json',
    'null',
    '[]',
    {},
    { ...valid, description: '   ' },
    { ...valid, description: 'a'.repeat(4001) },
    { ...valid, version: 'a'.repeat(41) },
    { ...valid, system: 5 },
    { ...valid, log: 'a'.repeat(20001) },
    { ...valid, contact: 'a'.repeat(201) },
  ];
  for (const body of bodies) await expectError(await post(handler, body), 400);
  await expectError(await post(handler, valid, { 'Content-Type': 'text/plain' }), 400);
  assert.equal(calls.length, 0);
});

test('accepts the largest valid report', async () => {
  const response = await post(await load(), {
    description: '\u0001'.repeat(4000).replace(/^./, 'a'),
    version: 'v'.repeat(40),
    system: 's'.repeat(200),
    log: '\u0001'.repeat(20000),
    contact: '\u0001'.repeat(200),
  });
  assert.equal(response.status, 200);
});

test('caps the body size', async () => {
  await expectError(await post(await load(), 'a'.repeat(160 * 1024 + 1)), 413);
  assert.equal(calls.length, 0);
});

test('limits each client and the instance as a whole', async () => {
  const handler = await load();
  const from = (ip) => post(handler, valid, { 'x-forwarded-for': ip });
  for (let i = 0; i < 5; i++) assert.equal((await from('1.1.1.1')).status, 200);
  const limited = await from('1.1.1.1');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  await expectError(limited, 429);
  for (let i = 0; i < 15; i++) assert.equal((await from(`2.2.2.${i}`)).status, 200);
  await expectError(await from('3.3.3.3'), 429);
  assert.equal(calls.length, 20);
});

test('maps Resend failures to 502 and 503', async () => {
  const handler = await load();
  resendStatus = 403;
  await expectError(await post(handler, valid), 502);
  resendStatus = 429;
  await expectError(await post(handler, valid), 503);
  globalThis.fetch = async () => {
    throw new TypeError('offline');
  };
  await expectError(await post(handler, valid), 502);
});
