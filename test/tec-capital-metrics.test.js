const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { FakeDB } = require('./fakes');
const { coleccionEventos } = require('../promocion-analytics');
const { registrarMetricasTecCapital, resumenTecCapital, detalleTecCapital } = require('../tec-capital-metrics');

test('suma compras históricas y eventos por curso y fecha de México, sin duplicar ni exportar detalles', async () => {
  const db = new FakeDB();
  const gallinas = 'gallinas-de-postura';
  const embutidos = 'embutidos-artesanales';
  const datosPersonales = { uid: 'alumno-id', email: 'alumno@example.com', nombre: 'Nombre' };
  const hoy = '2026-12-01T06:00:00.000Z';
  const anoche = '2026-12-01T05:59:00.000Z';
  const directo = coleccionEventos(db, null, gallinas);
  const promocion = coleccionEventos(db, gallinas, embutidos);
  const compras = db.collection('comprasCurso');
  await Promise.all([
    directo.doc('visita').set({ ...datosPersonales, fechaEn: hoy, tipo: 'pagina_visitada', dispositivo: 'telefono' }),
    directo.doc('video').set({ ...datosPersonales, fechaEn: anoche, tipo: 'video_reproducido' }),
    directo.doc('checkout').set({ ...datosPersonales, fechaEn: hoy, tipo: 'checkout_creado' }),
    promocion.doc('enlace').set({ ...datosPersonales, fechaEn: hoy, tipo: 'enlace_abierto' }),
    promocion.doc('alumno').set({ ...datosPersonales, fechaEn: hoy, tipo: 'ya_pague' }),
    compras.doc('cs_historial').set({ ...datosPersonales, slug: gallinas, estado: 'confirmado', fechaCompra: anoche, montoPagadoCentavos: 55000 }),
    compras.doc('cs_confirmada').set({ ...datosPersonales, slug: embutidos, estado: 'confirmado', fechaCompra: anoche, confirmadoEn: hoy, montoPagadoCentavos: 45000, moneda: 'mxn' }),
    compras.doc('cs_gratis').set({ ...datosPersonales, slug: embutidos, estado: 'confirmado', fechaCompra: hoy, montoPagadoCentavos: 0, moneda: 'mxn' }),
    compras.doc('cs_pendiente').set({ ...datosPersonales, slug: embutidos, estado: 'pendiente', fechaCompra: hoy, montoPagadoCentavos: 55000, moneda: 'mxn' }),
    compras.doc('cs_otro').set({ ...datosPersonales, slug: 'sexaje-avicola', estado: 'confirmado', fechaCompra: hoy, montoPagadoCentavos: 55000, moneda: 'mxn' })
  ]);

  const res = await resumenTecCapital(db, 365, new Date('2026-12-01T10:00:00.000Z'));
  assert.deepEqual(res, {
    source: 'vision', generatedAt: '2026-12-01T10:00:00.000Z', timeZone: 'America/Mexico_City',
    courses: [
      { slug: gallinas, truncated: false, daily: [
        { date: '2026-11-30', plays: 1, enrollments: 1, payments: 1, collectedCents: 55000 },
        { date: '2026-12-01', visits: 1, devices: { phone: 1, desktop: 0, tablet: 0, unknown: 0 } }
      ] },
      { slug: embutidos, truncated: false, daily: [
        { date: '2026-12-01', offerOpens: 1, paidClicks: 1, enrollments: 2, payments: 1, collectedCents: 45000 }
      ] }
    ]
  });
});

test('requiere el secreto dedicado, limita el intervalo y evita cache público', async () => {
  const secreto = 'test-token-with-at-least-thirty-two-characters';
  const hash = createHash('sha256').update(secreto).digest('hex');
  let consultas = 0;
  const db = new FakeDB();
  const collection = db.collection.bind(db);
  db.collection = name => { consultas++; return collection(name); };

  async function consultar(tokenHash, headers = {}, query = {}, slug) {
    const rutas = new Map();
    registrarMetricasTecCapital({ get(path, fn) {
      rutas.set(path, fn);
    } }, db, tokenHash);
    const handler = rutas.get(slug ? '/internal/tec-capital/cursos/:slug' : '/internal/tec-capital/cursos');
    const result = { status: 200, headers: {} };
    await handler({ get: name => headers[name], query, params: { slug } }, {
      status(code) { result.status = code; return this; },
      setHeader(name, value) { result.headers[name] = value; },
      json(data) { result.data = data; }
    });
    return result;
  }

  const auth = { authorization: `Bearer ${secreto}` };
  assert.equal((await consultar(undefined, auth)).status, 503);
  assert.equal((await consultar(hash)).status, 401);
  assert.equal((await consultar(hash, { authorization: `Bearer ${secreto}x` })).status, 401);
  assert.equal((await consultar(hash, { ...auth, origin: 'https://visionpecuariamx.com' })).status, 401);
  assert.equal((await consultar(hash, auth, { days: '366' })).status, 400);
  assert.equal((await consultar(hash, auth, {}, 'sexaje-avicola')).status, 404);
  assert.equal((await consultar(hash, {}, {}, 'embutidos-artesanales')).status, 401);
  assert.equal(consultas, 0);
  const permitido = await consultar(hash, auth, { days: '30' });
  assert.equal(permitido.status, 200);
  assert.equal(permitido.headers['Cache-Control'], 'private, no-store');
  assert.ok(consultas > 0);
  const now = new Date(Date.now() - 1000).toISOString();
  const slug = 'embutidos-artesanales';
  await collection('comprasCurso').doc('privado-stripe').set({ slug, estado:'confirmado', confirmadoEn:now,
    nombre:'Persona pagada', email:'alumno@example.test', montoPagadoCentavos:55000 });
  await collection('certificados').doc('privado-emitido').set({ cursoSlug:slug, fechaEmision:now, nombre:'Certificado sin solicitud' });
  await collection('solicitudesCertificado').doc('privado-solicitud').set({ slug, fechaSolicitud:now,
    nombreCompleto:'Persona solicitante', estado:'pendiente' });
  const inbox = await consultar(hash,auth,{ days:'2', inbox:'1' },slug);
  assert.equal(inbox.status,200);
  assert.equal(inbox.data.purchases[0].name,'Persona pagada');
  assert.equal(inbox.data.requests[0].name,'Persona solicitante');
  assert.match(inbox.data.requests[0].id,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(inbox.data),/privado|55000|Certificado sin solicitud/);
});

test('la ficha incluye contactos del curso, precios y certificados sin transferir identificadores', async () => {
  const db = new FakeDB();
  const gallinas = 'gallinas-de-postura';
  const embutidos = 'embutidos-artesanales';
  const hoy = '2026-12-01T06:30:00.000Z';
  const antiguo = '2026-05-01T06:30:00.000Z';
  const alumno = { nombre: 'Persona', email: 'alumno@example.com', whatsapp: '+52 5555555555' };
  const checkoutRef = 'a'.repeat(64);
  const directo = coleccionEventos(db, null, embutidos);
  const promocion = coleccionEventos(db, gallinas, embutidos);
  const sinAtribucion = coleccionEventos(db, 'sin_atribucion', embutidos);
  const compras = db.collection('comprasCurso');
  await Promise.all([
    compras.doc('cs_detail_secret').set({ ...alumno, slug: embutidos, estado: 'confirmado', fechaCompra: antiguo, confirmadoEn: hoy,
      montoPagadoCentavos: 45000, moneda: 'mxn', dispositivo: 'telefono', promoOrigenSlug: gallinas }),
    compras.doc('cs_otro_curso').set({ ...alumno, email: 'ajena@example.com', slug: gallinas, estado: 'confirmado', fechaCompra: hoy }),
    compras.doc('cs_certificado_anterior').set({ ...alumno, email: 'anterior@example.com', slug: embutidos, estado: 'confirmado',
      fechaCompra: antiguo, certificadoEnviado: true, fechaEnvioCertificado: new Date(hoy) }),
    db.collection('cursosVenta').doc(embutidos).set({ precioNormalCentavos: 105000, precioLanzamientoCentavos: 55000, moneda: 'mxn', video: 'private-video' }),
    db.collection('solicitudesCertificado').doc('solicitud').set({ slug: embutidos, fechaSolicitud: hoy, email: alumno.email, nombreCompleto: 'Persona registrada', estado: 'pendiente' }),
    db.collection('certificados').doc('certificado').set({ cursoSlug: embutidos, fechaEmision: hoy, email: alumno.email, nombre: 'Persona certificada', estado: 'emitido', folio: 'VP-2026-0001', url: 'private-cert-url' }),
    directo.doc('directo').set({ fechaEn: hoy, tipo: 'pagina_visitada', dispositivo: 'telefono' }),
    promocion.doc('promo').set({ fechaEn: hoy, tipo: 'enlace_abierto' }),
    promocion.doc('play').set({ fechaEn: hoy, tipo: 'video_reproducido', modo: 'manual' }),
    promocion.doc('tiempo').set({ fechaEn: hoy, tipo: 'video_tiempo', duracionSeg: 175 }),
    promocion.doc('inicio').set({ fechaEn: hoy, tipo: 'checkout_creado', checkoutRef }),
    promocion.doc('reintento').set({ fechaEn: hoy, tipo: 'checkout_creado', checkoutRef }),
    promocion.doc('montaje').set({ fechaEn: hoy, tipo: 'checkout_montado', checkoutRef }),
    sinAtribucion.doc('compra').set({ fechaEn: hoy, tipo: 'compra_pagada' })
  ]);
  const getAll = db.getAll.bind(db);
  db.getAll = (...args) => {
    assert.ok(args.at(-1).fieldMask.length > 0);
    assert.ok(args.slice(0, -1).every(ref => ref.id !== 'cs_otro_curso'));
    return getAll(...args);
  };

  const res = await detalleTecCapital(db, embutidos, 30, new Date('2026-12-01T10:00:00.000Z'));
  assert.deepEqual(res, {
    source: 'vision', slug: embutidos, generatedAt: '2026-12-01T10:00:00.000Z', timeZone: 'America/Mexico_City', truncated: false,
    orders: [{ date: hoy, status: 'confirmed', name: alumno.nombre, email: alumno.email, phone: alumno.whatsapp,
      origin: 'Gallinas de Postura', device: 'phone', amountCents: 45000, currency: 'MXN' }],
    certificates: [{ date: hoy, name: 'Persona certificada', email: alumno.email, folio: 'VP-2026-0001', status: 'emitido' },
      { date: hoy, name: alumno.nombre, email: 'anterior@example.com', folio: '', status: 'enviado' }],
    prices: { currency: 'MXN', regularCents: 105000, launchCents: 55000, currentCents: 55000 },
    origins: [{ name: 'Directo', visits: 1 }, { name: 'Gallinas de Postura', offerOpens: 1, plays: 1 }],
    video: { plays: 1, seconds: 175, manual: 1 },
    checkout: { created: 1, opened: 1, confirmed: 1 },
    funnel: {
      unit: 'checkouts', stages: { created: 1, opened: 1, confirmed: 0 }, truncated: false, confirmedWithoutOpen: 0,
      breakdown: {
        devices: [{ key: 'unknown', created: 1, opened: 1, confirmed: 0 }],
        origins: [{ key: gallinas, created: 1, opened: 1, confirmed: 0 }]
      }
    }
  });
});

test('el embudo deduplica cada checkout y conserva solo las etapas en orden de la misma sesión', async () => {
  const db = new FakeDB();
  const slug = 'embutidos-artesanales';
  const promoSlug = 'gallinas-de-postura';
  const directo = coleccionEventos(db, null, slug);
  const promocion = coleccionEventos(db, promoSlug, slug);
  const otroCurso = coleccionEventos(db, null, promoSlug);
  const escribir = (coleccion, id, tipo, fechaEn, ref, dispositivo) => coleccion.doc(id).set({
    tipo, fechaEn: `2026-12-01T${fechaEn}Z`, checkoutRef: ref ? ref.repeat(64) : null, dispositivo
  });
  await Promise.all([
    escribir(directo, 'creado', 'checkout_creado', '06:00:00.000', 'a', 'telefono'),
    escribir(directo, 'reintento', 'checkout_creado', '06:00:01.000', 'a', 'computadora'),
    escribir(directo, 'montado', 'checkout_montado', '06:01:00.000', 'a'),
    escribir(directo, 'montado-duplicado', 'checkout_montado', '06:01:03.000', 'a'),
    escribir(directo, 'pagado', 'compra_pagada', '06:02:00.000', 'a'),
    escribir(directo, 'pagado-reintento', 'compra_pagada', '06:02:03.000', 'a'),
    escribir(promocion, 'creado', 'checkout_creado', '06:00:00.000', 'b', 'tableta'),
    escribir(promocion, 'pagado', 'compra_pagada', '06:01:00.000', 'b'),
    escribir(promocion, 'montado-tarde', 'checkout_montado', '06:02:00.000', 'b'),
    escribir(promocion, 'creado-sin-montar', 'checkout_creado', '06:00:00.000', 'c', 'tableta'),
    escribir(promocion, 'apertura-previa', 'checkout_montado', '05:58:00.000', 'c'),
    escribir(otroCurso, 'montado-otro-curso', 'checkout_montado', '06:01:00.000', 'c'),
    escribir(otroCurso, 'pagado-otro-curso', 'compra_pagada', '06:02:00.000', 'c'),
    escribir(directo, 'creado-anoche', 'checkout_creado', '05:59:59.999', 'd'),
    escribir(directo, 'montado-hoy', 'checkout_montado', '06:01:00.000', 'd'),
    escribir(directo, 'pagado-hoy', 'compra_pagada', '06:02:00.000', 'd'),
    escribir(directo, 'cobro-historico', 'compra_pagada', '06:03:00.000')
  ]);

  const { funnel, checkout } = await detalleTecCapital(db, slug, 1, new Date('2026-12-01T10:00:00.000Z'));
  assert.deepEqual(funnel, {
    unit: 'checkouts', stages: { created: 3, opened: 2, confirmed: 1 }, truncated: false, confirmedWithoutOpen: 1,
    breakdown: {
      devices: [{ key: 'tablet', created: 2, opened: 1, confirmed: 0 }, { key: 'phone', created: 1, opened: 1, confirmed: 1 }],
      origins: [{ key: promoSlug, created: 2, opened: 1, confirmed: 0 }, { key: 'direct', created: 1, opened: 1, confirmed: 1 }]
    }
  });
  assert.deepEqual(checkout, { created: 3, opened: 3, confirmed: 4 });
});

test('el embudo indica si la consulta descartó días parciales', async () => {
  const db = new FakeDB();
  const slug = 'embutidos-artesanales';
  const eventos = coleccionEventos(db, null, slug);
  const base = { fechaEn: '2026-11-30T19:00:00.000Z', tipo: 'pagina_visitada' };
  await Promise.all(Array.from({ length: 5001 }, (_, i) => eventos.doc(String(i)).set(base)));
  const intento = { fechaEn: '2026-12-01T08:00:00.000Z', tipo: 'checkout_creado', checkoutRef: 'e'.repeat(64) };
  await eventos.doc('actual').set(intento);
  const { funnel, truncated } = await detalleTecCapital(db, slug, 2, new Date('2026-12-01T10:00:00.000Z'));
  assert.equal(truncated, true);
  assert.equal(funnel.truncated, true);
  assert.deepEqual(funnel.stages, { created: 1, opened: 0, confirmed: 0 });
});
