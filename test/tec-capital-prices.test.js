const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { FakeDB } = require('./fakes');
const { precioVigenteCentavos } = require('../promociones-cursos');
const { registrarPreciosTecCapital } = require('../tec-capital-prices');

test('Tec Capital edits only eligible courses using the canonical checkout prices', async () => {
  const db = new FakeDB();
  const slug = 'gallinas-de-postura';
  const ref = db.collection('cursosVenta').doc(slug);
  await ref.set({ precioLanzamiento: 550, precioNormal: 1050, clases: ['clase'] });
  const bearer = 'Bearer only-a-synthetic-token-for-testing-prices';
  const hash = createHash('sha256').update(bearer.slice(7)).digest('hex');
  const handlers = {};
  registrarPreciosTecCapital({
    get(_path, fn) { handlers.GET = fn; },
    put(_path, fn) { handlers.PUT = fn; },
  }, db, hash);
  async function request(method, body, headers = { authorization: bearer }, course = slug) {
    const response = { code: 200 };
    await handlers[method]({ method, body, params: { slug: course }, get: name => headers[name] }, {
      setHeader() {},
      status(code) { response.code = code; return this; },
      json(data) { response.data = data; },
    });
    return response;
  }
  const expected = { currentCents: 55000, regularCents: 105000 };
  const change = { currentCents: 62550, regularCents: 120000, expected };
  assert.deepEqual((await request('GET')).data.prices, { ...expected, currency: 'MXN' });
  assert.equal((await request('PUT', change, {})).code, 401);
  assert.equal((await request('PUT', change, { authorization: bearer, origin: 'https://example.test' })).code, 401);
  assert.equal((await request('PUT', change, { authorization: bearer }, 'sexaje-avicola')).code, 404);
  assert.equal((await request('PUT', { ...change, regularCents: 1 })).code, 422);
  assert.equal((await request('PUT', change)).code, 200);
  const saved = (await ref.get()).data();
  assert.equal(precioVigenteCentavos(saved), 62550);
  assert.equal(saved.precioLanzamiento, 625.5);
  assert.equal(saved.precioNormalCentavos, 120000);
  assert.deepEqual(saved.clases, ['clase']);
  assert.equal((await request('PUT', change)).code, 409);
});
