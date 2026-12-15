'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { crearPromocionesSalida } = require('../promocion-salida');
const { nuevaClaveEntrada, claveEntradaValida } = require('../entrada-checkout');
const { FakeDB, fakeStripe } = require('./fakes');

async function escenario({
  slug = 'gallinas-de-postura', monto = 55000, hora = '2026-12-15T17:00:00Z', cambios
} = {}) {
  let reloj = Date.parse(hora);
  const db = new FakeDB();
  await db.collection('cursosVenta').doc(slug).set({ activo: true, precioLanzamientoCentavos: monto });
  const registros = {};
  const stripe = fakeStripe(registros);
  const servicio = crearPromocionesSalida({ db, stripe, ahora: () => reloj });
  const { claveEntrada, huellaEntrada } = nuevaClaveEntrada();
  const original = await stripe.checkout.sessions.create({
    mode: 'payment', ui_mode: 'embedded', metadata: { tipo: 'curso', slug, huellaEntrada, regaloSlug: 'sexaje-avicola' },
    customer_email: 'alumno@example.test',
    return_url: 'https://www.visionpecuariamx.com/' + slug + '.html?session_id={CHECKOUT_SESSION_ID}',
    line_items: [{ price_data: { currency: 'mxn', unit_amount: monto }, quantity: 1 }],
    expires_at: reloj / 1000 + 86_400
  });
  const sesion = registros[original.id];
  Object.assign(sesion, cambios);
  return {
    slug, stripe, db, servicio, sesion, registros, datos: { checkout: original.id, claveEntrada },
    avanzar(minutos) { reloj += minutos * 60_000; }
  };
}

test('cotiza ambos cursos según el precio exacto del intento y canjea una sola vez', async () => {
  for (const [slug, monto] of [['gallinas-de-postura', 55000], ['embutidos-artesanales', 60350]]) {
    const { stripe, servicio, sesion, datos, registros } = await escenario({
      slug, monto, cambios: { payment_intent: { status: 'requires_payment_method' } }
    });
    const oferta = await servicio.cotizar(slug, { ...datos, montoCentavos: 1 });
    assert.deepEqual(oferta, {
      disponible: true, anteriorCentavos: monto, ofertaCentavos: monto - 7000,
      moneda: 'MXN', venceEn: '2026-12-16T05:29:00.000Z'
    });
    assert.equal(sesion.status, 'open');
    const pago = await servicio.canjear(slug, { ...datos, montoCentavos: 1, email: 'otro@example.test' });
    const reintento = await servicio.canjear(slug, datos);
    assert.deepEqual(reintento, pago);
    assert.equal(pago.montoCentavos, oferta.ofertaCentavos);
    assert.equal(pago.moneda, 'MXN');
    assert.equal(sesion.payment_intent.status, 'canceled');
    assert.deepEqual(stripe.checkoutExpirados, [sesion.id]);
    assert.equal(stripe.checkoutCreados.length, 2);
    assert.equal(registros[pago.sessionId].return_url, sesion.return_url);
    assert.equal(registros[pago.sessionId].customer_email, sesion.customer_email);
    assert.equal(pago.metadata.regaloSlug, 'sexaje-avicola');
    assert.equal(stripe.checkoutCreados.at(-1).allow_promotion_codes, false);
    assert.ok(claveEntradaValida(pago.claveEntrada, pago.metadata.huellaEntrada));
    assert.notEqual(pago.claveEntrada, datos.claveEntrada);
    assert.equal(await servicio.cotizar(slug, { checkout: pago.sessionId, claveEntrada: pago.claveEntrada }), null);
    registros[pago.sessionId].status = 'complete';
    registros[pago.sessionId].payment_status = 'paid';
    assert.equal(await servicio.canjear(slug, datos), null);
  }
});

test('rechaza abonos en curso, cupones aplicados, prueba ajena y cursos no elegibles', async () => {
  for (const cambios of [
    { status: 'complete' },
    { status: 'complete', payment_status: 'paid' },
    { payment_intent: { status: 'processing' } },
    { payment_intent: { status: 'requires_action' } },
    { payment_intent: { status: 'requires_capture' } },
    { total_details: { amount_discount: 2000 } },
    { currency: 'usd' }
  ]) {
    const { servicio, slug, datos } = await escenario({ cambios });
    assert.equal(await servicio.cotizar(slug, datos), null, JSON.stringify(cambios));
    assert.equal(await servicio.canjear(slug, datos), null);
  }
  const { servicio, slug, datos, sesion, db } = await escenario();
  assert.equal(await servicio.canjear(slug, datos), null);
  assert.equal(await servicio.cotizar('embutidos-artesanales', datos), null);
  assert.equal(await servicio.cotizar('sexaje-avicola', datos), null);
  assert.equal(await servicio.cotizar(slug, { ...datos, claveEntrada: '0'.repeat(64) }), null);
  sesion.metadata.promoOrigenSlug = 'embutidos-artesanales';
  assert.equal(await servicio.cotizar(slug, datos), null);
  delete sesion.metadata.promoOrigenSlug;
  await db.collection('cursosVenta').doc(slug).set({ activo: false });
  assert.equal(await servicio.cotizar(slug, datos), null);
});

test('si Stripe confirma la compra original entre la cotización y el cierre, no crea otro pago', async () => {
  const { servicio, stripe, slug, datos, sesion } = await escenario();
  assert.ok(await servicio.cotizar(slug, datos));
  stripe.checkout.sessions.expire = async () => {
    sesion.status = 'complete';
    sesion.payment_status = 'paid';
    throw new Error('La sesión se completó antes de poder expirar.');
  };
  assert.equal(await servicio.canjear(slug, datos), null);
  assert.equal(stripe.checkoutCreados.length, 1);
});

test('reintenta una interrupción después de crear Stripe con el mismo pago, clave y monto', async () => {
  const { servicio, stripe, slug, datos } = await escenario();
  assert.ok(await servicio.cotizar(slug, datos));
  const crear = stripe.checkout.sessions.create;
  stripe.checkout.sessions.create = async (...args) => {
    await crear(...args);
    throw Object.assign(new Error('Conexión interrumpida después de crear el pago.'), { code: 'idempotency_key_in_use' });
  };
  await assert.rejects(servicio.canjear(slug, datos), { code: 'idempotency_key_in_use' });
  stripe.checkout.sessions.create = crear;
  const reintento = await servicio.canjear(slug, datos);
  assert.equal(reintento.montoCentavos, 48000);
  assert.equal(stripe.checkoutCreados.length, 2);
  assert.equal(stripe.checkoutExpirados.length, 1);
});

test('respeta el vencimiento de la cotización y de Stripe en la fecha local de CDMX', async () => {
  const { servicio, slug, datos, sesion, avanzar } = await escenario({ hora: '2026-12-16T05:28:00Z' });
  assert.ok(await servicio.cotizar(slug, datos));
  avanzar(2);
  assert.equal(await servicio.canjear(slug, datos), null);
  assert.equal(await servicio.cotizar(slug, datos), null);
  assert.equal(sesion.status, 'open');
});
