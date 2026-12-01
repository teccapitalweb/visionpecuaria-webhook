const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { FakeDB } = require('./fakes');
const { coleccionEventos } = require('../promocion-analytics');
const { registrarMetricasTecCapital, resumenTecCapital } = require('../tec-capital-metrics');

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

  async function consultar(tokenHash, headers = {}, query = {}) {
    let handler;
    registrarMetricasTecCapital({ get(path, fn) {
      assert.equal(path, '/internal/tec-capital/cursos');
      handler = fn;
    } }, db, tokenHash);
    const result = { status: 200, headers: {} };
    await handler({ get: name => headers[name], query }, {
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
  assert.equal(consultas, 0);
  const permitido = await consultar(hash, auth, { days: '30' });
  assert.equal(permitido.status, 200);
  assert.equal(permitido.headers['Cache-Control'], 'private, no-store');
  assert.ok(consultas > 0);
});
