const { createHash, timingSafeEqual } = require('node:crypto');
const { precioVigenteCentavos } = require('./promociones-cursos');

const ruta = '/internal/tec-capital/cursos/:slug/precios';
const cursos = new Set(['gallinas-de-postura', 'embutidos-artesanales']);
const minCents = 1_000;
const maxCents = 99_999_900;
const importeValido = value => Number.isInteger(value) && value >= minCents && value <= maxCents;

function precios(data) {
  if (!data || !/^mxn$/i.test(data.moneda || 'mxn') || data.ventaDirecta === false || data.regaloExclusivo === true) {
    return null;
  }
  const currentCents = precioVigenteCentavos(data);
  if (!importeValido(currentCents)) return null;
  const regular = data.precioNormalCentavos ?? Math.round(data.precioNormal * 100);
  return { currency: 'MXN', currentCents, regularCents: importeValido(regular) ? regular : null };
}

function registrarPreciosTecCapital(app, db, tokenHash, log = console) {
  const hash = /^[a-f0-9]{64}$/i.test(tokenHash || '') ? Buffer.from(tokenHash, 'hex') : null;
  const manejar = async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/i.exec(req.get('authorization') || '')?.[1];
    if (!hash) return res.status(503).json({ error: 'Edición de precios sin configurar.' });
    if (req.get('origin') || !token || !timingSafeEqual(createHash('sha256').update(token).digest(), hash)) {
      return res.status(401).json({ error: 'No autorizado.' });
    }
    const slug = req.params.slug;
    if (!cursos.has(slug)) return res.status(404).json({ error: 'Curso no encontrado.' });
    const ref = db.collection('cursosVenta').doc(slug);
    try {
      if (req.method === 'GET') {
        const actual = precios((await ref.get()).data());
        if (!actual) return res.status(404).json({ error: 'Curso sin precio de venta directo.' });
        return res.json({ prices: actual, minCents, maxCents, stepCents: 1 });
      }
      const { currentCents, regularCents, expected } = req.body || {};
      if (!importeValido(currentCents) || !importeValido(regularCents) || regularCents < currentCents ||
          !importeValido(expected?.currentCents) || !(expected.regularCents === null || importeValido(expected.regularCents))) {
        return res.status(422).json({ error: 'Ingresa precios entre $10 y $999,999 MXN. El regular debe ser igual o mayor al vigente.' });
      }
      const result = await db.runTransaction(async transaction => {
        const actual = precios((await transaction.get(ref)).data());
        if (!actual) return { status: 404, error: 'Curso sin precio de venta directo.' };
        if (actual.currentCents !== expected.currentCents || actual.regularCents !== expected.regularCents) {
          return { status: 409, error: 'Los precios ya cambiaron. Actualiza y vuelve a intentar.' };
        }
        if (currentCents !== actual.currentCents || regularCents !== actual.regularCents) {
          transaction.set(ref, {
            precioLanzamientoCentavos: currentCents,
            precioNormalCentavos: regularCents,
            precioLanzamiento: currentCents / 100,
            precioNormal: regularCents / 100,
          }, { merge: true });
        }
        return { prices: { currency: 'MXN', currentCents, regularCents }, minCents, maxCents, stepCents: 1 };
      });
      if (result.status) return res.status(result.status).json({ error: result.error });
      return res.json(result);
    } catch (error) {
      log.error('No se pudo consultar o guardar el precio de Visión Pecuaria', error.code || error.name);
      return res.status(502).json({ error: 'No pudimos confirmar el precio de Visión Pecuaria.' });
    }
  };
  app.get(ruta, manejar);
  app.put(ruta, manejar);
}

module.exports = { registrarPreciosTecCapital };
