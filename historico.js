// Histórico de ventas: filtros, totales y análisis calculados en la base.
const ZONA = 'America/Argentina/Buenos_Aires';
// facturas.fecha se guarda en UTC: se convierte para que "hoy" y "este mes" sean los de Argentina
const FECHA_AR = `(f.fecha AT TIME ZONE 'UTC' AT TIME ZONE '${ZONA}')`;
const POR_PAGINA = 20;

const DIA = 86400000;
const iso = d => d.toISOString().slice(0, 10);
const aFecha = s => new Date(s + 'T00:00:00Z');
const esFecha = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(aFecha(s)) && iso(aFecha(s)) === s;
const hoyArgentina = () => new Intl.DateTimeFormat('en-CA', { timeZone: ZONA }).format(new Date());

// Primer y último día de un mes, corrido "salto" meses desde la fecha dada
function mes(fecha, salto = 0) {
    const [a, m] = fecha.split('-').map(Number);
    return {
        desde: iso(new Date(Date.UTC(a, m - 1 + salto, 1))),
        hasta: iso(new Date(Date.UTC(a, m + salto, 0)))
    };
}

// Arma el WHERE según el período y el texto buscado
function condiciones({ desde, hasta, q }, soloCompletadas) {
    const partes = [];
    const params = [];
    if (soloCompletadas) partes.push(`f.estado = 'completada'`);
    if (desde) { params.push(desde); partes.push(`${FECHA_AR} >= $${params.length}::date`); }
    if (hasta) { params.push(hasta); partes.push(`${FECHA_AR} < $${params.length}::date + 1`); }
    if (q) {
        params.push(`%${q}%`);
        partes.push(`(f.numero_factura ILIKE $${params.length} OR f.cliente_nombre ILIKE $${params.length})`);
    }
    return { where: partes.length ? 'WHERE ' + partes.join(' AND ') : '', params };
}

async function totales(pool, filtro) {
    const { where, params } = condiciones(filtro, true);
    const r = await pool.query(
        `SELECT COUNT(*)::int AS ventas, COALESCE(SUM(f.total), 0)::float AS total FROM facturas f ${where}`, params);
    return r.rows[0];
}

async function datos(pool, query) {
    const hoy = hoyArgentina();
    const filtro = {
        desde: esFecha(query.desde) ? query.desde : '',
        hasta: esFecha(query.hasta) ? query.hasta : '',
        q: String(query.q || '').trim().slice(0, 60)
    };
    if (filtro.desde && filtro.hasta && filtro.desde > filtro.hasta) {
        [filtro.desde, filtro.hasta] = [filtro.hasta, filtro.desde];
    }

    const resumen = await totales(pool, filtro);
    resumen.promedio = resumen.ventas ? resumen.total / resumen.ventas : 0;

    // Comparación: un mes entero (o el mes en curso) contra el mes anterior; otro rango, contra igual cantidad de días
    let anterior = null;
    if (filtro.desde && filtro.hasta) {
        const esMes = filtro.desde === mes(filtro.desde).desde && filtro.hasta === mes(filtro.desde).hasta;
        let previo;
        if (esMes) {
            previo = mes(filtro.desde, -1);
            // Mes en curso: se compara contra los mismos días del mes anterior
            if (filtro.desde <= hoy && hoy < filtro.hasta) {
                const corte = previo.desde.slice(0, 8) + hoy.slice(8);
                if (corte < previo.hasta) previo.hasta = corte;
            }
        } else {
            const dias = (aFecha(filtro.hasta) - aFecha(filtro.desde)) / DIA + 1;
            previo = { desde: iso(new Date(+aFecha(filtro.desde) - dias * DIA)), hasta: iso(new Date(+aFecha(filtro.desde) - DIA)) };
        }
        anterior = { ...previo, ...(await totales(pool, { ...previo, q: filtro.q })) };
    }

    const { where, params } = condiciones(filtro, true);
    const items = `FROM facturas f
        CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(f.items::jsonb) = 'array' THEN f.items::jsonb ELSE '[]'::jsonb END) AS i
        ${where}`;
    const unidades = `COALESCE(NULLIF(i->>'cantidad', '')::numeric, 1)`;

    const [productos, unidadesTotal, pagos, meses] = await Promise.all([
        pool.query(`SELECT TRIM(i->>'name') AS nombre, SUM(${unidades})::int AS unidades,
                SUM(${unidades} * COALESCE(NULLIF(i->>'price', '')::numeric, 0))::float AS total
            ${items} GROUP BY 1 ORDER BY 2 DESC, 3 DESC LIMIT 8`, params),
        pool.query(`SELECT COALESCE(SUM(${unidades}), 0)::int AS n ${items}`, params),
        pool.query(`SELECT COALESCE(f.metodo_pago, 'sin dato') AS metodo, COUNT(*)::int AS ventas, SUM(f.total)::float AS total
            FROM facturas f ${where} GROUP BY 1 ORDER BY 3 DESC`, params),
        pool.query(`SELECT to_char(${FECHA_AR}, 'YYYY-MM') AS mes, COUNT(*)::int AS ventas, SUM(f.total)::float AS total
            FROM facturas f WHERE f.estado = 'completada' GROUP BY 1`)
    ]);
    resumen.unidades = unidadesTotal.rows[0].n;

    // Últimos 12 meses, incluidos los que no tuvieron ventas
    const porMes = Object.fromEntries(meses.rows.map(r => [r.mes, r]));
    const evolucion = [];
    for (let salto = -11; salto <= 0; salto++) {
        const rango = mes(hoy, salto);
        const clave = rango.desde.slice(0, 7);
        evolucion.push({ ...rango, mes: clave, ventas: 0, total: 0, ...porMes[clave] });
    }

    // La tabla muestra todos los estados
    const lista = condiciones(filtro, false);
    const cuenta = await pool.query(`SELECT COUNT(*)::int AS n FROM facturas f ${lista.where}`, lista.params);
    const totalPages = Math.max(1, Math.ceil(cuenta.rows[0].n / POR_PAGINA));
    const currentPage = Math.min(Math.max(parseInt(query.page) || 1, 1), totalPages);
    const facturas = await pool.query(
        `SELECT f.*, to_char(${FECHA_AR}, 'DD/MM/YYYY HH24:MI') AS fecha_ar, u.username AS vendedor_nombre
         FROM facturas f LEFT JOIN users u ON f.vendedor_id = u.id
         ${lista.where} ORDER BY f.fecha DESC
         LIMIT $${lista.params.length + 1} OFFSET $${lista.params.length + 2}`,
        [...lista.params, POR_PAGINA, (currentPage - 1) * POR_PAGINA]);

    const atajos = [
        { nombre: 'Hoy', desde: hoy, hasta: hoy },
        { nombre: 'Este mes', ...mes(hoy) },
        { nombre: 'Mes pasado', ...mes(hoy, -1) },
        { nombre: 'Este año', desde: hoy.slice(0, 4) + '-01-01', hasta: hoy.slice(0, 4) + '-12-31' },
        { nombre: 'Todo', desde: '', hasta: '' }
    ];

    return {
        filtro, atajos, resumen, anterior, evolucion,
        productos: productos.rows,
        pagos: pagos.rows,
        facturas: facturas.rows,
        currentPage, totalPages
    };
}

module.exports = { datos, mes };
