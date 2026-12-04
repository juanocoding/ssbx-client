#!/usr/bin/env node
'use strict';
// Servidor estático SOLO para pruebas en local: sirve play.pokemonshowdown.com/ en http://127.0.0.1:8080/
// (en la VM lo sirve Caddy). Escucha solo en 127.0.0.1 y no sale de esa carpeta.
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../play.pokemonshowdown.com');
const PORT = Number(process.env.PORT) || 8080;
const TYPES = {
	'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
	'.json': 'application/json', '.png': 'image/png', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
	'.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.mp3': 'audio/mpeg',
};

http.createServer((req, res) => {
	let urlPath;
	try { urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400).end(); return; }
	if (urlPath === '/') urlPath = '/ssbx.html';
	const file = path.resolve(ROOT, '.' + urlPath);
	if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403).end(); return; }
	fs.readFile(file, (err, data) => {
		if (err) { res.writeHead(404).end('No encontrado'); return; }
		res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
		res.end(data);
	});
}).listen(PORT, '127.0.0.1', () => console.log(`Cliente SSB X en http://127.0.0.1:${PORT}/`));
