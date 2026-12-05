# SSB X — cliente

Fork de [smogon/pokemon-showdown-client](https://github.com/smogon/pokemon-showdown-client) para SSB X (código: [juanocoding/ssbx-client](https://github.com/juanocoding/ssbx-client), rama `ssbx`; servidor: [juanocoding/ssbx-server](https://github.com/juanocoding/ssbx-server)).
Licencia: **AGPLv3** (ver `LICENSE`). La portada (`ssbx.html`) enlaza al código fuente.

Cambios respecto al original:
- `play.pokemonshowdown.com/ssbx.html` + `ssbx-config.js`: página del cliente que conecta con el servidor
  de su propio dominio (en local, `127.0.0.1:8000`). Sprites y sonidos se cargan de play.pokemonshowdown.com.
- Datos del mod `gen9ssbx` en el build (`build-tools/build-indexes`, `build-translations`): movimientos y
  habilidades custom con nombre, tipo y descripción; el teambuilder de los formatos SSB X solo ofrece los sets
  aprobados (`battle-dex-search.ts`) y los combates SSB X usan ese dex (`battle.ts`).
- Provisional hasta el login con Discord: elegir nombre sin servidor de login (`ssbxNoLogin`).
- `tools/serve-local.js`: servidor estático solo para probar en local.
- Arreglo: el filtro de Eviolite borraba el último objeto de la lista si no había Eviolite.
