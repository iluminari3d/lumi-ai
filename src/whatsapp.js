// Lumi on WhatsApp (WhatsApp Cloud API webhook).
// The website chat (/chat) is not touched: this file only answers /whatsapp.
//
// How it works
// - Meta sends every new message to POST /whatsapp.
// - Lumi reads it with the same rules and catalog as the website, plus the WhatsApp rules below.
// - WA_MODE = "draft" (default): Lumi sends nothing to customers. Every message becomes a draft
//   that goes to the owner on WhatsApp; the owner answers with a short command (see OWNER HELP).
// - WA_MODE = "auto": easy questions get Lumi's answer at once; everything else gets a short
//   "I passed it on" message and goes to the owner as a draft.
// - If a person answered that customer from the WhatsApp Business app in the last
//   WA_SILENCE_HOURS hours, Lumi stays silent (coexistence sends those replies as echoes).
//
// Settings (Cloudflare dashboard)
// Secrets:   WA_TOKEN (Meta access token), WA_APP_SECRET (app secret, checks Meta's signature),
//            WA_VERIFY_TOKEN (any random string, also typed in Meta's webhook settings)
// Variables: WA_PHONE_ID (phone number ID), OWNER_WA (owner's number, digits only, e.g. 39345...),
//            WA_MODE ("draft" or "auto"), WA_DAILY (max AI calls a day, default 300),
//            WA_SILENCE_HOURS (default 6)
import { RULES } from './rules.js';

const GRAPH = 'https://graph.facebook.com/v25.0';
const MODEL = 'claude-haiku-5-5';
const INTRO = 'Ciao, sono Lumi, l\'assistente AI di I Luminari 3D 🤖';
const HANDOFF = 'Ho passato la tua richiesta a Francesco, il titolare: ti rispondiamo al più presto.';
const HISTORY_TURNS = 12;
const DAY = 86400;

const WA_RULES = `
QUI SEI SU WHATSAPP (non sul sito)
- Stai rispondendo sul WhatsApp aziendale di I Luminari 3D (339 464 5623). Non dire mai "scrivici su WhatsApp": il cliente è già qui. Per i casi che non puoi gestire, la richiesta passa a Francesco, il titolare.
- Sei un assistente AI e lo devi dichiarare, ma la presentazione la aggiunge il sistema da solo quando serve. In "risposta" NON presentarti mai: niente "sono Lumi", niente "assistente AI". Inizia direttamente con il saluto o con la risposta.
- Scrivi come in chat: frasi brevi, niente titoli, niente elenchi lunghi, massimo 60 parole. Al massimo un'emoji.

QUANDO RISPONDI TU (azione "rispondi")
- Domande su prodotti, prezzi, opzioni, misure, colori, spedizioni, tempi di produzione in generale, orari e indirizzo del negozio, come ordinare, resi e garanzia in generale: tutto quello che è scritto nelle regole e nel catalogo.
- Tempi di un ordine già fatto, solo in generale: le corone hanno fino a 10 giorni lavorativi di produzione, poi il corriere (Express 24-72 ore). Non promettere date precise.

QUANDO PASSI A FRANCESCO (azione "passa_a_francesco")
- Reclami, problemi o errori su un ordine (prodotto sbagliato, rotto, ritardo, incisione non come voleva), resi e rimborsi concreti, modifiche a ordini già fatti.
- Preventivi, quantità per aziende o scuole, personalizzazioni fuori catalogo, urgenze o date strette, sconti.
- Foto, vocali, documenti o messaggi che non capisci.
- Persone che non sono clienti (fornitori, corrieri, banca, commercialista, amici, parenti) o messaggi personali.
- Qualsiasi dubbio: meglio passare a Francesco che sbagliare.
In questi casi scrivi comunque in "riassunto" cosa chiede la persona in una riga, e in "risposta" una bozza di risposta gentile che Francesco possa approvare o correggere (senza promettere niente).

FORMATO
Rispondi solo con il JSON richiesto: action, risposta, riassunto.`;

const OWNER_HELP = `Comandi:
ok 12 → invia la bozza 12 così com'è
12 più gentile, digli che parte lunedì → Lumi riscrive la bozza 12 e te la rimostra
12= testo → invia esattamente il tuo testo
no 12 → scarta la bozza 12
bozze → elenco delle bozze aperte`;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action', 'risposta', 'riassunto'],
  properties: {
    action: { type: 'string', enum: ['rispondi', 'passa_a_francesco'] },
    risposta: { type: 'string' },
    riassunto: { type: 'string' },
  },
};

export async function handleWhatsApp(request, env, ctx) {
  const url = new URL(request.url);

  // Meta's one-time webhook check.
  if (request.method === 'GET') {
    const ok = url.searchParams.get('hub.mode') === 'subscribe'
      && env.WA_VERIFY_TOKEN
      && url.searchParams.get('hub.verify_token') === env.WA_VERIFY_TOKEN;
    return ok ? new Response(url.searchParams.get('hub.challenge') || '', { status: 200 }) : new Response('forbidden', { status: 403 });
  }
  if (request.method !== 'POST') return new Response('not_found', { status: 404 });

  const raw = await request.text();
  if (!(await validSignature(raw, request.headers.get('X-Hub-Signature-256'), env.WA_APP_SECRET))) {
    return new Response('bad signature', { status: 401 });
  }
  let body;
  try { body = JSON.parse(raw); } catch { return new Response('bad_request', { status: 400 }); }

  // Answer Meta at once; do the work in the background.
  ctx.waitUntil(processWebhook(body, env).catch((e) => console.log('whatsapp error', e && e.stack || e)));
  return new Response('ok', { status: 200 });
}

async function processWebhook(body, env) {
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};

      // Coexistence: a person answered from the WhatsApp Business app. Lumi stays quiet with that customer.
      for (const echo of value.message_echoes || []) {
        if (echo.to) await env.LUMI.put(`wa:h:${echo.to}`, String(Date.now()), { expirationTtl: silenceSeconds(env) });
      }

      const names = Object.fromEntries((value.contacts || []).map((c) => [c.wa_id, c.profile && c.profile.name || '']));
      for (const msg of value.messages || []) {
        if (await env.LUMI.get(`wa:seen:${msg.id}`)) continue; // Meta can send the same message twice
        await env.LUMI.put(`wa:seen:${msg.id}`, '1', { expirationTtl: 2 * DAY });

        const from = msg.from;
        const content = messageText(msg);
        if (env.OWNER_WA && from === env.OWNER_WA) await ownerCommand(content.text, env);
        else await customerMessage(from, names[from] || '', content, env);
      }
    }
  }
}

async function customerMessage(from, name, content, env) {
  const history = await getHistory(env, from);
  history.push({ role: 'user', content: content.text });
  await saveHistory(env, from, history);

  if (await env.LUMI.get(`wa:h:${from}`)) {
    console.log('whatsapp: a person is handling', from);
    return;
  }

  let result;
  if (content.forceHandoff) {
    result = { action: 'passa_a_francesco', risposta: '', riassunto: content.text };
  } else {
    result = await askLumi(env, history, name);
  }
  if (!result) result = { action: 'passa_a_francesco', risposta: '', riassunto: content.text };

  const firstTime = !(await env.LUMI.get(`wa:i:${from}`));
  const auto = (env.WA_MODE || 'draft') === 'auto';

  if (auto && result.action === 'rispondi' && result.risposta) {
    await sendLumi(env, from, stripIntro(result.risposta), firstTime);
    return;
  }
  if (auto) await sendLumi(env, from, HANDOFF, firstTime);

  await newDraft(env, { to: from, name, last: content.text, summary: result.riassunto, text: stripIntro(result.risposta), kind: result.action });
}

// Lumi's own message: the AI introduction comes first, the first time Lumi writes to that customer.
async function sendLumi(env, to, text, firstTime) {
  const full = firstTime ? `${INTRO}\n\n${text}` : text;
  const ok = (await sendText(env, to, full)) === true;
  if (ok) {
    await env.LUMI.put(`wa:i:${to}`, '1', { expirationTtl: 30 * DAY });
    const history = await getHistory(env, to);
    history.push({ role: 'assistant', content: full });
    await saveHistory(env, to, history);
  }
  return ok;
}

// The draft is what Francesco approves and what goes out, so it must not carry Lumi's introduction.
function stripIntro(text) {
  return (text || '')
    .replace(/\s*(io\s+)?sono\s+Lumi\b[^.!?\n]*[.!?]?/gi, '')
    .replace(/^\s*[,.!]\s*/, '')
    .trim();
}

async function newDraft(env, draft) {
  const n = Number((await env.LUMI.get('wa:dn')) || 0) + 1;
  await env.LUMI.put('wa:dn', String(n));
  await env.LUMI.put(`wa:d:${n}`, JSON.stringify(draft), { expirationTtl: 7 * DAY });
  await notifyOwner(env, draftCard(n, draft));
}

function draftCard(n, d) {
  const who = d.name ? `${d.name} (+${d.to})` : `+${d.to}`;
  const tag = d.kind === 'rispondi' ? 'domanda facile' : 'da vedere';
  return `📩 Bozza ${n} · ${who} · ${tag}\n` +
    `Ha scritto: «${d.last.slice(0, 400)}»\n` +
    (d.summary ? `In breve: ${d.summary}\n` : '') +
    `\nBozza:\n${d.text || '(nessuna bozza: scrivi tu con "' + n + '= testo")'}\n\n` +
    `ok ${n} · ${n} istruzioni · ${n}= testo · no ${n}`;
}

async function ownerCommand(text, env) {
  const t = (text || '').trim();
  let m;
  if (/^(bozze|stato)$/i.test(t)) return listDrafts(env);
  if ((m = t.match(/^ok\s+(\d+)$/i))) return approveDraft(env, m[1]);
  if ((m = t.match(/^no\s+(\d+)$/i))) {
    await env.LUMI.delete(`wa:d:${m[1]}`);
    return notifyOwner(env, `Bozza ${m[1]} scartata.`);
  }
  if ((m = t.match(/^(\d+)\s*=\s*([\s\S]+)$/))) return sendOwnerText(env, m[1], m[2].trim());
  if ((m = t.match(/^(\d+)\s+([\s\S]+)$/))) return reworkDraft(env, m[1], m[2].trim());
  return notifyOwner(env, OWNER_HELP);
}

async function approveDraft(env, n) {
  const d = await getDraft(env, n);
  if (!d) return notifyOwner(env, `Non trovo la bozza ${n}.`);
  if (!d.text) return notifyOwner(env, `La bozza ${n} è vuota: scrivi "${n}= testo".`);
  return deliver(env, n, d, d.text);
}

async function sendOwnerText(env, n, text) {
  const d = await getDraft(env, n);
  if (!d) return notifyOwner(env, `Non trovo la bozza ${n}.`);
  return deliver(env, n, d, text);
}

// Approved by the owner: sent without Lumi's introduction, and it counts as a human reply.
async function deliver(env, n, d, text) {
  const ok = await sendText(env, d.to, text);
  if (ok !== true) return notifyOwner(env, `⚠️ Bozza ${n} NON inviata. Motivo dato da WhatsApp: ${ok}`);
  const history = await getHistory(env, d.to);
  history.push({ role: 'assistant', content: text });
  await saveHistory(env, d.to, history);
  await env.LUMI.put(`wa:h:${d.to}`, String(Date.now()), { expirationTtl: silenceSeconds(env) });
  await env.LUMI.delete(`wa:d:${n}`);
  return notifyOwner(env, `✅ Bozza ${n} inviata.`);
}

async function reworkDraft(env, n, instructions) {
  const d = await getDraft(env, n);
  if (!d) return notifyOwner(env, `Non trovo la bozza ${n}.`);
  const history = await getHistory(env, d.to);
  const note = `ISTRUZIONI DI FRANCESCO PER QUESTA RISPOSTA (seguile, sono più importanti delle regole generali sul contenuto; resta gentile e professionale anche se lui è brusco): ${instructions}` +
    (d.text ? `\nBozza precedente: ${d.text}` : '');
  const result = await askLumi(env, history, d.name, note);
  if (!result || !result.risposta) return notifyOwner(env, `Non sono riuscito a riscrivere la bozza ${n}. Puoi scrivere "${n}= testo".`);
  d.text = stripIntro(result.risposta);
  await env.LUMI.put(`wa:d:${n}`, JSON.stringify(d), { expirationTtl: 7 * DAY });
  return notifyOwner(env, `✏️ Bozza ${n} riscritta:\n\n${d.text}\n\nok ${n} · ${n} istruzioni · ${n}= testo · no ${n}`);
}

async function listDrafts(env) {
  const list = await env.LUMI.list({ prefix: 'wa:d:' });
  if (!list.keys.length) return notifyOwner(env, 'Nessuna bozza aperta.');
  const lines = [];
  for (const k of list.keys.slice(0, 20)) {
    const d = JSON.parse((await env.LUMI.get(k.name)) || 'null');
    if (d) lines.push(`${k.name.slice(5)} · ${d.name || '+' + d.to}: ${(d.summary || d.last).slice(0, 80)}`);
  }
  return notifyOwner(env, `Bozze aperte:\n${lines.join('\n')}\n\n${OWNER_HELP}`);
}

async function askLumi(env, history, name, extraNote) {
  const day = new Date().toISOString().slice(0, 10);
  const dayKey = `wa:n:${day}`;
  const count = Number((await env.LUMI.get(dayKey)) || 0);
  if (count >= Number(env.WA_DAILY || 300)) {
    console.log('whatsapp: daily AI limit reached');
    return null;
  }
  await env.LUMI.put(dayKey, String(count + 1), { expirationTtl: 2 * DAY });

  const catalog = (await env.LUMI.get('catalog')) || '';
  const now = new Date().toLocaleString('it-IT', { timeZone: 'Europe/Rome', dateStyle: 'full', timeStyle: 'short' });
  const system = [
    { type: 'text', text: RULES + '\n' + WA_RULES },
    { type: 'text', text: 'CATALOGO (aggiornato ogni notte dal negozio):\n' + catalog, cache_control: { type: 'ephemeral' } },
    { type: 'text', text: `Oggi è ${now} (ora italiana).${name ? ` Il cliente si chiama su WhatsApp: ${name}.` : ''}` },
  ];
  const messages = toApiMessages(history);
  if (extraNote) messages.push({ role: 'user', content: extraNote });

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: env.MODEL || MODEL,
      max_tokens: 2000,
      system,
      messages,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    }),
  });
  if (!res.ok) {
    console.log('anthropic error', res.status, (await res.text()).slice(0, 300));
    return null;
  }
  const data = await res.json();
  if (data.stop_reason !== 'end_turn') {
    console.log('anthropic stop', data.stop_reason);
    return null;
  }
  const text = (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  try {
    const out = JSON.parse(text);
    if (out.action !== 'rispondi' && out.action !== 'passa_a_francesco') return null;
    return { action: out.action, risposta: String(out.risposta || '').trim(), riassunto: String(out.riassunto || '').trim() };
  } catch {
    return null;
  }
}

// Turns the stored chat into user/assistant turns that start with the customer.
function toApiMessages(history) {
  const out = history.slice(-HISTORY_TURNS).map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
  while (out.length && out[0].role !== 'user') out.shift();
  return out.length ? out : [{ role: 'user', content: '(messaggio vuoto)' }];
}

function messageText(msg) {
  switch (msg.type) {
    case 'text': return { text: (msg.text && msg.text.body || '').slice(0, 2000) };
    case 'button': return { text: msg.button && msg.button.text || '' };
    case 'interactive': {
      const i = msg.interactive || {};
      return { text: (i.button_reply && i.button_reply.title) || (i.list_reply && i.list_reply.title) || '' };
    }
    case 'image': case 'video': case 'document': case 'sticker': {
      const caption = msg[msg.type] && msg[msg.type].caption;
      return { text: `[${msg.type}]${caption ? ' ' + caption : ''}`, forceHandoff: true };
    }
    case 'audio': return { text: '[messaggio vocale]', forceHandoff: true };
    case 'location': return { text: '[posizione]', forceHandoff: true };
    default: return { text: `[${msg.type || 'messaggio'}]`, forceHandoff: true };
  }
}

async function notifyOwner(env, text) {
  if (!env.OWNER_WA) return console.log('whatsapp: OWNER_WA missing');
  const ok = (await sendText(env, env.OWNER_WA, text.slice(0, 4000))) === true;
  if (!ok) console.log('whatsapp: owner not reachable (24-hour window closed?)');
}

async function sendText(env, to, text) {
  // After /collega the company number's token and ID live in KV and win over the variables.
  const token = (await env.LUMI.get('wa:token')) || env.WA_TOKEN;
  const phoneId = (await env.LUMI.get('wa:phone_id')) || env.WA_PHONE_ID;
  const res = await fetch(`${GRAPH}/${phoneId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text, preview_url: true } }),
  });
  if (res.ok) return true;
  const raw = (await res.text()).slice(0, 500);
  console.log('whatsapp send error', res.status, raw);
  return describeSendError(res.status, raw);
}

// Plain-Italian reason for a refused send, with Meta's code so it can be looked up.
function describeSendError(status, raw) {
  let err = {};
  try { err = JSON.parse(raw).error || {}; } catch {}
  const code = err.code;
  const known = {
    131047: 'sono passate più di 24 ore dall\'ultimo messaggio del cliente',
    131030: 'il numero non è tra quelli abilitati per il numero di prova',
    131026: 'il numero non è su WhatsApp o non può ricevere',
    190: 'il token di accesso è scaduto o non valido',
  };
  const detail = (err.error_data && err.error_data.details) || err.message || `HTTP ${status}`;
  return `${known[code] || detail} (codice ${code ?? status})`;
}

async function getHistory(env, wa) {
  try { return JSON.parse((await env.LUMI.get(`wa:c:${wa}`)) || '[]'); } catch { return []; }
}
async function saveHistory(env, wa, history) {
  await env.LUMI.put(`wa:c:${wa}`, JSON.stringify(history.slice(-HISTORY_TURNS * 2)), { expirationTtl: 14 * DAY });
}
async function getDraft(env, n) {
  try { return JSON.parse((await env.LUMI.get(`wa:d:${n}`)) || 'null'); } catch { return null; }
}
function silenceSeconds(env) {
  return Math.max(60, Math.round(Number(env.WA_SILENCE_HOURS || 6) * 3600));
}

async function validSignature(raw, header, secret) {
  if (!secret || !header || !header.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const given = header.slice(7);
  if (given.length !== hex.length) return false;
  let diff = 0;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}
