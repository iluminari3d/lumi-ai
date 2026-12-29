// Connect the company WhatsApp number to Lumi (Meta Embedded Signup, WhatsApp Business app
// "coexistence": the number stays in the WhatsApp Business app on the phone).
//
// GET  /collega        page with the "Collega WhatsApp" button (Facebook pop-up by Meta)
// POST /collega/fine   the page sends here the code and the IDs Meta gives at the end
//
// At the end the worker:
// - swaps the code for a business token (only our app and secret can do this),
// - accepts it only for our business portfolio (WA_BUSINESS_ID),
// - subscribes our app to the webhooks of that WhatsApp Business Account,
// - saves token, phone number ID and account ID in KV, where /whatsapp reads them first
//   (they replace WA_TOKEN and WA_PHONE_ID; nobody has to copy the token anywhere).
//
// Variables: WA_APP_ID, WA_ES_CONFIG_ID (Facebook Login for Business configuration),
//            WA_BUSINESS_ID. Secret: WA_APP_SECRET (already there).
const GRAPH = 'https://graph.facebook.com/v25.0';

export async function handleConnect(request, env) {
  const url = new URL(request.url);
  if (url.pathname === '/collega' && request.method === 'GET') return page(env);
  if (url.pathname === '/collega/fine' && request.method === 'POST') return finish(request, env);
  return new Response('not found', { status: 404 });
}

function page(env) {
  if (!env.WA_APP_ID || !env.WA_ES_CONFIG_ID) {
    return html('<p>Manca la configurazione (WA_APP_ID o WA_ES_CONFIG_ID).</p>', 500);
  }
  return html(`
<h1>Collega il WhatsApp di I Luminari 3D a Lumi</h1>
<p>Premi il pulsante e segui la finestra di Meta. Alla fine ti chiede di confermare sul telefono,
nell'app WhatsApp Business, con il codice QR. Il numero resta nell'app.</p>
<button id="go">Collega WhatsApp</button>
<p id="out"></p>
<script>
  let session = null;
  const out = document.getElementById('out');
  window.addEventListener('message', (ev) => {
    if (!/(^|\\.)facebook\\.com$/.test(new URL(ev.origin).hostname)) return;
    try {
      const d = JSON.parse(ev.data);
      if (d.type === 'WA_EMBEDDED_SIGNUP') {
        session = d;
        if (d.event === 'CANCEL') out.textContent = 'Annullato da Meta al passo: ' + (d.data && d.data.current_step || '?');
        if (d.event === 'ERROR') out.textContent = 'Errore di Meta: ' + (d.data && d.data.error_message || '?');
      }
    } catch (e) {}
  });
  window.fbAsyncInit = () => FB.init({ appId: ${JSON.stringify(env.WA_APP_ID)}, autoLogAppEvents: true, xfbml: true, version: 'v25.0' });
  document.getElementById('go').onclick = () => {
    out.textContent = 'Finestra di Meta aperta...';
    FB.login((resp) => {
      if (!resp.authResponse || !resp.authResponse.code) { out.textContent = 'Nessun codice da Meta: collegamento non finito.'; return; }
      // The session event can arrive just after the login callback.
      setTimeout(async () => {
        out.textContent = 'Salvo il collegamento...';
        const r = await fetch('/collega/fine', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: resp.authResponse.code, session }) });
        out.textContent = await r.text();
      }, 1500);
    }, {
      config_id: ${JSON.stringify(env.WA_ES_CONFIG_ID)},
      response_type: 'code',
      override_default_response_type: true,
      extras: { setup: {}, featureType: 'whatsapp_business_app_onboarding', sessionInfoVersion: '3' },
    });
  };
</script>
<script async defer crossorigin="anonymous" src="https://connect.facebook.net/it_IT/sdk.js"></script>`);
}

async function finish(request, env) {
  let body;
  try { body = await request.json(); } catch { return text('Richiesta non valida.', 400); }
  const code = String(body.code || '');
  const data = (body.session && body.session.data) || {};
  const wabaId = String(data.waba_id || '');
  const phoneId = String(data.phone_number_id || '');
  const businessId = String(data.business_id || '');
  if (!code || !/^\d+$/.test(wabaId) || !/^\d+$/.test(phoneId)) {
    return text('Meta non ha mandato tutti i dati (codice, account o numero). Niente è stato cambiato.', 400);
  }
  if (env.WA_BUSINESS_ID && businessId && businessId !== env.WA_BUSINESS_ID) {
    return text('Questo non è il portafoglio di I Luminari: niente è stato cambiato.', 403);
  }

  const q = new URLSearchParams({ client_id: env.WA_APP_ID, client_secret: env.WA_APP_SECRET, code });
  const tokRes = await fetch(`${GRAPH}/oauth/access_token?${q}`);
  const tok = await tokRes.json().catch(() => ({}));
  if (!tok.access_token) {
    console.log('collega: token exchange failed', tokRes.status, JSON.stringify(tok.error || {}));
    return text('Meta non ha dato il permesso di accesso. Niente è stato cambiato.', 502);
  }

  // The account must really belong to our portfolio (checked with the new token).
  if (env.WA_BUSINESS_ID) {
    const ownerRes = await fetch(`${GRAPH}/${wabaId}?fields=owner_business_info`, {
      headers: { Authorization: `Bearer ${tok.access_token}` },
    });
    const owner = await ownerRes.json().catch(() => ({}));
    const ownerId = owner.owner_business_info && owner.owner_business_info.id;
    if (ownerId && ownerId !== env.WA_BUSINESS_ID) {
      return text('Questo account WhatsApp non è di I Luminari: niente è stato cambiato.', 403);
    }
  }

  const subRes = await fetch(`${GRAPH}/${wabaId}/subscribed_apps`, {
    method: 'POST', headers: { Authorization: `Bearer ${tok.access_token}` },
  });
  const sub = await subRes.json().catch(() => ({}));

  await env.LUMI.put('wa:token', tok.access_token);
  await env.LUMI.put('wa:phone_id', phoneId);
  await env.LUMI.put('wa:waba_id', wabaId);
  await env.LUMI.put('wa:connected_at', new Date().toISOString());
  console.log('collega: connected', wabaId, phoneId, 'subscribed', JSON.stringify(sub));

  return text(sub.success
    ? 'Fatto: il numero è collegato a Lumi. Puoi chiudere questa pagina.'
    : 'Numero salvato, ma l\'iscrizione ai messaggi non è riuscita: avvisa Claude.');
}

function html(body, status = 200) {
  return new Response(`<!doctype html><html lang="it"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Collega WhatsApp · Lumi</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:40px auto;padding:0 16px;line-height:1.5}
button{font-size:18px;padding:12px 20px;border-radius:8px;border:0;background:#1877f2;color:#fff;cursor:pointer}</style>
</head><body>${body}</body></html>`, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

function text(msg, status = 200) {
  return new Response(msg, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}
