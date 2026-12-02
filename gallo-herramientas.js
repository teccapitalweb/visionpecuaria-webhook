const NUMERO = '(?<![\\d.,–—-])(\\d+(?:[.,]\\d+)*)';
const FORMATO = new Intl.NumberFormat('es-MX', { maximumFractionDigits: 2 });
const PESOS = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' });
const FUENTE_POSTURA = {
  titulo: 'Porcentaje diario de postura · Guía Hy-Line',
  url: 'https://www.hyline.com/filesimages/Hy-Line-Products/Hy-Line-Product-PDFs/Brown/Brown%20Max/HLB%20Max%20Guide%20ENG.pdf#page=12'
};
const FUENTE_FRIO = {
  titulo: 'Prácticas de higiene para el proceso de alimentos · Diario Oficial de la Federación',
  url: 'https://dof.gob.mx/normasOficiales/3980/salud.htm'
};
const FUENTE_PERECEDEROS = {
  titulo: 'Alimentos perecederos fuera de refrigeración · USDA FSIS',
  url: 'https://ask.fsis.usda.gov/article/How-long-are-my-take-out-leftovers-safe'
};
const FUENTE_COFEPRIS = {
  titulo: 'Aviso de funcionamiento para establecimientos de productos y servicios · COFEPRIS',
  url: 'https://www.gob.mx/cofepris/acciones-y-programas/aviso-de-funcionamiento-de-responsable-sanitario-y-de-modificacion-o-baja'
};

function respuesta(texto, ...fuentes) {
  return { texto, reformular: false, ...(fuentes.length ? { fuentes } : {}) };
}

function valorUnico(texto, patron) {
  const coincidencias = [...texto.matchAll(patron)];
  if (coincidencias.length !== 1) return null;
  const dato = coincidencias[0].slice(1).find(Boolean);
  // Acepta agrupación de millares con coma y decimales escritos con punto o coma.
  const canonico = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(dato)
    ? dato.replace(/,/g, '') : dato.replace(',', '.');
  const valor = /^\d+(?:\.\d+)?$/.test(canonico) ? Number(canonico) : NaN;
  return Number.isFinite(valor) && valor >= 0 && valor <= Number.MAX_SAFE_INTEGER ? valor : null;
}

function costoCapturado(mensaje) {
  return valorUnico(mensaje, new RegExp('(?<![–—-])\\$\\s*' + NUMERO + '|' + NUMERO + '\\s*(?:mxn|pesos)\\b', 'gi'));
}

function orientarParvada(texto, mensaje) {
  if (/\bsimulador de parvada\b/.test(texto)) {
    if (/\b(?:no (?:me )?(?:abre|carga|aparece)|error)\b/.test(texto)) {
      return respuesta('Vuelve al aula del curso y abre Herramienta. Si sigue sin cargar, recarga la página o abre el curso en otro navegador. Desde Cuenta puedes contactar a Soporte y compartir una captura de lo que ves.');
    }
    return respuesta('En el aula, abre Herramienta para usar el Simulador de Parvada. Ajusta la cantidad de aves, los costos y la fecha de alojamiento. Revisa la proyección de postura, el punto de equilibrio y la tabla semanal. Las cifras son estimaciones que dependen de los datos ingresados.');
  }
  const huevos = () => valorUnico(mensaje, new RegExp(NUMERO + '\\s+huevos?\\b', 'gi'));
  if (/\b(?:porcentaje|tasa|nivel) (?:diario |diaria )?(?:de )?postura\b/.test(texto)) {
    const formula = 'Porcentaje de postura diario = huevos de ese día ÷ gallinas vivas ese mismo día × 100.';
    const aves = valorUnico(mensaje, new RegExp(NUMERO + '\\s+(?:gallinas|aves|ponedoras)\\b', 'gi'));
    const conteo = huevos();
    if (/\b(?:hoy|ayer|ese dia|un dia|en el dia|diari\w*)\b/.test(texto) &&
        !/\b(?:semanas?\b|mes(?:es)?\b|dias\b|entre \d)/.test(texto) && Number.isSafeInteger(aves) && Number.isSafeInteger(conteo) && aves > 0 && conteo <= aves) {
      return respuesta(`${formula} Con ${FORMATO.format(conteo)} huevos y ${FORMATO.format(aves)} gallinas, obtienes ${FORMATO.format(conteo / aves * 100)} %.`, FUENTE_POSTURA);
    }
    return respuesta(formula + ' Para calcularlo con tus datos, dime cuántos huevos recogiste y cuántas gallinas vivas había en la parvada ese día.', FUENTE_POSTURA);
  }
  if (/\bcosto por huevo\b/.test(texto)) {
    const costo = costoCapturado(mensaje);
    const conteo = huevos();
    if (costo !== null && Number.isSafeInteger(conteo) && conteo > 0 &&
        /\b(?:gaste|gastamos|costos? totales?)\b/.test(texto) && /\b(?:vendi|vendimos|vendibles)\b/.test(texto)) {
      return respuesta(`Si los gastos y los huevos vendibles corresponden al mismo periodo, divide ${PESOS.format(costo)} entre ${FORMATO.format(conteo)}. El costo estimado es ${PESOS.format(costo / conteo)} MXN por huevo vendible.`);
    }
  }
  return null;
}

function orientarLote(texto, mensaje, pideContenidoAula) {
  if (/\b(?:fuera d(?:e|el) refrigerador|fuera de refrigeracion|sin refrigeracion|a temperatura ambiente)\b/.test(texto) &&
      /\b(?:toda la noche|de un dia (?:a|para) otro|desde ayer)\b/.test(texto)) {
    return respuesta('Si tu lote requiere refrigeración y pasó toda la noche a temperatura ambiente, sepáralo y deséchalo. Evita probarlo, cocinarlo para rescatarlo o venderlo. Un olor normal no garantiza que sea seguro. Si elaboras para venta, registra lo ocurrido y revisa el control de tiempos y temperaturas antes del siguiente lote.', FUENTE_PERECEDEROS, FUENTE_FRIO);
  }
  if (/\b(?:certific\w*|permiso\w*|aviso de funcionamiento|licencia\w*|requisitos?|tramites?|normativa)\b/.test(texto) &&
      /\b(?:vender|venta|comercializar|negocio|cofepris)\b/.test(texto)) {
    return respuesta('Para vender en México, revisa con tu autoridad sanitaria qué trámites aplican al establecimiento y al producto. COFEPRIS publica el Aviso de Funcionamiento para establecimientos de productos y servicios. La constancia del curso acredita tu capacitación. Para operar, confirma también las prácticas de higiene y las disposiciones del producto con la autoridad local.', FUENTE_COFEPRIS, FUENTE_FRIO);
  }
  if (pideContenidoAula) return null;
  if (/\b(?:que es|que significa|en que consiste) (?:la )?cadena de frio\b/.test(texto)) {
    return respuesta('La cadena de frío consiste en mantener controlada la temperatura de los productos que requieren refrigeración o congelación desde la recepción hasta la entrega. En producción, registra las temperaturas y evita interrupciones durante el almacenamiento y transporte. Consulta en clase los controles del producto que estás elaborando.', FUENTE_FRIO);
  }
  if (/\bmerma\b/.test(texto) && !/\bformulador\b/.test(texto)) {
    const kilo = '\\s*(?:kg|kilos?|kilogramos?)\\b';
    const inicial = valorUnico(mensaje, new RegExp('(?:empece|inicie|parti|peso inicial|al inicio)(?: con| de| fue de)?\\s*' + NUMERO + kilo, 'gi'));
    const final = valorUnico(mensaje, new RegExp('(?:termine|obtuve|quedaron|peso final|al final)(?: con| de| fue de)?\\s*' + NUMERO + kilo, 'gi'));
    const formula = 'Merma (%) = (peso inicial − peso final) ÷ peso inicial × 100.';
    if (inicial !== null && final !== null && inicial > 0 && final <= inicial) {
      return respuesta(`${formula} Tu lote perdió ${FORMATO.format(inicial - final)} kg, lo que equivale a ${FORMATO.format((inicial - final) / inicial * 100)} % de merma.`);
    }
    return respuesta(formula + ' Pesa el mismo lote antes y después del proceso. Usa ambos valores en kilos. Si el peso final supera el inicial, revisa si agregaste ingredientes después del primer pesaje.');
  }
  if (/\b(?:costos? por kilo|cuanto (?:cuesta|sale) por kilo|precio por kilo|precio de venta)\b/.test(texto)) {
    const costo = costoCapturado(mensaje);
    const peso = valorUnico(mensaje, new RegExp('(?:rinde|rindio|obtuve|quedaron|termine con|rendimiento de)\\s*' + NUMERO + '\\s*(?:kg|kilos?|kilogramos?)\\b', 'gi'));
    if (costo !== null && peso >= 0.001 && /\b(?:cost[a-z]*|gaste|gastamos)\b/.test(texto) && !/\bprecio de venta\b/.test(texto)) {
      return respuesta(`Divide ${PESOS.format(costo)} entre ${FORMATO.format(peso)} kg vendibles. El costo estimado es ${PESOS.format(costo / peso)} MXN por kilo. Para fijar el precio de venta, puedes comparar los márgenes de menudeo y mayoreo en el Formulador de Lotes.`);
    }
    return respuesta('Para calcular el costo por kilo, divide el costo total del lote entre los kilos vendibles. Para fijar el precio de venta, abre Herramienta y revisa los precios sugeridos según el margen de menudeo o mayoreo que captures en el Formulador de Lotes.');
  }
  if (/\b(?:formulador(?: de lotes)?|rendimiento)\b/.test(texto)) {
    return respuesta('En tu aula, abre Herramienta para usar el Formulador de Lotes. Elige el producto y ajusta los kilos del lote, los costos y la merma esperada. El rendimiento estima cuántos kilos vendibles obtienes. El costo por kilo divide el costo total del lote entre esos kilos.');
  }
  return null;
}

module.exports = { orientarParvada, orientarLote };
