// Server-side password gate for the whole site: pages, data files and API.
// Next.js proxy (called middleware before Next 16; no deps). Runs before the cache, so nothing is
// served without a valid session cookie. Template: ~/.claude/skills/client-tool-lockdown.
//
// Password, in order of preference:
//   1. SITE_PASSWORD env var (plain; set in Vercel for Production + Preview).
//   2. VERIFIER below: a PBKDF2-SHA256 verifier, for keeping an existing password whose
//      plaintext you don't have, or when you can't set env on the project.
// Session cookies are signed with SESSION_SECRET (env) when set, otherwise with a key derived
// from the password/verifier. Rotating either revokes every session. No password => 503.

const SITE_NAME = 'VCCP Media'; // shown on the login page; keep it generic, not the client name
const COOKIE = 'pulse_session';
const LOGIN_PATH = '/__login';
const TTL_SECONDS = 12 * 60 * 60;
// Paths that must work without a session because they authenticate themselves
// (e.g. cron endpoints checking CRON_SECRET, webhooks). Keep this list short.
// Never add a rule here that trusts a header or ?param just for being present: check its value,
// as isMachineCall() does. A client tool had that hole in Dec 2026.
const PUBLIC_PREFIXES = [];
const VERIFIER = null; // { salt: '<hex>', iterations: 310000, hash: '<hex>' }

export const config = {
  // Must be literals: Vercel parses this statically at build time.
  matcher: ['/', '/:path*'],
};

const enc = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex) => new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));

async function hmacHex(key, message) {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', k, enc.encode(message)));
}

async function pbkdf2Hex(password, { salt, iterations }) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return toHex(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: fromHex(salt), iterations, hash: 'SHA-256' }, key, 256));
}

// Compare HMAC digests, not the raw strings, so timing doesn't leak anything.
async function safeEqual(a, b) {
  const nonce = crypto.randomUUID();
  const [x, y] = await Promise.all([hmacHex(nonce, a), hmacHex(nonce, b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

function authConfig() {
  const password = process.env.SITE_PASSWORD;
  if (password) {
    return { check: (attempt) => safeEqual(attempt, password), signingKey: process.env.SESSION_SECRET || password };
  }
  if (VERIFIER) {
    return {
      check: async (attempt) => safeEqual(await pbkdf2Hex(attempt, VERIFIER), VERIFIER.hash),
      signingKey: process.env.SESSION_SECRET || `verifier|${VERIFIER.salt}|${VERIFIER.hash}`,
    };
  }
  return null;
}

// Vercel Cron and GitHub Actions send Authorization: Bearer <CRON_SECRET>. Only an exact match on
// /api/* skips the password, and an unset secret matches nothing.
async function isMachineCall(request, url) {
  const secret = process.env.CRON_SECRET;
  const given = request.headers.get('authorization');
  return Boolean(secret && given && url.pathname.startsWith('/api/') && (await safeEqual(given, `Bearer ${secret}`)));
}

async function sign(key, exp) {
  return `${exp}.${await hmacHex(key, `site-session|${exp}`)}`;
}

async function hasValidSession(request, key) {
  const cookie = request.headers.get('cookie') || '';
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!match) return false;
  const [exp] = match[1].split('.');
  if (!/^\d+$/.test(exp) || Number(exp) < Date.now() / 1000) return false;
  return safeEqual(match[1], await sign(key, exp));
}

// Only same-site paths, so the login form can't be used as an open redirect.
function safeNext(value) {
  const next = String(value || '/');
  return next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') ? next : '/';
}

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

const baseHeaders = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

function loginPage(status, message, next) {
  const html = `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive"><title>${SITE_NAME}</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;background:#FFC931;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#1A1A1A}
form{width:100%;max-width:380px;background:#fff;border:1.5px solid #000;padding:36px 32px 28px;display:flex;flex-direction:column;gap:14px}
.eyebrow{font-size:.78rem;font-weight:600;letter-spacing:.14em;text-transform:uppercase}
h1{margin:0;font-size:1.5rem;font-weight:500;color:#000;letter-spacing:-.01em}
p{margin:0;color:rgba(0,0,0,.55)}
.row{display:flex;gap:8px}
input{flex:1;min-width:0;padding:10px 12px;border:1px solid #000;font:inherit;outline:none}
input:focus{box-shadow:0 0 0 3px #FFEDBB}
button{padding:10px 18px;border:1px solid #000;background:#000;color:#fff;font:inherit;font-weight:600;cursor:pointer}
.error{min-height:1.2em;font-size:.8rem;color:#B00020}
</style></head><body>
<form method="post" action="${LOGIN_PATH}">
  <span class="eyebrow">${SITE_NAME}</span>
  <h1>Private</h1>
  <p>Enter password to continue</p>
  <input type="hidden" name="next" value="${escapeHtml(next)}">
  <div class="row">
    <input type="password" name="password" placeholder="Password" autocomplete="current-password" aria-label="Password" autofocus required>
    <button type="submit">Enter</button>
  </div>
  <p class="error" role="alert">${message}</p>
</form>
</body></html>`;
  return new Response(html, {
    status,
    headers: {
      ...baseHeaders,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

export default async function proxy(request) {
  const url = new URL(request.url);

  // Tell crawlers to stay out entirely.
  if (url.pathname === '/robots.txt') {
    return new Response('User-agent: *\nDisallow: /\n', {
      headers: { ...baseHeaders, 'Cache-Control': 'public, max-age=3600', 'Content-Type': 'text/plain' },
    });
  }
  if ((await isMachineCall(request, url)) || PUBLIC_PREFIXES.some((p) => url.pathname === p || url.pathname.startsWith(p + '/'))) {
    return new Response(null, { headers: { 'X-Robots-Tag': baseHeaders['X-Robots-Tag'], 'x-middleware-next': '1' } });
  }

  const auth = authConfig();
  if (!auth) return loginPage(503, 'This site is not available yet.', '/');

  if (url.pathname === LOGIN_PATH) {
    if (request.method !== 'POST') return loginPage(401, '', '/');
    const form = await request.formData().catch(() => null);
    const attempt = String(form?.get('password') ?? '');
    const next = safeNext(form?.get('next'));
    if (!attempt || !(await auth.check(attempt))) {
      // Slow down guessing a little; the real defence is a long password.
      await new Promise((r) => setTimeout(r, 750));
      return loginPage(401, 'Incorrect password', next);
    }
    const exp = Math.floor(Date.now() / 1000) + TTL_SECONDS;
    return new Response(null, {
      status: 303,
      headers: {
        ...baseHeaders,
        Location: new URL(next, request.url).href, // absolute: Next.js rejects a relative one
        'Set-Cookie': `${COOKIE}=${await sign(auth.signingKey, exp)}; Path=/; Max-Age=${TTL_SECONDS}; HttpOnly; Secure; SameSite=Lax`,
      },
    });
  }

  if (!(await hasValidSession(request, auth.signingKey))) {
    if (url.pathname.startsWith('/api/')) {
      return new Response(JSON.stringify({ error: 'unauthorised' }), {
        status: 401,
        headers: { ...baseHeaders, 'Content-Type': 'application/json' },
      });
    }
    return loginPage(401, '', url.pathname + url.search);
  }

  // Authenticated: let the request through, with no-cache/no-index headers on the response.
  return new Response(null, { headers: { ...baseHeaders, 'x-middleware-next': '1' } });
}
