#!/usr/bin/env node
// repo-check: finds the security mistakes this owner's repos have actually made. No dependencies.
//
//   node repo-check.mjs [folder] [--json]      exit 0 = clean, 1 = something to fix, 2 = couldn't run
//
// It reads files git tracks. It is a tripwire, not an audit: a clean run means none of these known
// mistakes are present, nothing more. Pair it with gitleaks (secrets in history) and osv-scanner
// (vulnerable packages); templates/security.yml runs all three.
//
// Meant to be open? Say why. Either in the code, just above the line:
//   // public-route: anyone may read this; it returns a count and nothing else
//   // check-ok(hardcoded-secret): test fixture
// or in .repo-check.json at the top of the repo, where a reason is required:
//   { "ignore": ["examples/"], "accept": { "open-route api/stats.js": "public count, no personal data" } }
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname, basename, resolve } from 'node:path';

const args = process.argv.slice(2);
const root = resolve(args.find((a) => !a.startsWith('--')) || '.');
let files;
try {
  files = execFileSync('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 1 << 28 }).toString().split('\0').filter(Boolean);
} catch { console.error(`repo-check: ${root} is not a git repository`); process.exit(2); }

let config = {};
if (existsSync(join(root, '.repo-check.json'))) {
  try { config = JSON.parse(readFileSync(join(root, '.repo-check.json'), 'utf8')); } catch (e) { console.error(`repo-check: .repo-check.json is not valid JSON: ${e.message}`); process.exit(2); }
}
const accept = config.accept || {};
for (const [k, why] of Object.entries(accept)) if (typeof why !== 'string' || why.trim().length < 10) { console.error(`repo-check: "${k}" needs a real reason in .repo-check.json`); process.exit(2); }
const used = new Set();
files = files.filter((f) => !(config.ignore || []).some((p) => f.startsWith(p)));

const CODE = /\.(js|mjs|cjs|jsx|ts|tsx)$/;
const SKIP = /(^|\/)(node_modules|dist|build|\.next|out|vendor|coverage)\/|\.min\.js$|\.umd\.js$/;
const TEST = /(^|\/)(tests?|__tests__|fixtures|evals|e2e)\/|\.(test|spec)\.\w+$/;
const found = [];
const cache = new Map();
const read = (f) => {
  if (!cache.has(f)) {
    let t = '';
    try { if (statSync(join(root, f)).size < 1.5e6) t = readFileSync(join(root, f), 'utf8'); } catch { /* deleted or a symlink */ }
    cache.set(f, t);
  }
  return cache.get(f);
};
const lineOf = (text, i) => text.slice(0, i).split('\n').length;
function report(rule, f, i, why, fix) {
  const text = read(f), n = i == null ? 1 : lineOf(text, i);
  const near = text.split('\n').slice(Math.max(0, n - 3), n).join('\n');
  if (near.includes(`check-ok(${rule})`)) return;
  if (accept[`${rule} ${f}`]) { used.add(`${rule} ${f}`); return; }
  if (!found.some((x) => x.rule === rule && x.file === f && x.line === n)) found.push({ rule, file: f, line: n, why, fix });
}
function each(rule, f, re, why, fix, keep = () => true) {
  for (const m of read(f).matchAll(re)) if (keep(m)) report(rule, f, m.index, why, fix);
}
// Comments would otherwise count as proof that a route checks something.
const code = (f) => read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');

// 1. Real env files in git. Untracking one later doesn't help: it stays in the history.
for (const f of files) {
  if (/(^|\/)\.env(\.[\w.-]+)?$/.test(f) && !/example|sample|template/.test(f) && !SKIP.test(f)) {
    // Browser-safe values are fine to publish. Anything else, or an env file named for secrets, is not.
    const risky = read(f).split('\n').filter((l) => /^\s*[A-Z][A-Z0-9_]*\s*=/.test(l) && !/^\s*(NEXT_PUBLIC_|VITE_|PUBLIC_)/.test(l) && !/^\s*SUPABASE_(URL|PUBLISHABLE_KEY|ANON_KEY|PROJECT_ID)=/.test(l));
    if (risky.length) report('env-in-git', f, null, 'a settings file with non-public values is tracked by git', 'git rm --cached it, add .env* to .gitignore, and revoke every key it ever held');
  }
}

const src = files.filter((f) => CODE.test(f) && !SKIP.test(f) && !TEST.test(f));
for (const f of src) {
  // 2. Passwords and keys written in code.
  each('hardcoded-secret', f, /\b(?:const|let|var|export const)\s+(\w*(?:password|passwd|_pw|gate_pw|admin_key|secret|cookie_value|ask_token|api_key)\w*)\s*(?::\s*string)?\s*=\s*(["'`])([^"'`\s$]{5,})\2/gi,
    'a password or key is written in the code', 'read it from an environment variable and refuse to run without it',
    (m) => !/^(?:your|xxx|changeme|placeholder|https?:|\/|\.|process|--|[a-z]+[-_.](?:session|cookie|token|gate|key|secret)$)/i.test(m[3]) && !/(name|header|param|field|label|env|path|url|cookie|storage|prefix|placeholder)$/i.test(m[1]) && !/^[A-Z][A-Z0-9_]+$/.test(m[3]));
  each('hardcoded-secret', f, /\b(?:pw|pass|password|pwd|passcode)\s*===?\s*(["'])([^"']{4,})\1/gi, 'the password is compared in code, so anyone who can read the code has it', 'check it on the server against an environment variable');

  // 3. Secret checks that let everyone in when the setting is missing.
  each('fails-open', f, /if\s*\(\s*process\.env\.(\w*(?:SECRET|TOKEN|PASSWORD|KEY)\w*)\s*&&[^)\n]*!==/g, 'if this setting is missing, the check is skipped and everyone gets in', 'refuse when it is missing: if (!secret || given !== secret) return 401');
  each('fails-open', f, /!==\s*`Bearer \$\{process\.env\.\w+\}`/g, 'if this setting is missing, "Bearer undefined" is the password', 'check that the setting exists first, or use a shared isCron() helper', (m) => !new RegExp(`!\\s*process\\.env\\.${m[0].match(/env\.(\w+)/)[1]}`).test(read(f).slice(Math.max(0, m.index - 250), m.index)));
  for (const m of read(f).matchAll(/(?:const|let)\s+(\w+)\s*=\s*process\.env\.\w*(?:SECRET|TOKEN|PASSWORD)\w*(?:\s*\|\|\s*process\.env\.\w+)*\s*;/g)) {
    const after = read(f).slice(m.index + m[0].length, m.index + m[0].length + 260), v = m[1];
    const at = m.index + m[0].length;
    const open = after.match(new RegExp(`if\\s*\\(\\s*${v}\\s*\\)\\s*\\{[\\s\\S]{0,160}(?:401|403|[Uu]nauthori[sz]ed)`));
    if (open) report('fails-open', f, at + open.index, 'the check only runs if the setting exists, so a missing setting opens the route', `use: if (!${v} || given !== ${v}) return 401`);
    const bare = after.match(new RegExp(`if\\s*\\(\\s*[\\w.?\\[\\]"']*(?:query|headers|params|body|given|token)[^\\n&|]*!==\\s*${v}\\s*\\)`));
    if (bare) report('fails-open', f, at + bare.index, 'undefined !== undefined is false, so a missing setting opens the route', `use: if (!${v} || given !== ${v}) return 401`);
  }

  // 5. Secrets named so the build ships them to the browser.
  each('secret-in-browser', f, /\b(?:NEXT_PUBLIC|VITE|PUBLIC|REACT_APP)_\w*(?:SECRET|SERVICE_ROLE|PASSWORD|PRIVATE)\w*/g, 'this prefix puts the value in the browser bundle', 'drop the prefix and use it on the server only');
}

// 4. A gate that trusts a header or ?param for merely being there.
const gates = files.filter((f) => /(^|\/)(middleware|proxy)\.(js|mjs|ts)$/.test(f) && !SKIP.test(f) && !TEST.test(f));
for (const f of gates) {
  each('trusts-presence', f, /(?:headers\.has\(\s*["']authorization["']|searchParams\.has\(\s*["'](?:secret|token|key)["'])/gi, 'the gate opens for any request that carries this, whatever its value', 'compare the whole value with the secret here, in the gate');
}

// 6. Routes nobody checks. A site-wide gate covers them; so does a check in the file.
const isRoute = (f) => /(^|\/)app\/(.*\/)?route\.(js|ts|tsx)$/.test(f) || /(^|\/)pages\/api\/.*\.(js|ts|tsx)$/.test(f) || (/(^|\/)api\/[^_][^/]*(\/[^_][^/]*)*\.(js|mjs|ts)$/.test(f) && !/(^|\/)(app|src)\//.test(f)); // in an app folder only route.* is served
const appRoot = (f) => { // nearest folder with a package.json or vercel.json
  let d = dirname(f);
  while (d !== '.' && !existsSync(join(root, d, 'package.json')) && !existsSync(join(root, d, 'vercel.json'))) d = dirname(d);
  return d;
};
const gateFor = (dir) => gates.find((g) => [dir, join(dir, 'src')].includes(dirname(g)) && /401|403|503|redirect/i.test(read(g)));
const CHECKS = /timingSafeEqual|constructEvent|verify\w*(?:Signature|Token|Session|Auth|Webhook|Request)|secretMatches|\b(?:is|check|has|require|assert|ensure|get|with|verify)\w*(?:Auth|Admin|Cron|Webhook|Session|User|Access|Signed|Owner|Member|Gate|Account|Identity|Password|Token)\w*\s*\(|\b\w*(?:Caller|KeyMatches|SecretMatches)\s*\(|\bguard\w*\(|authed\w*\(|auth\(\)|auth\.getUser|passwordOk|hookToken|(?:!==|===)\s*(?:`Bearer|process\.env\.|\w*[sS]ecret\b)/;
for (const f of src.filter(isRoute)) {
  const c = code(f);
  if (!/export\s+(?:default|(?:async\s+)?function\s+(?:GET|POST|PUT|PATCH|DELETE)|const\s+(?:GET|POST|PUT|PATCH|DELETE))|module\.exports/.test(c)) continue;
  if (/public-route:\s*\S+/.test(read(f)) || CHECKS.test(c) || gateFor(appRoot(f))) continue;
  const writes = /\b(?:POST|PUT|PATCH|DELETE)\b/.test(c), spends = /anthropic|openrouter|openai|fal\.|resend|apify/i.test(c);
  report('open-route', f, null, `anyone can call this${writes ? ', and it accepts changes' : ''}${spends ? ', and it uses a paid service' : ''}`, 'check the caller at the top of the handler, add the site gate, or explain with // public-route: <why>');
}

// 7. Tools for this machine only, listening to the whole network.
for (const f of src.filter((x) => /WebSocketServer|createServer/.test(read(x)))) {
  if (gateFor(appRoot(f))) continue;
  each('open-listener', f, /\.listen\(\s*(?:PORT|port|\d{2,5}|\+?process\.env\.PORT[^,)]*|Number\([^)]*\))\s*(?:\)|,\s*(?:\(|function|async))/g, 'with no address given this listens to the whole network, and any website can open a WebSocket to it', "listen on '127.0.0.1' and refuse unknown Host and Origin headers");
}

// 8. Installs nobody can reproduce.
for (const f of files.filter((x) => basename(x) === 'package.json' && !SKIP.test(x) && !TEST.test(x))) {
  let p; try { p = JSON.parse(read(f)); } catch { continue; }
  const d = dirname(f), locks = ['package-lock.json', 'bun.lock', 'bun.lockb', 'pnpm-lock.yaml', 'yarn.lock'];
  const has = (dir) => locks.some((l) => files.includes(dir === '.' ? l : `${dir}/${l}`));
  if (Object.keys(p.dependencies || {}).length && !has(d) && !has('.')) report('no-lockfile', f, null, 'dependencies with no lockfile: each install can fetch something different', 'commit the lockfile');
}

// An exception nobody needs any more is a hole waiting for the next edit.
for (const k of Object.keys(accept)) if (!used.has(k)) found.push({ rule: 'stale-exception', file: '.repo-check.json', line: 1, why: `"${k}" no longer matches anything`, fix: 'delete that line' });

if (args.includes('--json')) console.log(JSON.stringify(found, null, 2));
else {
  for (const x of found) console.log(`${x.file}:${x.line}  [${x.rule}]\n  ${x.why}\n  fix: ${x.fix}`);
  console.log(found.length ? `\n${found.length} to fix. Known mistakes only: a clean run is not an audit.` : `repo-check: clean (${src.length} code files). Known mistakes only: this is not an audit.`);
}
process.exit(found.length ? 1 : 0);
