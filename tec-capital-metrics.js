const { createHash, timingSafeEqual } = require('node:crypto');
const { OFERTAS_PROMOCIONALES } = require('./promociones-cursos');
const { coleccionEventos, fechaLocal, normalizarDispositivo, CURSOS_MEDIDOS, ZONA_HORARIA } = require('./promocion-analytics');

const MAX_RESULTADOS = 5000;
const CAMPOS_EVENTOS = ['fechaEn', 'tipo', 'dispositivo'];
const CAMPOS_COMPRAS = ['slug', 'estado', 'fechaCompra', 'confirmadoEn', 'montoPagadoCentavos', 'moneda'];
const METRICAS_EVENTOS = new Map([
  ['pagina_visitada', 'visits'],
  ['video_reproducido', 'plays'],
  ['enlace_abierto', 'offerOpens'],
  ['ya_pague', 'paidClicks']
]);
const DISPOSITIVOS = { telefono: 'phone', computadora: 'desktop', tableta: 'tablet', desconocido: 'unknown' };

async function consultar(coleccion, campoFecha, campos, inicio, fin) {
  const { docs } = await coleccion.where(campoFecha, '>=', inicio).where(campoFecha, '<=', fin)
    .orderBy(campoFecha, 'desc').limit(MAX_RESULTADOS + 1).select(...campos).get();
  // Si alcanzamos el límite, descartamos todo el último día porque su conteo sería parcial.
  const corte = docs.length > MAX_RESULTADOS ? fechaLocal(new Date(docs.at(-1).data()[campoFecha])) : '';
  return { docs: docs.slice(0, MAX_RESULTADOS), corte };
}

function filaDia(dias, instante, primerDia, corte) {
  if (typeof instante !== 'string' || !Number.isFinite(Date.parse(instante))) return null;
  const date = fechaLocal(new Date(instante));
  if (date < primerDia || date <= corte) return null;
  if (!dias.has(date)) dias.set(date, { date });
  return dias.get(date);
}

async function resumenTecCapital(db, days, ahora = new Date()) {
  const inicio = new Date(`${fechaLocal(ahora)}T00:00:00.000Z`);
  inicio.setUTCDate(inicio.getUTCDate() - days + 1);
  const inicioISO = inicio.toISOString();
  const primerDia = inicioISO.slice(0, 10);
  const fin = ahora.toISOString();
  const compras = db.collection('comprasCurso');

  const [confirmadas, historicas, ...consultasCursos] = await Promise.all([
    consultar(compras, 'confirmadoEn', CAMPOS_COMPRAS, inicioISO, fin),
    consultar(compras, 'fechaCompra', CAMPOS_COMPRAS, inicioISO, fin),
    ...CURSOS_MEDIDOS.map(slug => Promise.all([
      consultar(coleccionEventos(db, null, slug), 'fechaEn', CAMPOS_EVENTOS, inicioISO, fin),
      ...OFERTAS_PROMOCIONALES.filter(oferta => oferta.destinoSlug === slug).map(({ origenSlug }) =>
        consultar(coleccionEventos(db, origenSlug, slug), 'fechaEn', CAMPOS_EVENTOS, inicioISO, fin))
    ]))
  ]);
  const comprasUnicas = new Map([...historicas.docs, ...confirmadas.docs].map(doc => [doc.id, doc.data()]));
  const corteCompras = [confirmadas.corte, historicas.corte].sort().at(-1);

  const courses = CURSOS_MEDIDOS.map((slug, index) => {
    const dias = new Map();
    const eventos = consultasCursos[index];
    const corteEventos = eventos.map(({ corte }) => corte).sort().at(-1);

    for (const consulta of eventos) {
      for (const doc of consulta.docs) {
        const { fechaEn, tipo, dispositivo } = doc.data();
        const metrica = METRICAS_EVENTOS.get(tipo);
        if (!metrica) continue;
        const fila = filaDia(dias, fechaEn, primerDia, corteEventos);
        if (!fila) continue;
        fila[metrica] = (fila[metrica] || 0) + 1;
        if (metrica === 'visits') {
          fila.devices ||= { phone: 0, desktop: 0, tablet: 0, unknown: 0 };
          fila.devices[DISPOSITIVOS[normalizarDispositivo(dispositivo)]]++;
        }
      }
    }

    for (const compra of comprasUnicas.values()) {
      if (compra.slug !== slug || compra.estado !== 'confirmado') continue;
      const fila = filaDia(dias, compra.confirmadoEn || compra.fechaCompra, primerDia, corteCompras);
      if (!fila) continue;
      fila.enrollments = (fila.enrollments || 0) + 1;
      const monto = compra.montoPagadoCentavos;
      if (!Number.isSafeInteger(monto) || monto <= 0) continue;
      fila.payments = (fila.payments || 0) + 1;
      // El historial anterior al campo moneda se registró en MXN en el panel de Visión.
      if (String(compra.moneda || 'mxn').toLowerCase() === 'mxn') {
        fila.collectedCents = (fila.collectedCents || 0) + monto;
      }
    }

    return {
      slug,
      truncated: Boolean(corteEventos || corteCompras),
      daily: [...dias.values()].sort((a, b) => a.date.localeCompare(b.date))
    };
  });
  return { source: 'vision', generatedAt: fin, timeZone: ZONA_HORARIA, courses };
}

function registrarMetricasTecCapital(app, db, tokenHash, log = console) {
  const hashConfigurado = /^[a-f0-9]{64}$/i.test(tokenHash || '') ? Buffer.from(tokenHash, 'hex') : null;
  app.get('/internal/tec-capital/cursos', async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    if (!hashConfigurado) return res.status(503).json({ error: 'Sin conexión de métricas configurada' });

    const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/i.exec(req.get('authorization') || '')?.[1];
    if (req.get('origin') || !token || !timingSafeEqual(createHash('sha256').update(token).digest(), hashConfigurado)) {
      return res.status(401).json({ error: 'No autorizado' });
    }

    const dias = req.query.days ?? '365';
    if (typeof dias !== 'string' || !/^[1-9]\d{0,2}$/.test(dias) || Number(dias) > 365) {
      return res.status(400).json({ error: 'days debe estar entre 1 y 365' });
    }

    try {
      return res.json(await resumenTecCapital(db, Number(dias)));
    } catch (error) {
      log.error('No se pudieron consultar las métricas de Tec Capital', error.code || error.name);
      return res.status(502).json({ error: 'No se pudieron consultar las métricas de Visión Pecuaria' });
    }
  });
}

module.exports = { registrarMetricasTecCapital, resumenTecCapital };
