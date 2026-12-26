// Métricas de Microsoft Clarity (Data Export API).
// La API permite 10 consultas por día: la respuesta se guarda en configuracion y se renueva cada 3 horas.
const URL_API = 'https://www.clarity.ms/export-data/api/v1/project-live-insights?numOfDays=3';
const PANEL_CLARITY = 'https://clarity.microsoft.com/projects/view/zy23rftejj/dashboard';
const CADA = 3 * 60 * 60 * 1000;
let enCurso = null;

// Pasa la respuesta de Clarity a lo que muestran las pantallas
function resumir(respuesta) {
    const m = Object.fromEntries(respuesta.map(x => [x.metricName, x.information || []]));
    const uno = nombre => (m[nombre] && m[nombre][0]) || {};
    const lista = (nombre, clave = 'name', valor = 'sessionsCount') =>
        (m[nombre] || []).map(r => ({ nombre: r[clave] || 'Directo', n: Number(r[valor]) || 0 })).sort((a, b) => b.n - a.n);
    const porcentaje = nombre => Number(uno(nombre).sessionsWithMetricPercentage) || 0;
    const trafico = uno('Traffic');
    return {
        sesiones: Number(trafico.totalSessionCount) || 0,
        bots: Number(trafico.totalBotSessionCount) || 0,
        personas: Number(trafico.distinctUserCount) || 0,
        paginasPorSesion: Number(trafico.pagesPerSessionPercentage) || 0,
        scroll: Number(uno('ScrollDepth').averageScrollDepth) || 0,
        segundosActivo: Number(uno('EngagementTime').activeTime) || 0,
        problemas: [
            { nombre: 'Errores de código', ayuda: 'Algo de la página falló', valor: porcentaje('ScriptErrorCount') },
            { nombre: 'Volvieron enseguida', ayuda: 'Entraron a una página y regresaron rápido', valor: porcentaje('QuickbackClick') },
            { nombre: 'Clics sin efecto', ayuda: 'Tocaron algo que no responde', valor: porcentaje('DeadClickCount') },
            { nombre: 'Clics con bronca', ayuda: 'Tocaron muchas veces seguidas', valor: porcentaje('RageClickCount') }
        ],
        origenes: lista('ReferrerUrl'),
        navegadores: lista('Browser'),
        dispositivos: lista('Device'),
        sistemas: lista('OS'),
        paginas: lista('PopularPages', 'url', 'visitsCount'),
        titulos: lista('PageTitle')
    };
}

async function guardado(pool) {
    const r = await pool.query("SELECT valor FROM configuracion WHERE clave = 'clarity_cache'");
    try { return JSON.parse(r.rows[0].valor); } catch (e) { return {}; }
}

async function renovar(pool, previo) {
    const guardar = cache => pool.query(
        "INSERT INTO configuracion (clave, valor, updated_at) VALUES ('clarity_cache', $1, NOW()) ON CONFLICT (clave) DO UPDATE SET valor = $1, updated_at = NOW()",
        [JSON.stringify(cache)]);
    const cache = { ...previo, intento: Date.now() };
    // El intento se anota antes: si Clarity falla, no se vuelve a consultar en cada visita
    await guardar(cache);
    try {
        const r = await fetch(URL_API, {
            headers: { Authorization: `Bearer ${process.env.CLARITY_API_TOKEN}` },
            signal: AbortSignal.timeout(8000)
        });
        if (!r.ok) throw new Error('Clarity respondió ' + r.status);
        cache.datos = resumir(await r.json());
        cache.actualizado = Date.now();
        cache.error = '';
    } catch (e) {
        console.error('Error Clarity:', e.message);
        cache.error = e.message;
    }
    await guardar(cache);
    return cache;
}

// Con "esperar: false" devuelve lo guardado al instante y renueva por detrás (para no frenar el panel)
async function leer(pool, { esperar = true } = {}) {
    const previo = await guardado(pool);
    let cache = previo;
    if (process.env.CLARITY_API_TOKEN && Date.now() - (previo.intento || 0) >= CADA) {
        enCurso = enCurso || renovar(pool, previo).finally(() => { enCurso = null; });
        if (esperar || !previo.datos) cache = await enCurso;
        else enCurso.catch(e => console.error('Error Clarity:', e.message));
    }
    return {
        datos: cache.datos || null,
        actualizado: cache.actualizado
            ? new Date(cache.actualizado).toLocaleString('es-AR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Argentina/Buenos_Aires' })
            : '',
        error: cache.error || '',
        sinToken: !process.env.CLARITY_API_TOKEN,
        enlace: PANEL_CLARITY
    };
}

module.exports = { leer, resumir };
