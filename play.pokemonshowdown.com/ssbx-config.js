/* SSB X: configuración del cliente. Se carga desde ssbx.html. */
var Config = Config || {};
Config.version = '0';
Config.bannedHosts = [];
Config.whitelist = [];
// Sprites, sonidos y fondos: se siguen sirviendo desde play.pokemonshowdown.com.
Config.routes = {
	root: 'pokemonshowdown.com',
	client: 'play.pokemonshowdown.com',
	dex: 'dex.pokemonshowdown.com',
	replays: 'replay.pokemonshowdown.com',
	users: 'pokemonshowdown.com/users',
	teams: 'teams.pokemonshowdown.com',
};
Config.customcolors = {};
// Se comporta como un "testclient": no usa el dominio de Showdown para nada más que recursos.
Config.testclient = true;
// El servidor de combates es este mismo dominio (en la VM, Caddy pasa /showdown/ al puerto 8000).
// En local (http://127.0.0.1:8080, start-local.ps1) el servidor está en 127.0.0.1:8000 y se elige nombre sin login.
// Con ?ssbxlogin en local se prueba como en Internet: login con Discord y combates por /showdown de este mismo origen.
(function () {
	var local = location.protocol === 'http:';
	var loginTest = local && /[?&]ssbxlogin(&|=|$)/.test(location.search);
	Config.server = {
		id: 'ssbx',
		host: local && !loginTest ? '127.0.0.1' : location.hostname,
		port: !local ? 443 : (loginTest ? (Number(location.port) || 80) : 8000),
		https: !local,
		registered: false,
	};
	Config.defaultserver = Config.server;
	// Login con Discord: servicio /ssbx-login/ de este mismo dominio (tools/ssbx-login.js).
	Config.ssbxLogin = !local || loginTest;
	Config.ssbxNoLogin = !Config.ssbxLogin;
})();
