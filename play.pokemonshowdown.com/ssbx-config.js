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
// En local (http://127.0.0.1:8080) el servidor está en 127.0.0.1:8000.
(function () {
	var local = location.protocol === 'http:';
	Config.server = {
		id: 'ssbx',
		host: local ? '127.0.0.1' : location.hostname,
		port: local ? 8000 : 443,
		https: !local,
		registered: false,
	};
	Config.defaultserver = Config.server;
	// Hasta que haya login con Discord: elegir nombre sin el servidor de login de Showdown
	// (el servidor solo lo acepta con Config.noguestsecurity: start-local.ps1 y start-testers.ps1).
	Config.ssbxNoLogin = true;
})();
