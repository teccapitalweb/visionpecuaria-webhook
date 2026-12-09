const { createHash, timingSafeEqual } = require('node:crypto');
const { OFERTAS_PROMOCIONALES, precioVigenteCentavos } = require('./promociones-cursos');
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
const MAX_DETALLES = 500;
const NOMBRES_CURSOS = { 'gallinas-de-postura': 'Gallinas de Postura', 'embutidos-artesanales': 'Embutidos Artesanales' };
const ESTADOS_COMPRA = new Map([
  ['confirmado', 'confirmed'], ['reembolsado', 'refunded'], ['pendiente', 'pending'],
  ['expirado', 'expired'], ['fallido', 'failed'], ['registrado', 'registered']
]);
const CAMPOS_PEDIDOS = [...CAMPOS_COMPRAS, 'nombre', 'email', 'whatsapp', 'dispositivo', 'promoOrigenSlug'];
const CAMPOS_PRECIOS = ['moneda', 'precioNormalCentavos', 'precioLanzamientoCentavos', 'precioNormal', 'precioLanzamiento'];
const ESTADOS_CHECKOUT = new Map([
  ['checkout_creado', 'created'], ['checkout_montado', 'opened'], ['compra_pagada', 'confirmed']
]);
const REFERENCIA_CHECKOUT = /^[a-f0-9]{64}$/;

async function consultar(coleccion, campoFecha, campos, inicio, fin) {
  const { docs } = await coleccion.where(campoFecha, '>=', inicio).where(campoFecha, '<=', fin)
    .orderBy(campoFecha, 'desc').limit(MAX_RESULTADOS + 1).select(...campos).get();
  // Si alcanzamos el límite, descartamos todo el último día porque su conteo sería parcial.
  const corte = docs.length > MAX_RESULTADOS ? fechaLocal(new Date(fechaISO(docs.at(-1).data()[campoFecha]) || fin)) : '';
  return { docs: docs.slice(0, MAX_RESULTADOS), corte };
}

function filaDia(dias, instante, primerDia, corte) {
  if (typeof instante !== 'string' || !Number.isFinite(Date.parse(instante))) return null;
  const date = fechaLocal(new Date(instante));
  if (date < primerDia || date <= corte) return null;
  if (!dias.has(date)) dias.set(date, { date });
  return dias.get(date);
}

function rangoTecCapital(days, ahora) {
  const inicio = new Date(`${fechaLocal(ahora)}T00:00:00.000Z`);
  inicio.setUTCDate(inicio.getUTCDate() - days + 1);
  const inicioISO = inicio.toISOString();
  return { inicioISO, primerDia: inicioISO.slice(0, 10), fin: ahora.toISOString() };
}

async function resumenTecCapital(db, days, ahora = new Date()) {
  const { inicioISO, primerDia, fin } = rangoTecCapital(days, ahora);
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

function fechaISO(valor) {
  let fecha = valor;
  if (typeof valor === 'string') fecha = new Date(valor);
  if (typeof valor?.toDate === 'function') fecha = valor.toDate();
  return fecha instanceof Date && Number.isFinite(fecha.getTime()) ? fecha.toISOString() : null;
}

function texto(valor, max) {
  return typeof valor === 'string' ? valor.trim().slice(0, max) : '';
}

function fechaEnRango(fecha, rango) {
  return fecha && fecha <= rango.fin && fechaLocal(new Date(fecha)) >= rango.primerDia;
}

async function leerRegistrosCurso(db, slug, rango, nombreColeccion, campoSlug, camposFecha, fieldMask, fechaEsTimestamp = false) {
  const coleccion = db.collection(nombreColeccion);
  // Usamos los índices de fecha existentes. Solo pedimos los campos de contacto tras seleccionar el curso.
  const inicio = fechaEsTimestamp ? new Date(rango.inicioISO) : rango.inicioISO;
  const fin = fechaEsTimestamp ? new Date(rango.fin) : rango.fin;
  const consultas = await Promise.all(camposFecha.map(campo => consultar(coleccion, campo, [campoSlug, ...camposFecha], inicio, fin)));
  const candidatos = [...new Map(consultas.flatMap(({ docs }) => docs).map(doc => [doc.id, doc])).values()]
    .flatMap(doc => {
      const datos = doc.data();
      const date = camposFecha.map(campo => fechaISO(datos[campo])).find(Boolean);
      return datos[campoSlug] === slug && fechaEnRango(date, rango) ? [{ ref: doc.ref, date }] : [];
    })
    .sort((a, b) => b.date.localeCompare(a.date));

  const refs = candidatos.slice(0, MAX_DETALLES).map(({ ref }) => ref);
  const docs = refs.length ? await db.getAll(...refs, { fieldMask: [...new Set([campoSlug, ...camposFecha, ...fieldMask])] }) : [];
  return {
    records: docs.flatMap(doc => {
      const datos = doc.data();
      const date = datos && camposFecha.map(campo => fechaISO(datos[campo])).find(Boolean);
      return datos?.[campoSlug] === slug && fechaEnRango(date, rango) ? [{ id: doc.id, date, datos }] : [];
    }),
    truncated: candidatos.length > MAX_DETALLES || consultas.some(({ corte }) => Boolean(corte))
  };
}

function resumirEmbudo(recorridos, truncated) {
  const stages = { created: 0, opened: 0, confirmed: 0 };
  const devices = new Map();
  const origins = new Map();
  let confirmedWithoutOpen = 0;

  for (const { created, opened, confirmed } of recorridos.values()) {
    if (!created) continue;
    const apertura = opened.filter(fecha => fecha >= created.fecha).sort()[0];
    const pago = Boolean(apertura && confirmed.some(fecha => fecha >= apertura));
    if (!pago && confirmed.some(fecha => fecha >= created.fecha)) confirmedWithoutOpen++;

    stages.created++;
    stages.opened += Number(Boolean(apertura));
    stages.confirmed += Number(pago);

    for (const [grupo, key] of [[devices, created.dispositivo], [origins, created.origen]]) {
      if (!grupo.has(key)) grupo.set(key, { key, created: 0, opened: 0, confirmed: 0 });
      const cifras = grupo.get(key);
      cifras.created++;
      cifras.opened += Number(Boolean(apertura));
      cifras.confirmed += Number(pago);
    }
  }

  const ordenar = grupo => [...grupo.values()].sort((a, b) => b.created - a.created || a.key.localeCompare(b.key));
  return { unit: 'checkouts', stages, truncated, confirmedWithoutOpen,
    breakdown: { devices: ordenar(devices), origins: ordenar(origins) } };
}

async function actividadCursoTecCapital(db, slug, rango) {
  const atribuciones = [null, ...OFERTAS_PROMOCIONALES.filter(oferta => oferta.destinoSlug === slug).map(oferta => oferta.origenSlug), 'sin_atribucion'];
  const eventos = await Promise.all(atribuciones.map(origen => consultar(
    coleccionEventos(db, origen, slug), 'fechaEn', [...CAMPOS_EVENTOS, 'modo', 'duracionSeg', 'checkoutRef', 'mideCompleto', 'completo'], rango.inicioISO, rango.fin
  )));
  const video = {};
  const embudo = { created: new Set(), opened: new Set(), confirmed: new Set() };
  const recorridos = new Map();
  const origins = [];
  const corte = eventos.map(({ corte }) => corte).sort().at(-1);

  for (const [index, { docs }] of eventos.entries()) {
    const origen = atribuciones[index];
    const totales = {};
    for (const doc of docs) {
      const { tipo, fechaEn, modo, duracionSeg, checkoutRef, dispositivo, mideCompleto, completo } = doc.data();
      const fecha = fechaISO(fechaEn);
      if (!fechaEnRango(fecha, rango) || fechaLocal(new Date(fecha)) <= corte) continue;
      const metrica = METRICAS_EVENTOS.get(tipo);
      if (metrica) totales[metrica] = (totales[metrica] || 0) + 1;
      const etapa = ESTADOS_CHECKOUT.get(tipo);
      if (etapa) embudo[etapa].add(checkoutRef || doc.id);
      if (etapa && typeof checkoutRef === 'string' && REFERENCIA_CHECKOUT.test(checkoutRef)) {
        if (!recorridos.has(checkoutRef)) recorridos.set(checkoutRef, { created: null, opened: [], confirmed: [] });
        const recorrido = recorridos.get(checkoutRef);
        if (etapa !== 'created') {
          recorrido[etapa].push(fecha);
        } else if (!recorrido.created || fecha < recorrido.created.fecha) {
          recorrido.created = { fecha, dispositivo: DISPOSITIVOS[normalizarDispositivo(dispositivo)], origen: origen || 'direct' };
        }
      }
      if (tipo === 'video_reproducido') {
        video.plays = (video.plays || 0) + 1;
        if (mideCompleto === true) video.completed ??= 0;
        if (modo === 'manual') video.manual = (video.manual || 0) + 1;
        if (modo === 'automatico') video.automatic = (video.automatic || 0) + 1;
      }
      if (tipo === 'video_tiempo' && Number.isSafeInteger(duracionSeg) && duracionSeg >= 0) {
        video.seconds = (video.seconds || 0) + duracionSeg;
        if (completo === true) video.completed = (video.completed ?? 0) + 1;
      }
    }
    if (Object.keys(totales).length) {
      const name = origen === 'sin_atribucion' ? 'Sin atribución' : NOMBRES_CURSOS[origen] || 'Directo';
      origins.push({ name, ...totales });
    }
  }
  const checkout = Object.fromEntries(Object.entries(embudo).filter(([, refs]) => refs.size).map(([etapa, refs]) => [etapa, refs.size]));
  return {
    origins,
    ...(Object.keys(video).length ? { video } : {}),
    ...(Object.keys(checkout).length ? { checkout } : {}),
    funnel: resumirEmbudo(recorridos, Boolean(corte)),
    truncated: Boolean(corte)
  };
}

async function detalleTecCapital(db, slug, days, ahora = new Date()) {
  const rango = rangoTecCapital(days, ahora);
  const [pedidos, solicitudes, emitidos, enviados, [curso], actividad] = await Promise.all([
    leerRegistrosCurso(db, slug, rango, 'comprasCurso', 'slug', ['confirmadoEn', 'fechaCompra'], CAMPOS_PEDIDOS),
    leerRegistrosCurso(db, slug, rango, 'solicitudesCertificado', 'slug', ['fechaSolicitud'], ['nombreCompleto', 'email', 'folio', 'estado']),
    leerRegistrosCurso(db, slug, rango, 'certificados', 'cursoSlug', ['fechaEmision'], ['nombre', 'email', 'folio', 'estado']),
    leerRegistrosCurso(db, slug, rango, 'comprasCurso', 'slug', ['fechaEnvioCertificado'], ['nombre', 'email', 'certificadoEnviado'], true),
    db.getAll(db.collection('cursosVenta').doc(slug), { fieldMask: CAMPOS_PRECIOS }),
    actividadCursoTecCapital(db, slug, rango)
  ]);
  const orders = pedidos.records.map(({ date, datos }) => {
    const status = ESTADOS_COMPRA.get(datos.estado);
    const origin = Object.hasOwn(NOMBRES_CURSOS, datos.promoOrigenSlug) ? NOMBRES_CURSOS[datos.promoOrigenSlug] : '';
    const monto = datos.montoPagadoCentavos;
    return {
      date, ...(status ? { status } : {}), name: texto(datos.nombre, 160), email: texto(datos.email, 320), phone: texto(datos.whatsapp, 40),
      ...(origin ? { origin } : {}), device: DISPOSITIVOS[normalizarDispositivo(datos.dispositivo)],
      ...(Number.isSafeInteger(monto) && monto >= 0 ? { amountCents: monto } : {}),
      currency: /^[a-z]{3}$/i.test(datos.moneda || '') ? datos.moneda.toUpperCase() : 'MXN'
    };
  }).sort((a, b) => b.date.localeCompare(a.date));

  const certificados = new Map();
  function guardarCertificado(id, date, datos, status) {
    const email = texto(datos.email, 320);
    const key = email ? email.toLowerCase() : id;
    const anterior = certificados.get(key);
    if (anterior?.status === status && anterior.date > date) return;
    certificados.set(key, {
      date, name: texto(datos.nombreCompleto || datos.nombre, 160) || anterior?.name || '', email,
      folio: texto(datos.folio, 60) || anterior?.folio || '', status
    });
  }
  for (const { id, date, datos } of solicitudes.records) {
    guardarCertificado(id, date, datos, texto(datos.estado, 40) || 'pendiente');
  }
  for (const { id, date, datos } of emitidos.records) {
    guardarCertificado(id, date, datos, texto(datos.estado, 40) || 'emitido');
  }
  for (const { id, date, datos } of enviados.records) {
    if (datos.certificadoEnviado === true) guardarCertificado(id, date, datos, 'enviado');
  }
  const certificates = [...certificados.values()].sort((a, b) => b.date.localeCompare(a.date));
  const precios = curso.data();
  let prices;
  if (precios && /^mxn$/i.test(precios.moneda || 'mxn')) {
    prices = { currency: 'MXN' };
    const regular = precios.precioNormalCentavos ?? Math.round(precios.precioNormal * 100);
    const lanzamiento = precios.precioLanzamientoCentavos ?? Math.round(precios.precioLanzamiento * 100);
    const vigente = precioVigenteCentavos(precios);
    if (Number.isSafeInteger(regular) && regular >= 0) prices.regularCents = regular;
    if (Number.isSafeInteger(lanzamiento) && lanzamiento >= 0) prices.launchCents = lanzamiento;
    if (Number.isSafeInteger(vigente) && vigente > 0) prices.currentCents = vigente;
    if (Object.keys(prices).length === 1) prices = undefined;
  }

  return {
    source: 'vision', slug, generatedAt: rango.fin, timeZone: ZONA_HORARIA, ...actividad,
    truncated: pedidos.truncated || solicitudes.truncated || emitidos.truncated || enviados.truncated || actividad.truncated || certificates.length > MAX_DETALLES,
    orders, certificates: certificates.slice(0, MAX_DETALLES), ...(prices ? { prices } : {})
  };
}

async function bandejaTecCapital(db, slug, days) {
  const rango = rangoTecCapital(days, new Date());
  const [pedidos, solicitudes, envios] = await Promise.all([
    leerRegistrosCurso(db, slug, rango, 'comprasCurso', 'slug', ['confirmadoEn', 'fechaCompra'], ['estado', 'nombre', 'email', 'montoPagadoCentavos']),
    leerRegistrosCurso(db, slug, rango, 'solicitudesCertificado', 'slug', ['fechaSolicitud'], ['nombreCompleto', 'email', 'folio', 'estado']),
    leerRegistrosCurso(db, slug, rango, 'comprasCurso', 'slug', ['fechaEnvioCertificado'], ['email', 'certificadoEnviado'], true)
  ]);
  const idSeguro = (tipo, id) => createHash('sha256').update(tipo + ':' + id).digest('hex');
  const entrega = new Map();
  for (const { date, datos } of envios.records) {
    const email = texto(datos.email, 254).toLowerCase();
    if (email && datos.certificadoEnviado === true && date > (entrega.get(email) || '')) entrega.set(email, date);
  }
  return {
    source: 'vision', slug, truncated: pedidos.truncated || solicitudes.truncated || envios.truncated,
    purchases: pedidos.records.filter(({ datos }) => datos.estado === 'confirmado' && datos.montoPagadoCentavos !== 0)
      .map(({ id, date, datos }) => ({
        id: idSeguro('compra', id), date, name: texto(datos.nombre, 160), email: texto(datos.email, 254)
      })),
    requests: solicitudes.records.map(({ id, date, datos }) => {
      const email = texto(datos.email, 254);
      const deliveredAt = entrega.get(email.toLowerCase());
      return { id: idSeguro('solicitud', id), date, name: texto(datos.nombreCompleto, 160), email,
        status: deliveredAt >= date ? 'enviado' : texto(datos.estado, 48) || 'pendiente', folio: texto(datos.folio, 80),
        ...(deliveredAt >= date ? { deliveredAt } : {}) };
    })
  };
}

function registrarMetricasTecCapital(app, db, tokenHash, log = console) {
  const hashConfigurado = /^[a-f0-9]{64}$/i.test(tokenHash || '') ? Buffer.from(tokenHash, 'hex') : null;
  const manejar = async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    if (!hashConfigurado) return res.status(503).json({ error: 'Sin conexión de métricas configurada' });

    const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/i.exec(req.get('authorization') || '')?.[1];
    if (req.get('origin') || !token || !timingSafeEqual(createHash('sha256').update(token).digest(), hashConfigurado)) {
      return res.status(401).json({ error: 'No autorizado' });
    }

    const slug = req.params?.slug;
    if (slug && !CURSOS_MEDIDOS.includes(slug)) return res.status(404).json({ error: 'Curso no disponible' });
    const dias = req.query.days ?? (slug ? '30' : '365');
    if (typeof dias !== 'string' || !/^[1-9]\d{0,2}$/.test(dias) || Number(dias) > 365) {
      return res.status(400).json({ error: 'days debe estar entre 1 y 365' });
    }

    try {
      if (slug && req.query.inbox === '1') return res.json(await bandejaTecCapital(db, slug, Number(dias)));
      return res.json(await (slug ? detalleTecCapital(db, slug, Number(dias)) : resumenTecCapital(db, Number(dias))));
    } catch (error) {
      log.error('No se pudieron consultar las métricas de Tec Capital', error.code || error.name);
      return res.status(502).json({ error: 'No se pudieron consultar las métricas de Visión Pecuaria' });
    }
  };
  app.get('/internal/tec-capital/cursos', manejar);
  app.get('/internal/tec-capital/cursos/:slug', manejar);
}

module.exports = { registrarMetricasTecCapital, resumenTecCapital, detalleTecCapital };
