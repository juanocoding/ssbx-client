#!/usr/bin/env node
'use strict';
// Servidor SOLO para jugar desde este PC (en la VM lo hace Caddy). Escucha solo en 127.0.0.1:
// - sirve el cliente compilado (play.pokemonshowdown.com/) sin salir de esa carpeta;
// - pasa /showdown/ (SockJS y WebSocket) al servidor de combates en 127.0.0.1:8000, como Caddy;
// - atiende el login con Discord en /ssbx-login/ (tools/ssbx-login.js).
// Así un túnel (Tailscale Funnel) solo necesita apuntar a este puerto.
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const ssbxLogin = require('./ssbx-login');
const ssbxReplays = require('./ssbx-replays');

const ROOT = path.resolve(__dirname, '../play.pokemonshowdown.com');
const PORT = Number(process.env.PORT) || 8080;
const BACKEND = { host: '127.0.0.1', port: Number(process.env.SSBX_SERVER_PORT) || 8000 };
const TYPES = {
	'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
	'.json': 'application/json', '.png': 'image/png', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
	'.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.mp3': 'audio/mpeg',
	'.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.flac': 'audio/flac', '.webp': 'image/webp',
};
// Las mismas cabeceras que pone Caddy en la VM.
const SECURITY_HEADERS = {
	'X-Content-Type-Options': 'nosniff',
	'X-Frame-Options': 'SAMEORIGIN',
	'Referrer-Policy': 'strict-origin-when-cross-origin',
	'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};
// Lo mismo que esconde el Caddyfile, más cualquier fichero o carpeta oculta (.git, .htaccess...).
const HIDDEN = /(^|\/)\.|^\/src\/|^\/dirindex\/|^\/config-test\.js$|\.php$|\.map$/i;

const isShowdownPath = url => /^\/showdown(\/|$)/.test(url || '');

// Añade la IP de quien conecta a X-Forwarded-For. El servidor de combates solo se fía de esta
// cabecera si viene de 127.0.0.1 (Config.proxyip) y coge la última IP que no sea 127.0.0.1,
// que es la que pone Tailscale; una cabecera falsa del cliente queda antes y no cuenta.
function forwardedHeaders(req) {
	const headers = { ...req.headers };
	const remote = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
	headers['x-forwarded-for'] = headers['x-forwarded-for'] ? `${headers['x-forwarded-for']}, ${remote}` : remote;
	return headers;
}

function proxyHttp(req, res) {
	const upstream = http.request({ ...BACKEND, method: req.method, path: req.url, headers: forwardedHeaders(req) }, up => {
		res.writeHead(up.statusCode || 502, up.headers);
		up.pipe(res);
	});
	upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
	req.pipe(upstream);
}

function serveStatic(req, res) {
	if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, SECURITY_HEADERS).end(); return; }
	let urlPath;
	try { urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400).end(); return; }
	if (urlPath === '/') urlPath = '/ssbx.html';
	if (urlPath.includes('\0') || urlPath.includes('\\') || urlPath.includes(':') || HIDDEN.test(urlPath)) {
		res.writeHead(404, SECURITY_HEADERS).end('No encontrado'); return;
	}
	const file = path.resolve(ROOT, '.' + urlPath);
	if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403, SECURITY_HEADERS).end(); return; }
	fs.stat(file, (err, stat) => {
		if (err || !stat.isFile()) {
			// Enlaces a salas (/battle-gen9ssbx-77, /lobby...) abiertos en otra pestaña o compartidos: el cliente
			// navega con #sala, así que se le manda ahí en vez de dar "No encontrado".
			if (ROOM_PATH.test(urlPath)) {
				res.writeHead(302, { ...SECURITY_HEADERS, Location: `/#${urlPath.slice(1)}` }).end();
				return;
			}
			res.writeHead(404, SECURITY_HEADERS).end('No encontrado'); return;
		}
		const type =TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
		// Caché del navegador: con ETag solo se vuelve a bajar si el fichero ha cambiado (respuesta 304 si no).
		const etag = `"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
		const headers = {
			...SECURITY_HEADERS,
			'Content-Type': type,
			'Cache-Control': 'no-cache',
			'ETag': etag,
			'Last-Modified': stat.mtime.toUTCString(),
			'Vary': 'Accept-Encoding',
		};
		if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers).end(); return; }
		// Comprimido con gzip (como Caddy en la VM): teambuilder-tables.js pasa de 15 MB a menos de 2 MB.
		if (COMPRESSIBLE.test(type) && /\bgzip\b/.test(req.headers['accept-encoding'] || '') && stat.size <= GZIP_MAX) {
			gzipped(file, stat, (gzErr, buf) => {
				if (gzErr) { res.writeHead(500, SECURITY_HEADERS).end(); return; }
				res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', 'Content-Length': buf.length });
				res.end(req.method === 'HEAD' ? undefined : buf);
			});
			return;
		}
		// Trozos de un fichero (Range): sin esto el navegador no puede saltar dentro de una canción y no haría el bucle.
		headers['Accept-Ranges'] = 'bytes';
		const range = /^bytes=(\d{1,15})-(\d{0,15})$/.exec(req.headers.range || '');
		if (range && (!req.headers['if-range'] || req.headers['if-range'] === etag)) {
			const start = Number(range[1]);
			const end = Math.min(range[2] ? Number(range[2]) : Infinity, stat.size - 1);
			if (start > end) { res.writeHead(416, { ...SECURITY_HEADERS, 'Content-Range': `bytes */${stat.size}` }).end(); return; }
			res.writeHead(206, { ...headers, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${stat.size}` });
			if (req.method === 'HEAD') { res.end(); return; }
			fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
			return;
		}
		res.writeHead(200, { ...headers, 'Content-Length': stat.size });
		if (req.method === 'HEAD') { res.end(); return; }
		fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
	});
}

/** Ruta de una sala de Showdown (id en minúsculas, números y guiones; sin extensión). */
const ROOM_PATH = /^\/[a-z0-9][a-z0-9-]{0,99}$/;
const COMPRESSIBLE = /^(text\/|application\/json|image\/svg)/;
const GZIP_MAX = 40 * 1024 * 1024;
/** Ficheros ya comprimidos en memoria (se rehacen si el fichero cambia). */
const gzCache = new Map();
function gzipped(file, stat, callback) {
	const key = `${stat.size}-${stat.mtimeMs}`;
	const entry = gzCache.get(file);
	if (entry && entry.key === key) {
		if (entry.buf) callback(null, entry.buf);
		else entry.waiting.push(callback);
		return;
	}
	const waiting = [callback];
	gzCache.set(file, { key, buf: null, waiting });
	fs.readFile(file, (err, data) => {
		const done = (e, buf) => {
			const current = gzCache.get(file);
			if (e) gzCache.delete(file);
			else if (current && current.key === key) current.buf = buf;
			for (const cb of waiting) cb(e, buf);
		};
		if (err) { done(err); return; }
		zlib.gzip(data, { level: 6 }, done);
	});
}

const server = http.createServer((req, res) => {
	if (isShowdownPath(req.url)) proxyHttp(req, res);
	else if (ssbxLogin.handle(req, res)) return; // login con Discord (/ssbx-login/...)
	else if (ssbxReplays.handle(req, res)) return; // replays (/replay/...)
	else serveStatic(req, res);
});

// WebSocket de los combates: se pasa la conexión tal cual a 127.0.0.1:8000.
server.on('upgrade', (req, socket, head) => {
	if (!isShowdownPath(req.url)) { socket.destroy(); return; }
	const upstream = net.connect(BACKEND, () => {
		const headers = forwardedHeaders(req);
		let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
		for (const [key, value] of Object.entries(headers)) {
			for (const v of Array.isArray(value) ? value : [value]) raw += `${key}: ${v}\r\n`;
		}
		upstream.write(raw + '\r\n');
		if (head && head.length) upstream.write(head);
		socket.pipe(upstream).pipe(socket);
	});
	const close = () => { socket.destroy(); upstream.destroy(); };
	upstream.on('error', close);
	socket.on('error', close);
	socket.on('close', () => upstream.destroy());
	upstream.on('close', () => socket.destroy());
});

server.headersTimeout = 20000;
server.requestTimeout = 30000;
server.listen(PORT, '127.0.0.1', () => console.log(`Cliente SSB X en http://127.0.0.1:${PORT}/ (combates por /showdown -> ${BACKEND.host}:${BACKEND.port})`));
