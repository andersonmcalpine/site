const FIELDS = [
  { name: 'description', max: 4000, required: true },
  { name: 'version', max: 40, required: true },
  { name: 'system', max: 200, required: true },
  { name: 'log', max: 20000, required: false },
  { name: 'contact', max: 200, required: false },
];
const MAX_BODY_BYTES = 160 * 1024;
const PER_CLIENT = { limit: 5, windowMs: 10 * 60 * 1000 };
const OVERALL = { limit: 20, windowMs: 60 * 60 * 1000 };
const SEND_TIMEOUT_MS = 10000;

const sent = [];

function reply(status, body, headers) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

function fail(status, error, headers) {
  return reply(status, { error }, headers);
}

async function readBody(request) {
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function validate(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { error: 'The request body must be a JSON object.' };
  }
  const report = {};
  for (const { name, max, required } of FIELDS) {
    const value = data[name] ?? '';
    if (typeof value !== 'string') return { error: `The ${name} field must be text.` };
    if (required && !value.trim()) return { error: `The ${name} field is required.` };
    if (value.length > max) return { error: `The ${name} field must be at most ${max} characters.` };
    report[name] = value;
  }
  return { report };
}

function retryAfter(entries, { limit, windowMs }, now) {
  const recent = entries.filter((entry) => now - entry.time < windowMs);
  return recent.length < limit ? 0 : Math.ceil((recent[0].time + windowMs - now) / 1000);
}

function takeSlot(client) {
  const now = Date.now();
  while (sent.length && now - sent[0].time >= OVERALL.windowMs) sent.shift();
  const wait = Math.max(
    retryAfter(sent.filter((entry) => entry.client === client), PER_CLIENT, now),
    retryAfter(sent, OVERALL, now),
  );
  if (!wait) sent.push({ client, time: now });
  return wait;
}

function emailText({ description, version, system, log, contact }) {
  return [
    `Version: ${version}`,
    `System: ${system}`,
    `Contact: ${contact || 'not given'}`,
    '',
    'Description:',
    description,
    '',
    'Log:',
    log || 'not given',
  ].join('\n');
}

async function send(report, key, to) {
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'User-Agent': 'bug-report-function',
      },
      body: JSON.stringify({
        from: 'Bug Reports <onboarding@resend.dev>',
        to: [to],
        subject: 'Bug report',
        text: emailText(report),
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (response.ok) return reply(200, { ok: true });
    console.error('Resend rejected the report', response.status, (await response.text()).slice(0, 500));
    if (response.status === 429) return fail(503, 'The report service is busy, so please try again later.');
  } catch (error) {
    console.error('Resend request failed', error.name);
  }
  return fail(502, 'The report could not be sent, so please try again later.');
}

async function handle(request) {
  if (request.method !== 'POST') return fail(405, 'Only POST is allowed.', { Allow: 'POST' });

  const { RESEND_API_KEY: key, REPORT_TO: to } = process.env;
  if (!key || !to) return fail(503, 'Bug reporting is not set up yet.');

  if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) {
    return fail(400, 'The request must be sent as application/json.');
  }
  const body = await readBody(request);
  if (body === null) return fail(413, 'The report is too large.');

  const { report, error } = validate(parseJson(body));
  if (error) return fail(400, error);

  const client = request.headers.get('x-vercel-forwarded-for') ?? request.headers.get('x-forwarded-for') ?? 'unknown';
  const wait = takeSlot(client);
  if (wait) return fail(429, 'Too many reports were sent, so please try again later.', { 'Retry-After': String(wait) });

  return send(report, key, to);
}

export default { fetch: handle };
