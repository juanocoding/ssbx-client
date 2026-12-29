'use strict';
/**
 * SSB X: replays propias (Showdown sube las suyas a replay.pokemonshowdown.com, que no acepta servidores propios).
 *
 * - save(): la llama ssbx-login.js cuando el servidor de combates manda "addreplay" con su token.
 * - handle(): /replay/<id> enseña la replay con el reproductor de este mismo cliente (animaciones de SSB X).
 *
 * Se guardan en SSBX_REPLAYS_DIR o ../../private/replays (fuera de los repos), una por fichero JSON.
 * Todas llevan una contraseña al azar en el id ("...-<contraseña>pw", como las privadas de Showdown; la pone el servidor con
 * Config.secretreplays) y sin ella no se enseñan: así nadie puede ir probando números para verlas todas.
 */
const fs = require('fs');
const path = require('path');

const DIR = path.resolve(process.env.SSBX_REPLAYS_DIR || path.join(__dirname, '../../private/replays'));
const PREFIX = '/replay/';
const ID = /^[a-z0-9]+(-[a-z0-9]+){0,4}$/;
const SECRET_ID = /-[a-z0-9]{20,40}pw$/;

const escapeHTML = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

/** Guarda la replay que manda el servidor. Devuelve su id público o null. */
function save(r) {
	const id = String(r.id || '');
	const password = r.password ? String(r.password) : '';
	if (!ID.test(id) || id.length > 80 || (password && !/^[a-z0-9]{1,40}$/.test(password))) return null;
	const log = String(r.log || '');
	if (!log || log.length > 15 * 1024 * 1024) return null;
	const fullid = password ? `${id}-${password}pw` : id;
	fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
	const data = {
		id: fullid,
		format: String(r.format || '').slice(0, 100),
		players: String(r.players || '').split(',').slice(0, 4).map(p => p.slice(0, 30)),
		log,
		uploadtime: Math.trunc(Date.now() / 1000),
	};
	const tmp = path.join(DIR, `${fullid}.${process.pid}.tmp`);
	fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
	fs.renameSync(tmp, path.join(DIR, `${fullid}.json`));
	return fullid;
}

const HEADERS = {
	'X-Content-Type-Options': 'nosniff',
	'X-Frame-Options': 'SAMEORIGIN',
	// La dirección es la llave: que no se la lleve otra web ni la guarde un buscador.
	'Referrer-Policy': 'no-referrer',
	'X-Robots-Tag': 'noindex, nofollow',
	'Cache-Control': 'private, no-cache',
};

function page(r) {
	const title = `${r.format} replay: ${r.players.join(' vs. ')}`;
	// La replay va en un <script type="text/plain">; con "/" escapado no puede cerrarse antes de tiempo.
	const log = r.log.replace(/\//g, '\\/');
	return '<!DOCTYPE html>\n<html lang="es"><head><meta charset="utf-8" />' +
		'<meta name="viewport" content="width=device-width" />' +
		`<title>${escapeHTML(title)} - SSB X</title>` +
		'<link rel="icon" href="/favicon.ico?ssbx" /><link rel="stylesheet" href="/style/ssbx-replay.css" />' +
		'<style>html{background:#0a0a0b;color:#e8e8ea}</style></head><body class="dark ssbx-replay">\n' +
		'<div class="wrapper replay-wrapper" style="max-width:1180px;margin:0 auto">\n' +
		`<input type="hidden" name="replayid" value="${escapeHTML(r.id)}" />\n` +
		'<div class="battle"></div><div class="battle-log"></div><div class="replay-controls"></div>' +
		'<div class="replay-controls-2"></div>\n' +
		`<h1><strong>${escapeHTML(r.format)}</strong><br />${r.players.map(escapeHTML).join(' vs. ')}</h1>\n` +
		`<script type="text/plain" class="battle-log-data">${log}</script>\n` +
		'</div>\n' +
		// El reproductor carga todo de este mismo servidor (con los datos y animaciones de SSB X).
		'<script>window.SSBX_REPLAY_ROOT = "/";</script>\n' +
		'<script src="/js/replay-embed.js"></script>\n</body></html>\n';
}

/** Atiende /replay/<id>. Devuelve false si la ruta no es suya. */
function handle(req, res) {
	const url = req.url || '';
	if (!url.startsWith(PREFIX)) return false;
	if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, HEADERS).end(); return true; }
	const id = url.slice(PREFIX.length).split(/[?#]/)[0].replace(/\.(html|json)$/, '');
	const notFound = () => {
		res.writeHead(404, { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' }).end('No existe esa replay.');
	};
	if (!ID.test(id) || !SECRET_ID.test(id) || id.length > 130) { notFound(); return true; }
	fs.readFile(path.join(DIR, `${id}.json`), 'utf8', (err, text) => {
		if (err) { notFound(); return; }
		let r;
		try { r = JSON.parse(text); } catch { notFound(); return; }
		const body = page(r);
		res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
		res.end(req.method === 'HEAD' ? undefined : body);
	});
	return true;
}

module.exports = { save, handle, DIR };
