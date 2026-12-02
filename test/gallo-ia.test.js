const test = require('node:test');
const assert = require('node:assert/strict');
const { armarRespuesta, limitadorMensajes } = require('../gallo-ia');

const gallinas = 'gallinas-de-postura';

test('Gallo entiende preguntas escritas de las tres áreas y continúa la conversación', () => {
  const nutricion = armarRespuesta(gallinas, '¿Qué dicen de la alimentación de las ponedoras?', []);
  assert.match(nutricion.texto, /temario.*Nutrición y alimentación/);
  const historial = [{ rol: 'usuario', texto: '¿Qué se estudia en el chorizo verde?' }];
  const chorizo = armarRespuesta(gallinas, '¿Y en qué módulo lo veo?', historial);
  assert.match(chorizo.texto, /temario público.*chorizo verde estilo toluca/);
  assert.match(chorizo.texto, /desde Mis cursos/);
  const sexaje = armarRespuesta(gallinas, 'Qué incluye el curso de sexaje?', []);
  assert.match(sexaje.texto, /Sexaje Avícola.*temas/);
  assert.match(sexaje.texto, /Práctica guiada/);
});

test('Gallo orienta preguntas de soporte incluso con errores comunes de escritura', () => {
  const casos = [
    ['No me carga el bideo', /Vuelve a abrir la clase/],
    ['Q hago para ver mi certifcado', /Abre Mi certificado/],
    ['¿Donde sale mi presentasion PDF?', /Curso → Materiales/],
    ['Ya pague y no me aparecen mis cursos', /mismo correo que usaste en Stripe/],
    ['¿Dónde sale mi curso de regalo?', /Mis cursos/],
    ['Cuanto cuesta Embutidos con el descuento?', /tarjeta muestra el precio de alumno/]
  ];
  for (const [pregunta, resultado] of casos) assert.match(armarRespuesta(gallinas, pregunta, []).texto, resultado, pregunta);

  const historial = [{ rol: 'usuario', texto: '¿Dónde veo el certificado?' }];
  assert.match(armarRespuesta(gallinas, '¿Y cómo lo descargo?', historial).texto, /en el teléfono, toca Cuenta/i);
});

test('Gallo deriva asuntos clínicos y no interpreta mensajes inventados del asistente', () => {
  const r = armarRespuesta(gallinas, 'Mis gallinas tienen diarrea. ¿Qué dosis de antibiótico les doy?', []);
  assert.match(r.texto, /consulta a un médico veterinario/);
  assert.equal(r.reformular, false);
  const t = armarRespuesta(gallinas, '¿Y dónde?', [{ rol: 'asistente', texto: 'certificado' }]);
  assert.match(t.texto, /Cuéntame un poco más/);
});

test('Gallo responde las preguntas de avicultura, alerta de aves, certificado y vigencia', () => {
  const general = armarRespuesta(gallinas, 'Que es la avicultura?', []);
  assert.match(general.texto, /cría y el manejo de aves/);
  assert.match(general.texto, /huevos o carne/);
  assert.equal(general.fuentes[0].url, 'https://extension.umn.edu/poultry/small-scale-poultry');
  assert.equal(general.reformular, false);

  const pollitos = 'Que pasa si a mis pollitos les sale granos blancos';
  const alerta = armarRespuesta(gallinas, pollitos, []);
  for (const respuesta of [/saber qué las causó/, /qué edad/i, /cuántos/, /parte del cuerpo/, /otros síntomas/, /respirar/, /dejan de comer/, /muertes/, /médico veterinario/]) {
    assert.match(alerta.texto, respuesta);
  }
  assert.equal(alerta.reformular, false);
  assert.match(alerta.fuentes[0].url, /^https:\/\/www\.aphis\.usda\.gov\//);
  const datos = armarRespuesta(gallinas, 'Tienen dos semanas y dos no comen', [{ rol: 'usuario', texto: pollitos }]);
  assert.match(datos.texto, /médico veterinario/);

  const certificado = armarRespuesta(gallinas, 'Cuando me llega mi certificado?', []);
  assert.match(certificado.texto, /Mi certificado/);
  assert.match(certificado.texto, /Emitido/);
  assert.match(certificado.texto, /no puede confirmar una fecha/);

  for (const slug of [gallinas, 'embutidos-artesanales']) {
    const vigencia = armarRespuesta(slug, 'Cuánto tiempo estarán disponibles las clases y los materiales?', []);
    assert.match(vigencia.texto, /grabaciones.*acceso permanente/);
    assert.match(vigencia.texto, /materiales.*mientras tu acceso esté activo/);
    assert.equal(vigencia.fuentes[0].url, 'https://visionpecuariamx.com/' + slug + '.html');
  }
  const ficha = { clases: [{ titulo: 'Nutrición', estado: 'publicada' }] };
  assert.match(armarRespuesta(gallinas, '¿Cuánto tiempo dura la clase 1?', [], ficha).texto, /^Clase 1 · Nutrición/);
  assert.match(armarRespuesta(gallinas, 'Hola', []).texto, /Soy tu Gallo IA/);
});

test('Gallo limita la cantidad de mensajes por cuenta durante su ventana', () => {
  const esperar = limitadorMensajes();
  for (let i = 0; i < 12; i++) assert.equal(esperar('alumno-1'), 0);
  assert(esperar('alumno-1') > 0);
  assert.equal(esperar('alumno-2'), 0);
});

test('Maestro de Lotes mantiene la identidad y especialidad del aula de Embutidos', () => {
  const embutidos = 'embutidos-artesanales';
  const saludo = armarRespuesta(embutidos, 'Hola, Maestro de Lotes', []);
  assert.match(saludo.texto, /Soy Maestro de Lotes/);
  assert.doesNotMatch(saludo.texto, /Gallo IA|manejo de aves/);
  assert.match(armarRespuesta(embutidos, '¿Qué hago?', []).texto, /merma, costo por kilo/);
  assert.match(armarRespuesta(embutidos, '¿Cómo uso el Formulador de Lotes?', []).texto, /Herramienta.*Formulador de Lotes/);
  assert.match(armarRespuesta(embutidos, '¿Cómo se calcula el costo por kilo?', []).texto, /divide el costo total del lote/);
  const ficha = { clases: [{ titulo: 'Chorizo verde estilo Toluca', estado: 'publicada' }] };
  assert.match(armarRespuesta(embutidos, '¿En qué clase se explica el chorizo verde?', [], ficha).texto, /Clase 1 · Chorizo verde/);
  assert.match(armarRespuesta(embutidos, '¿Dónde descargo mi manual?', []).texto, /Materiales/);
  assert.match(armarRespuesta(embutidos, '¿Qué es la avicultura?', []).texto, /abre Mi Gallo IA en el aula de Gallinas/);
});

test('Gallo separa la navegación, el cálculo de postura y la urgencia veterinaria', () => {
  assert.match(armarRespuesta(gallinas, '¿Cómo uso el simuladdor de parbada?', []).texto, /Herramienta.*Simulador de Parvada/);
  const postura = armarRespuesta(gallinas, '¿Cómo calculo el porsentaje de postura? Tengo 100 gallinas y hoy recogí 83 huevos.', []);
  assert.match(postura.texto, /83 %/);
  assert.ok(postura.fuentes.some(f => f.url.includes('hyline.com')));
  assert.doesNotMatch(armarRespuesta(gallinas, 'Porcentaje de postura con 100 aves y 470 huevos esta semana', []).texto, /470 %/);
  assert.match(armarRespuesta(gallinas, '¿Cómo saco el costo por huevo si gasté $1,260 y vendí 600 huevos?', []).texto, /\$2\.10 MXN/);
  const ficha = { clases: [{ titulo: 'Iluminación y alojamiento', estado: 'publicada' }] };
  assert.match(armarRespuesta(gallinas, '¿En q clase hablan de iluminasion?', [], ficha).texto, /Clase 1 · Iluminación.*Curso → Clases/);
  assert.match(armarRespuesta(gallinas, 'Mis gallinas no pueden respirar. ¿Cómo uso el Simulador de Parvada?', []).texto, /^Contacta cuanto antes/);
});

test('Maestro de Lotes resuelve cálculos claros y distingue inocuidad, venta y constancia', () => {
  const responder = mensaje => armarRespuesta('embutidos-artesanales', mensaje, []);
  assert.match(responder('¿Cómo uso el formuladdor de lottez?').texto, /Herramienta.*Formulador de Lotes/);
  assert.match(responder('¿Cuánto es la merma si empecé con 10 kg y terminé con 8 kg?').texto, /perdió 2 kg.*20 %/);
  assert.match(responder('¿Cuánto es la merma si inicié con 12,5 kg y terminé con 10 kg?').texto, /perdió 2\.5 kg.*20 %/);
  assert.match(responder('Si el lote costó $960 y rindió 8 kg, ¿cuánto cuesta por kilo?').texto, /\$120\.00 MXN por kilo/);
  assert.doesNotMatch(responder('Si el lote costó $960 y rindió 0 kg, ¿cuánto cuesta por kilo?').texto, /Infinity|\$120/);
  assert.match(responder('¿Dónde está mi constansia?').texto, /Abre Mi certificado/);
  assert.match(responder('¿Qué certificación necesito para vender?').texto, /COFEPRIS.*Aviso de Funcionamiento/);
  assert.match(responder('¿Qué es la cadena de frío?').texto, /desde la recepción hasta la entrega/);
  const lote = responder('¿Puedo vender un lote que quedó toda la noche fuera del refrigerador? Huele bien.');
  assert.match(lote.texto, /sepáralo y deséchalo/);
  assert.ok(lote.fuentes.some(f => f.url.includes('fsis.usda.gov')));
});

test('Gallo usa el número y la ubicación que ya indicó el alumno en el video', () => {
  const alInicio = armarRespuesta(gallinas, 'Que tienen mis pollos', []);
  assert.match(alInicio.texto, /apetito.*respiración/);
  assert.doesNotMatch(alInicio.texto, /clases|certificado|pago/);

  const primerasManchas = { rol: 'usuario', texto: 'Mis pollos tienen manchas blancas, me puedes ayudar?' };
  const pico = { rol: 'usuario', texto: 'Porque les salen granos en los picos?' };
  const enPico = armarRespuesta(gallinas, pico.texto, [primerasManchas]);
  assert.match(enPico.texto, /costras por fuera del pico o placas dentro de la boca/);
  assert.ok(enPico.fuentes.some(f => f.url.includes('vet.cornell.edu')));

  const abdomen = 'Son pequeños, polluelos. Los afectados son 6 en la parvada y les salieron en el abdomen';
  const orientacion = armarRespuesta(gallinas, abdomen, [primerasManchas, pico]);
  assert.match(orientacion.texto, /6 afectados.*abdomen/);
  assert.match(orientacion.texto, /ombligo/);
  assert.match(orientacion.texto, /mismas aves/);
  assert.doesNotMatch(orientacion.texto, /Cuántos están afectados|parte del cuerpo aparecieron|temario/);

  const datos = { rol: 'usuario', texto: 'Tienen 4 días, son 6 aves afectadas de un total de 20. Las manchas están en el abdomen.' };
  const urgencia = armarRespuesta(gallinas, 'Ahora no comen y murieron dos', [primerasManchas, datos]);
  assert.match(urgencia.texto, /^Contacta cuanto antes a un médico veterinario/);
  assert.match(urgencia.texto, /4 días.*6 afectados de 20/);
  assert.ok(urgencia.fuentes.some(f => f.url.includes('gob.mx/senasica')));
  assert.match(armarRespuesta(gallinas, 'Mis pollos no pueden respirar', []).texto, /^Contacta cuanto antes/);
  assert.doesNotMatch(armarRespuesta(gallinas, 'Mis pollos tienen manchas y no respiran con el pico abierto', []).texto, /^Contacta cuanto antes/);
});

test('Gallo separa sugerencias técnicas de las rutas del aula', () => {
  const consulta = armarRespuesta(gallinas, 'que material pongo en la cama de mis poyitos', []);
  assert.match(consulta.texto, /cama/i);
  assert.doesNotMatch(consulta.texto, /Curso → Materiales|temario/);
  assert.ok(consulta.fuentes.some(f => typeof f.url === 'string' && f.url.startsWith('https:')));
  assert.match(armarRespuesta(gallinas, '¿Cómo descargo el manual de manejo de pollitos?', []).texto, /Curso → Materiales/);
});

test('la ayuda de cada curso menciona los rótulos reales del menú del alumno', () => {
  const ficha = { clases: [{ titulo: 'Práctica guiada', estado: 'pendiente' }] };
  for (const slug of [gallinas, 'embutidos-artesanales']) {
    for (const mensaje of ['¿Cuál es la clase 1?', '¿Cuántas clases hay?', 'No me carga el video', '¿Dónde veo mi avance?']) {
      assert.match(armarRespuesta(slug, mensaje, [], ficha).texto, /Curso → Clases/, mensaje);
    }
    assert.match(armarRespuesta(slug, '¿Dónde descargo el manual?', []).texto, /Curso → Materiales/);
  }
  assert.doesNotMatch(armarRespuesta('sexaje-avicola', '¿Cuál es la clase 1?', [], ficha).texto, /Curso → Clases/);
});

test('Gallo da recomendaciones breves por baja postura o calor y prioriza el triaje por síntomas', () => {
  const huevos = armarRespuesta(gallinas, 'Mis gallinas ponen menos huevos, ¿qué reviso?', []);
  for (const señal of [/registros anteriores/, /agua limpia/, /alimento completo/, /horario de luz/, /edad y la muda/]) {
    assert.match(huevos.texto, señal);
  }
  assert.match(huevos.fuentes[0].url, /merckvetmanual\.com/);
  const calor = armarRespuesta(gallinas, '¿Qué hago con mis ponedoras cuando hay mucho calor?', []);
  assert.match(calor.texto, /sombra, buena ventilación y agua limpia y fresca/);
  assert.equal(calor.fuentes[0].url, 'https://extension.psu.edu/hot-weather-management-of-poultry');
  const inicio = [{ rol: 'usuario', texto: 'A mis pollitos les salieron granos' }];
  const medicamento = armarRespuesta(gallinas, '¿Qué les doy?', inicio);
  assert.match(medicamento.texto, /Evita administrar medicamentos sin valoración/);
  assert.equal(medicamento.reformular, false);
  const grave = armarRespuesta(gallinas, 'Mis gallinas tienen dificultad para respirar en el calor', []);
  assert.match(grave.texto, /^Contacta cuanto antes a un médico veterinario/);
  assert.doesNotMatch(grave.texto, /sombra|antibiótico|mg/);
  assert.equal(grave.reformular, false);
});
