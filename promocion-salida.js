'use strict';

const { createHash, createHmac } = require('node:crypto');
const { claveEntradaValida } = require('./entrada-checkout');

const DESCUENTO_CENTAVOS = 7000;
const MINIMO_MXN = 1000;
const MARGEN_STRIPE_SEGUNDOS = 31 * 60;
const CURSOS = new Set(['gallinas-de-postura', 'embutidos-artesanales']);
const SESION = /^cs_(?:live|test)_[a-zA-Z0-9_]{1,160}$/;
const CLAVE = /^[a-f0-9]{64}$/;
const zonaMexico = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit', timeZoneName: 'longOffset'
});

function medianocheMexico(ahora) {
  const partes = Object.fromEntries(zonaMexico.formatToParts(ahora).map(({ type, value }) => [type, value]));
  const diaSiguiente = Date.UTC(Number(partes.year), Number(partes.month) - 1, Number(partes.day) + 1);
  const zona = zonaMexico.formatToParts(diaSiguiente + 12 * 3_600_000).find(parte => parte.type === 'timeZoneName');
  const offset = /^GMT([+-])(\d{2}):(\d{2})$/.exec(zona?.value);
  if (!offset) throw new Error('No se pudo calcular la vigencia de la promoción.');
  const diferenciaSegundos = (Number(offset[2]) * 60 + Number(offset[3])) * 60 * (offset[1] === '-' ? -1 : 1);
  return diaSiguiente / 1000 - diferenciaSegundos;
}

function disponible(sesion) {
  return sesion.status === 'open' &&
    (!sesion.payment_intent || sesion.payment_intent.status === 'requires_payment_method');
}

function expiradaSinPago(sesion) {
  return sesion.status === 'expired' &&
    (!sesion.payment_intent || sesion.payment_intent.status === 'canceled');
}

function originalElegible(sesion, slug, checkout, claveEntrada) {
  const meta = sesion?.metadata;
  const lineas = sesion?.line_items?.data;
  const linea = lineas?.[0];
  return sesion?.id === checkout && sesion.mode === 'payment' && sesion.ui_mode === 'embedded' &&
    sesion.currency === 'mxn' && sesion.payment_status === 'unpaid' &&
    Number.isSafeInteger(sesion.amount_total) && sesion.amount_total - DESCUENTO_CENTAVOS >= MINIMO_MXN &&
    sesion.amount_total === sesion.amount_subtotal && sesion.total_details?.amount_discount === 0 &&
    lineas?.length === 1 && linea.quantity === 1 && typeof linea.price?.product === 'string' &&
    Number.isSafeInteger(sesion.expires_at) && Boolean(sesion.return_url) && meta?.tipo === 'curso' &&
    meta.slug === slug && !meta.promoOrigenSlug && !meta.promoDescuentoCentavos && !meta.promoSalidaOrigen &&
    claveEntradaValida(claveEntrada, meta.huellaEntrada);
}

function crearPromocionesSalida({ db, stripe, ahora = () => Date.now() }) {
  const segundos = () => Math.floor(ahora() / 1000);
  const sesiones = stripe.checkout.sessions;
  const opciones = { expand: ['payment_intent', 'line_items'] };
  const ref = checkout => db.collection('promocionesSalidaCurso').doc(checkout);

  async function recuperar(id) {
    try {
      return await sesiones.retrieve(id, opciones);
    } catch (error) {
      if (error.code === 'resource_missing') return null;
      throw error;
    }
  }

  async function leerOriginal(slug, datos) {
    const { checkout, claveEntrada } = datos || {};
    if (!CURSOS.has(slug) || typeof checkout !== 'string' || !SESION.test(checkout) ||
        typeof claveEntrada !== 'string' || !CLAVE.test(claveEntrada)) return null;
    const sesion = await recuperar(checkout);
    return originalElegible(sesion, slug, checkout, claveEntrada) ? sesion : null;
  }

  async function cursoDisponible(slug, uid) {
    const curso = (await db.collection('cursosVenta').doc(slug).get()).data();
    if (!curso || curso.activo === false) return false;
    if (!uid) return true;
    const acceso = (await db.collection('accesosCurso').doc(uid).collection('cursos').doc(slug).get()).data();
    return !acceso || (acceso.activo !== true && acceso.estado !== 'activo');
  }

  function coincide(oferta, original) {
    return oferta?.slug === original.metadata.slug && oferta.anteriorCentavos === original.amount_total &&
      oferta.ofertaCentavos === original.amount_total - DESCUENTO_CENTAVOS;
  }

  async function cotizar(slug, datos) {
    const venceStripe = medianocheMexico(ahora());
    const limiteDia = venceStripe - MARGEN_STRIPE_SEGUNDOS;
    if (limiteDia <= segundos()) return null;
    const original = await leerOriginal(slug, datos);
    if (!original || !disponible(original) || !(await cursoDisponible(slug, original.metadata.uid))) return null;
    const hasta = Math.min(limiteDia, original.expires_at);
    const doc = ref(original.id);
    const oferta = await db.runTransaction(async tx => {
      const guardada = (await tx.get(doc)).data();
      if (guardada) {
        return !guardada.reclamada && guardada.hasta > segundos() && coincide(guardada, original) ? guardada : null;
      }
      if (hasta <= segundos()) return null;
      const nueva = { slug, anteriorCentavos: original.amount_total, ofertaCentavos: original.amount_total - DESCUENTO_CENTAVOS, hasta, venceStripe };
      tx.set(doc, nueva);
      return nueva;
    });
    if (!oferta) return null;
    return {
      disponible: true, anteriorCentavos: oferta.anteriorCentavos, ofertaCentavos: oferta.ofertaCentavos,
      moneda: 'MXN', venceEn: new Date(oferta.hasta * 1000).toISOString()
    };
  }

  async function canjear(slug, datos) {
    const original = await leerOriginal(slug, datos);
    if (!original || (!disponible(original) && !expiradaSinPago(original)) ||
        !(await cursoDisponible(slug, original.metadata.uid))) return null;
    const doc = ref(original.id);
    const oferta = await db.runTransaction(async tx => {
      const guardada = (await tx.get(doc)).data();
      if (!coincide(guardada, original) || guardada.venceStripe <= segundos()) return null;
      if (guardada.reclamada) return { ...guardada, reintento: true };
      if (guardada.hasta <= segundos() || !disponible(original)) return null;
      tx.set(doc, { reclamada: true }, { merge: true });
      return guardada;
    });
    if (!oferta) return null;

    const idempotencia = 'vp-curso-salida-v1:' + original.id;
    if (!expiradaSinPago(original)) {
      try {
        await sesiones.expire(original.id, {}, { idempotencyKey: idempotencia + ':expirar' });
      } catch (error) {
        const estado = await recuperar(original.id);
        if (estado && disponible(estado)) throw error;
      }
    }
    const cerrada = await recuperar(original.id);
    if (!originalElegible(cerrada, slug, original.id, datos.claveEntrada) || !expiradaSinPago(cerrada) ||
        !coincide(oferta, cerrada)) return null;

    const claveEntrada = createHmac('sha256', datos.claveEntrada).update(idempotencia).digest('hex');
    const huellaEntrada = createHash('sha256').update(claveEntrada).digest('hex');
    function checkoutVigente(sesion) {
      return sesion && disponible(sesion) && sesion.payment_status === 'unpaid' && Boolean(sesion.client_secret) &&
        sesion.amount_total === oferta.ofertaCentavos && sesion.currency === 'mxn' &&
        sesion.metadata?.promoSalidaOrigen === original.id && sesion.metadata?.huellaEntrada === huellaEntrada;
    }

    let sesion;
    if (oferta.sesionCanje) {
      sesion = await recuperar(oferta.sesionCanje);
    } else {
      if (oferta.venceStripe <= segundos() + MARGEN_STRIPE_SEGUNDOS) return null;
      const linea = cerrada.line_items.data[0];
      sesion = await sesiones.create({
        mode: 'payment',
        ui_mode: 'embedded',
        ...(cerrada.customer ? { customer: cerrada.customer } : cerrada.customer_email ? { customer_email: cerrada.customer_email } : {}),
        phone_number_collection: { enabled: true },
        expand: ['payment_intent'],
        line_items: [{
          price_data: { currency: 'mxn', product: linea.price.product, unit_amount: oferta.ofertaCentavos },
          quantity: 1
        }],
        allow_promotion_codes: false,
        expires_at: oferta.venceStripe,
        return_url: cerrada.return_url,
        metadata: {
          ...cerrada.metadata, huellaEntrada, promoSalidaOrigen: original.id,
          promoSalidaDescuentoCentavos: String(DESCUENTO_CENTAVOS)
        }
      }, { idempotencyKey: idempotencia });
      if (oferta.reintento) sesion = await recuperar(sesion.id);
      if (checkoutVigente(sesion)) await doc.set({ sesionCanje: sesion.id }, { merge: true });
    }
    if (!checkoutVigente(sesion)) return null;

    return {
      clientSecret: sesion.client_secret, sessionId: sesion.id, claveEntrada,
      montoCentavos: sesion.amount_total, moneda: 'MXN', metadata: sesion.metadata
    };
  }

  return { cotizar, canjear };
}

module.exports = { crearPromocionesSalida };
