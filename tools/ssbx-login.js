'use strict';
/**
 * SSB X: login con Discord en lugar del servidor de login de Pokémon Showdown.
 *
 * - /ssbx-login/discord   -> manda a Discord a autorizar (scope "identify", y "guilds" si se pide estar en un servidor).
 * - /ssbx-login/callback  -> Discord vuelve aquí; se crea una sesión (cookie HttpOnly) y se vuelve al cliente.
 * - /ssbx-login/action.php -> lo que pide el cliente de Showdown (upkeep, getassertion, logout, getteams).
 *
 * Cada nombre de Showdown queda ligado PARA SIEMPRE a la cuenta de Discord que lo elige (máx. MAX_NAMES por cuenta),
 * así nadie puede hacerse pasar por otro y los rangos de staff (config/usergroups.csv) van con la persona. Solo un ~ puede
 * soltarlo (/desvincular en el chat): el nombre queda bloqueado para todos y su dueño puede elegir otro.
 * Las "assertions" se firman con una clave propia; el servidor de combates solo acepta esa clave
 * (deploy/config.js lee config/ssbx-login-public.pem).
 *
 * - /ssbx-login/bot       -> login de Juanobot (server/juanobot): solo desde este mismo equipo y con su clave.
 *
 * Datos privados (fuera de los repos): SSBX_LOGIN_DIR o ../../private/ssbx-login
 *   config.json        { clientId, origins: ["https://...", "http://127.0.0.1:8080"], guildId? }
 *   discord-secret.txt el "Client Secret" de la aplicación de Discord (lo escribe discord-setup.ps1)
 *   signing-key.pem / public.pem  claves de firma (se crean solas con --init)
 *   bot-token.txt      la clave de Juanobot (se crea sola con --init)
 *   accounts.json, sessions.json  nombres ligados y sesiones (de estas solo se guarda el hash)
 *
 * Uso: require('./ssbx-login').handle(req, res) desde serve-local.js, o `node ssbx-login.js --init`.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const replays = require('./ssbx-replays');

const DIR = path.resolve(process.env.SSBX_LOGIN_DIR || path.join(__dirname, '../../private/ssbx-login'));
const DISCORD_API = process.env.SSBX_DISCORD_API || 'https://discord.com/api/v10';
const DISCORD_AUTHORIZE = process.env.SSBX_DISCORD_AUTHORIZE || 'https://discord.com/oauth2/authorize';
const PREFIX = '/ssbx-login/';
const SESSION_DAYS = 30;
const MAX_NAMES = 3;
const SID_COOKIE = 'ssbx_sid';
const STATE_COOKIE = 'ssbx_state';
const RESERVED = /^(guest|ssbx|admin|staff|server|system|moderator|mod|owner|juanobot)/;
/** Nombre de Juanobot, el bot del evento: solo lo firma la ruta /ssbx-login/bot (con su clave y desde este equipo). */
const BOT_NAME = 'Juanobot';

const file = name => path.join(DIR, name);
// Adónde se vuelve después de Discord. En local (http) se vuelve en modo prueba de login (ssbx-config.js).
const home = origin => (origin.startsWith('http:') ? `${origin}/?ssbxlogin` : `${origin}/`);

function readJSON(name, fallback) {
	try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); } catch { return fallback; }
}
function writeJSON(name, data) {
	const tmp = file(`${name}.${process.pid}.tmp`);
	fs.writeFileSync(tmp, JSON.stringify(data, null, '\t'), { mode: 0o600 });
	fs.renameSync(tmp, file(name));
}

/** Crea la carpeta, las claves de firma y una config de ejemplo si faltan. Devuelve la clave pública. */
function init() {
	fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
	if (!fs.existsSync(file('signing-key.pem'))) {
		const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
			modulusLength: 2048,
			publicKeyEncoding: { type: 'spki', format: 'pem' },
			privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
		});
		fs.writeFileSync(file('signing-key.pem'), privateKey, { mode: 0o600 });
		fs.writeFileSync(file('public.pem'), publicKey);
	}
	if (!fs.existsSync(file('config.json'))) {
		writeJSON('config.json', { clientId: '', origins: ['http://127.0.0.1:8080'], guildId: '' });
	}
	// Secreto que comparte con el servidor de combates (Config.servertoken) para que solo él suba replays.
	if (!fs.existsSync(file('server-token.txt'))) {
		fs.writeFileSync(file('server-token.txt'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
	}
	if (!fs.existsSync(file('bot-token.txt'))) {
		fs.writeFileSync(file('bot-token.txt'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
	}
	return fs.readFileSync(file('public.pem'), 'utf8');
}

let state = null;
function load() {
	if (state) return state;
	init();
	const sessions = readJSON('sessions.json', {});
	const now = Date.now();
	for (const [k, s] of Object.entries(sessions)) if (!s || s.expires < now) delete sessions[k];
	state = {
		privateKey: fs.readFileSync(file('signing-key.pem'), 'utf8'),
		accounts: readJSON('accounts.json', { names: {}, users: {} }),
		sessions,
	};
	return state;
}
// La config se lee en cada petición (así discord-setup.ps1 no obliga a reiniciar).
function config() {
	const c = readJSON('config.json', {});
	let secret = '';
	try { secret = fs.readFileSync(file('discord-secret.txt'), 'utf8').trim(); } catch {}
	return {
		clientId: String(c.clientId || '').trim(),
		secret,
		origins: Array.isArray(c.origins) ? c.origins.map(String) : [],
		guildId: String(c.guildId || '').trim(),
	};
}

const toID = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const escapeHTML = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const safeEqual = (a, b) => {
	const x = Buffer.from(String(a)), y = Buffer.from(String(b));
	return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function parseCookies(req) {
	const out = {};
	for (const part of String(req.headers.cookie || '').split(';')) {
		const i = part.indexOf('=');
		if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
	}
	return out;
}
/** El origen público de la petición, solo si está en la lista de config.json (si no, nada). */
function originOf(req, cfg) {
	const hosts = [String(req.headers.host || '').toLowerCase()];
	// Detrás de un proxy local (Tailscale Funnel, Caddy) el nombre público puede venir en X-Forwarded-Host.
	const remote = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
	if ((remote === '127.0.0.1' || remote === '::1') && req.headers['x-forwarded-host']) {
		hosts.push(String(req.headers['x-forwarded-host']).split(',')[0].trim().toLowerCase());
	}
	return cfg.origins.find(o => { try { return hosts.includes(new URL(o).host); } catch { return false; } }) || null;
}
function cookie(name, value, origin, maxAge, cookiePath = '/') {
	const secure = origin.startsWith('https:') ? '; Secure' : '';
	return `${name}=${value}; Path=${cookiePath}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
}

// Límite sencillo por IP (las peticiones del túnel llegan de 127.0.0.1 con la IP real en X-Forwarded-For).
const hits = new Map();
function clientIP(req) {
	const remote = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
	if (remote === '127.0.0.1' || remote === '::1') {
		const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
		if (xff.length) return xff[xff.length - 1];
	}
	return remote;
}
function limited(req, bucket, max) {
	const key = `${bucket}:${clientIP(req)}`;
	const now = Date.now();
	const entry = hits.get(key);
	if (!entry || entry.reset < now) {
		hits.set(key, { n: 1, reset: now + 60000 });
		if (hits.size > 5000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
		return false;
	}
	return ++entry.n > max;
}

const HEADERS = {
	'X-Content-Type-Options': 'nosniff',
	'X-Frame-Options': 'DENY',
	'Referrer-Policy': 'no-referrer',
	'Cache-Control': 'no-store',
};
function send(res, status, body, headers = {}) {
	res.writeHead(status, { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8', ...headers });
	res.end(body);
}
function page(res, status, title, text, origin) {
	const back = origin ? `<p><a href="${escapeHTML(origin)}/">Volver a SSB X</a></p>` : '';
	send(res, status, `<!DOCTYPE html><meta charset="utf-8"><title>${escapeHTML(title)}</title>` +
		`<body style="font-family:system-ui,sans-serif;background:#0a0a0b;color:#e8e8ea;padding:40px">` +
		`<h2>${escapeHTML(title)}</h2><p>${escapeHTML(text)}</p>${back}</body>`, {
		'Content-Type': 'text/html; charset=utf-8',
		'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
	});
}

function readBody(req, max = 8192) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on('data', c => {
			size += c.length;
			if (size > max) { reject(new Error('too big')); req.destroy(); return; }
			chunks.push(c);
		});
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		req.on('error', reject);
	});
}

/** Sesión de Discord de esta petición (o null). */
function sessionOf(req) {
	const sid = parseCookies(req)[SID_COOKIE];
	if (!sid || !/^[a-f0-9]{64}$/.test(sid)) return null;
	const s = load().sessions[hash(sid)];
	if (!s || s.expires < Date.now()) return null;
	return s;
}

/** Firma una assertion en el formato que comprueba el servidor (server/users.ts, validateToken). */
function assertion(challstr, userid) {
	// El cliente manda "keyid|desafío" (y su jQuery le pega detrás "|huella"); lo firmado es solo el desafío.
	const parts = String(challstr || '').split('|');
	const challenge = parts.length > 1 ? parts[1] : parts[0];
	if (!/^[a-f0-9]{16,512}$/.test(challenge)) return null;
	const data = `${challenge},${userid},2,${Math.floor(Date.now() / 1000)},ssbx`;
	const sig = crypto.createSign('RSA-SHA256').update(data).sign(load().privateKey, 'hex');
	return `${data};${sig}`;
}

/** Comprueba un nombre nuevo. Devuelve el error o ''. */
function nameError(name, userid) {
	if (!userid || !/[a-z]/.test(userid)) return 'El nombre tiene que tener al menos una letra.';
	if (userid.length > 18) return 'El nombre puede tener como mucho 18 letras o números.';
	if (name.length > 30 || /[|,;\u0000-\u001f\u007f]/.test(name)) return 'Ese nombre tiene caracteres no válidos.';
	if (RESERVED.test(userid)) return 'Ese nombre está reservado.';
	return '';
}

/** Suelta un nombre (o todos los de esa cuenta) y lo deja bloqueado. `antes` = de quién era, por si hay que devolverlo. */
function desvincular({ nombre, todos }) {
	const { accounts } = load();
	const userid = toID(nombre);
	const entry = Object.hasOwn(accounts.names, userid) ? accounts.names[userid] : null;
	if (!entry) return { error: 'Ese nombre no es de ninguna cuenta.' };
	if (entry.bloqueado) return { error: 'Ese nombre ya está desvinculado y bloqueado.' };
	const account = accounts.users[entry.discordId];
	const ids = todos ? account.names.slice() : [userid];
	for (const id of ids) {
		accounts.names[id] = { ...accounts.names[id], discordId: '', bloqueado: Date.now(), antes: entry.discordId };
	}
	account.names = account.names.filter(id => !ids.includes(id));
	if (ids.includes(account.last)) account.last = account.names[0] || '';
	writeJSON('accounts.json', accounts);
	return { nombres: ids.map(id => accounts.names[id].name), quedan: account.names.map(id => accounts.names[id].name) };
}
/** Deshace desvincular: el nombre vuelve a la cuenta que lo tenía. */
function vincular({ nombre }) {
	const { accounts } = load();
	const userid = toID(nombre);
	const entry = Object.hasOwn(accounts.names, userid) ? accounts.names[userid] : null;
	if (!entry?.bloqueado) return { error: 'Ese nombre no está desvinculado.' };
	const account = accounts.users[entry.antes];
	if (account.names.length >= MAX_NAMES) return { error: `Su dueño ya tiene ${MAX_NAMES} nombres. Desvincula antes otro.` };
	const { bloqueado, antes, ...rest } = entry;
	accounts.names[userid] = { ...rest, discordId: antes };
	account.names.push(userid);
	if (!account.last) account.last = userid;
	writeJSON('accounts.json', accounts);
	return { nombres: [entry.name], quedan: account.names.map(id => accounts.names[id].name) };
}

async function action(req, res, cfg, origin) {
	let params;
	const remote = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
	const fromLocalServer = req.method === 'POST' && (remote === '127.0.0.1' || remote === '::1') &&
		!req.headers['x-forwarded-for'] && !req.headers.origin;
	if (req.method === 'POST') {
		let body;
		// Las replays que manda el servidor de combates pueden ser grandes; del navegador solo cosas pequeñas.
		try { body = await readBody(req, fromLocalServer ? 16 * 1024 * 1024 : 8192); } catch { send(res, 413, ''); return; }
		params = new URLSearchParams(body);
	} else {
		params = new URL(req.url, 'http://x').searchParams;
	}
	// Peticiones del propio servidor de combates. Con su token (Config.servertoken) se guardan las replays
	// ("addreplay") y se sueltan nombres (/desvincular); lo demás (estadísticas...) se ignora.
	if (params.has('serverid') && params.has('json')) {
		let list = [];
		try { list = JSON.parse(params.get('json')); } catch {}
		if (!Array.isArray(list)) list = [];
		let token = '';
		try { token = fs.readFileSync(file('server-token.txt'), 'utf8').trim(); } catch {}
		const trusted = !!token && safeEqual(params.get('servertoken') || '', token);
		const out = list.map(r => {
			if (!trusted || !r) return null;
			if (fromLocalServer && r.act === 'ssbxdesvincular') return desvincular(r);
			if (fromLocalServer && r.act === 'ssbxvincular') return vincular(r);
			if (r.act !== 'addreplay') return null;
			const replayid = replays.save(r);
			return replayid ? { replayid } : null;
		});
		send(res, 200, ']' + JSON.stringify(out));
		return;
	}
	// Del navegador solo se aceptan peticiones de nuestro propio origen (contra CSRF; la cookie ya es SameSite=Lax).
	const reqOrigin = req.headers.origin;
	if (!origin || (reqOrigin && reqOrigin !== origin)) { send(res, 403, ';;Origen no permitido.'); return; }
	if (limited(req, 'action', 60)) { send(res, 429, ';;Demasiadas peticiones, espera un minuto.'); return; }

	const act = params.get('act');
	const session = sessionOf(req);
	const st = load();
	const user = session ? st.accounts.users[session.discordId] : null;

	if (act === 'getteams') { send(res, 200, ']' + JSON.stringify({ teams: [] })); return; }

	// Lo que cambia algo solo por POST (un enlace de otra web no puede gastar tus nombres ni cerrarte la sesión).
	if ((act === 'logout' || act === 'getassertion') && req.method !== 'POST') { send(res, 405, ';;Usa POST.'); return; }

	if (act === 'logout') {
		const sid = parseCookies(req)[SID_COOKIE];
		if (sid && st.sessions[hash(sid)]) { delete st.sessions[hash(sid)]; writeJSON('sessions.json', st.sessions); }
		send(res, 200, ']' + JSON.stringify({ actionsuccess: true }), { 'Set-Cookie': cookie(SID_COOKIE, '', origin, 0) });
		return;
	}

	if (act === 'upkeep') {
		const out = { loggedin: false, ssbxdiscord: session ? session.discordName : '', ssbxconfigured: !!(cfg.clientId && cfg.secret) };
		if (session) {
			const last = user && st.accounts.names[user.last];
			if (last && last.discordId === session.discordId) {
				const a = assertion(params.get('challstr'), user.last);
				if (a) Object.assign(out, { loggedin: true, username: last.name, assertion: a });
			} else {
				out.ssbxneedsname = true;
			}
		}
		send(res, 200, ']' + JSON.stringify(out));
		return;
	}

	if (act === 'getassertion') {
		if (!session) { send(res, 200, ';;Entra con Discord para elegir nombre.'); return; }
		const userid = toID(params.get('userid'));
		let name = String(params.get('name') || '').trim();
		if (toID(name) !== userid) name = userid;
		const owner = st.accounts.names[userid];
		if (owner && owner.discordId !== session.discordId) {
			send(res, 200, owner.bloqueado ? ';;Ese nombre está bloqueado. Elige otro.' : ';;Ese nombre ya es de otra persona. Elige otro.');
			return;
		}
		const account = st.accounts.users[session.discordId] || { names: [], last: '' };
		// Primero la firma: si el desafío no vale, no se reserva ningún nombre.
		const a = assertion(params.get('challstr'), userid);
		if (!a) { send(res, 200, ';;No se ha podido firmar el login. Recarga la página.'); return; }
		if (!owner) {
			const err = nameError(name, userid);
			if (err) { send(res, 200, ';;' + err); return; }
			if (account.names.length >= MAX_NAMES) {
				send(res, 200, `;;Ya tienes ${MAX_NAMES} nombres (${account.names.join(', ')}). Usa uno de ellos.`);
				return;
			}
			st.accounts.names[userid] = { name, discordId: session.discordId, created: Date.now() };
			account.names.push(userid);
		} else if (name !== owner.name && toID(name) === userid) {
			owner.name = name; // cambio de mayúsculas o espacios del mismo nombre
		}
		account.last = userid;
		st.accounts.users[session.discordId] = account;
		writeJSON('accounts.json', st.accounts);
		send(res, 200, a);
		return;
	}

	send(res, 200, ']' + JSON.stringify({ actionerror: 'Acción no disponible en SSB X.' }));
}

/**
 * Login de Juanobot: { token, challstr } -> { name, assertion, accounts }. accounts dice de qué cuenta de Discord es
 * cada nombre, para que las stats de alguien con varios nombres vayan juntas. Lo que llega por el túnel (público)
 * trae X-Forwarded-For o pasa por otro Host: se rechaza aunque supiera la clave.
 */
async function botLogin(req, res) {
	const remote = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
	const local = (remote === '127.0.0.1' || remote === '::1') && !req.headers['x-forwarded-for'] &&
		!req.headers['x-forwarded-host'] && !req.headers.origin && /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '');
	if (!local) { send(res, 404, 'No encontrado'); return; }
	if (limited(req, 'bot', 60)) { send(res, 429, ''); return; }
	const params = new URLSearchParams(await readBody(req));
	const st = load();
	let token = '';
	try { token = fs.readFileSync(file('bot-token.txt'), 'utf8').trim(); } catch {}
	if (token.length < 32 || !safeEqual(params.get('token') || '', token)) { send(res, 403, ''); return; }
	const accounts = {};
	for (const [id, n] of Object.entries(st.accounts.names)) {
		accounts[id] = { name: n.name, discordId: n.discordId || n.antes, bloqueado: !!n.bloqueado };
	}
	const signed = params.get('challstr') ? assertion(params.get('challstr'), toID(BOT_NAME)) : null;
	send(res, 200, JSON.stringify({ name: BOT_NAME, assertion: signed, accounts }), { 'Content-Type': 'application/json' });
}

async function discordStart(req, res, cfg, origin) {
	if (!origin) { send(res, 400, 'Origen no permitido.'); return; }
	if (limited(req, 'discord', 20)) { page(res, 429, 'Demasiados intentos', 'Espera un minuto y vuelve a probar.', origin); return; }
	if (!cfg.clientId || !cfg.secret) {
		page(res, 503, 'Login con Discord sin configurar', 'Falta configurar la aplicación de Discord en el servidor.', origin);
		return;
	}
	const st = crypto.randomBytes(24).toString('hex');
	const url = new URL(DISCORD_AUTHORIZE);
	url.searchParams.set('client_id', cfg.clientId);
	url.searchParams.set('redirect_uri', `${origin}${PREFIX}callback`);
	url.searchParams.set('response_type', 'code');
	url.searchParams.set('scope', cfg.guildId ? 'identify guilds' : 'identify');
	url.searchParams.set('state', st);
	url.searchParams.set('prompt', 'none');
	res.writeHead(302, { ...HEADERS, Location: url.toString(), 'Set-Cookie': cookie(STATE_COOKIE, st, origin, 600, PREFIX) });
	res.end();
}

async function discordCallback(req, res, cfg, origin) {
	if (!origin) { send(res, 400, 'Origen no permitido.'); return; }
	if (limited(req, 'discord', 20)) { page(res, 429, 'Demasiados intentos', 'Espera un minuto y vuelve a probar.', origin); return; }
	const q = new URL(req.url, 'http://x').searchParams;
	const expected = parseCookies(req)[STATE_COOKIE];
	const clearState = cookie(STATE_COOKIE, '', origin, 0, PREFIX);
	if (!expected || !q.get('state') || !safeEqual(expected, q.get('state'))) {
		page(res, 400, 'No se ha podido entrar', 'El enlace ha caducado. Vuelve a pulsar "Entrar con Discord".', origin);
		return;
	}
	if (!q.get('code')) {
		res.writeHead(302, { ...HEADERS, Location: home(origin), 'Set-Cookie': clearState });
		res.end();
		return;
	}
	try {
		const tokenRes = await fetch(`${DISCORD_API}/oauth2/token`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				client_id: cfg.clientId, client_secret: cfg.secret, grant_type: 'authorization_code',
				code: q.get('code'), redirect_uri: `${origin}${PREFIX}callback`,
			}),
			signal: AbortSignal.timeout(10000),
		});
		const token = await tokenRes.json();
		if (!tokenRes.ok || !token.access_token) throw new Error('token');
		const auth = { Authorization: `Bearer ${token.access_token}` };
		const meRes = await fetch(`${DISCORD_API}/users/@me`, { headers: auth, signal: AbortSignal.timeout(10000) });
		const me = await meRes.json();
		if (!meRes.ok || !/^\d{5,25}$/.test(String(me.id))) throw new Error('me');
		if (cfg.guildId) {
			const gRes = await fetch(`${DISCORD_API}/users/@me/guilds`, { headers: auth, signal: AbortSignal.timeout(10000) });
			const guilds = await gRes.json();
			if (!gRes.ok || !Array.isArray(guilds) || !guilds.some(g => String(g.id) === cfg.guildId)) {
				page(res, 403, 'No estás en el servidor', 'Para jugar tienes que estar en el Discord de La cocina del SSB.', origin);
				return;
			}
		}
		const sid = crypto.randomBytes(32).toString('hex');
		const st = load();
		st.sessions[hash(sid)] = {
			discordId: String(me.id),
			discordName: String(me.global_name || me.username || '').slice(0, 40),
			expires: Date.now() + SESSION_DAYS * 86400000,
		};
		writeJSON('sessions.json', st.sessions);
		res.writeHead(302, {
			...HEADERS,
			Location: home(origin),
			'Set-Cookie': [cookie(SID_COOKIE, sid, origin, SESSION_DAYS * 86400), clearState],
		});
		res.end();
	} catch {
		page(res, 502, 'No se ha podido entrar', 'Discord no ha respondido bien. Prueba otra vez en un momento.', origin);
	}
}

/** Atiende /ssbx-login/... Devuelve false si la ruta no es suya. */
function handle(req, res) {
	const url = req.url || '';
	if (!url.startsWith(PREFIX)) return false;
	const cfg = config();
	const origin = originOf(req, cfg);
	const route = url.slice(PREFIX.length).split('?')[0];
	let p;
	if (route === 'action.php' && (req.method === 'POST' || req.method === 'GET')) p = action(req, res, cfg, origin);
	else if (route === 'bot' && req.method === 'POST') p = botLogin(req, res);
	else if (route === 'discord' && req.method === 'GET') p = discordStart(req, res, cfg, origin);
	else if (route === 'callback' && req.method === 'GET') p = discordCallback(req, res, cfg, origin);
	else { send(res, 404, 'No encontrado'); return true; }
	p.catch(() => { if (!res.headersSent) send(res, 500, ''); else res.end(); });
	return true;
}

module.exports = { handle, init, DIR };

if (require.main === module) {
	if (process.argv.includes('--init')) {
		init();
		console.log(DIR);
	} else {
		// En la VM: proceso aparte solo en 127.0.0.1 (Caddy le pasa /ssbx-login/*). Uso: node ssbx-login.js [puerto]
		const port = Number(process.argv[2]) || 8090;
		const server = require('http').createServer((req, res) => {
			if (!handle(req, res) && !replays.handle(req, res)) send(res, 404, 'No encontrado');
		});
		server.headersTimeout = 20000;
		server.requestTimeout = 30000;
		server.listen(port, '127.0.0.1', () => console.log(`Login SSB X en 127.0.0.1:${port}`));
	}
}
