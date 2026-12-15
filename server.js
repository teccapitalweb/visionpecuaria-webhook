const express = require('express');
const admin = require('firebase-admin');
const Stripe = require('stripe');
const { ipCliente, metadataMetaCheckout, reportarCompraMeta } = require('./meta-conversions');
const { nuevaClaveEntrada } = require('./entrada-checkout');
const { crearPromocionesSalida } = require('./promocion-salida');
const { apartarRegalo, prepararRegaloCheckout, regaloParaPago, aplicarRegalo } = require('./regalos');
const { registrarMetricasTecCapital } = require('./tec-capital-metrics');
const { registrarPreciosTecCapital } = require('./tec-capital-prices');
const { obtenerOfertaPromocional, precioVigenteCentavos, OFERTAS_PROMOCIONALES } = require('./promociones-cursos');
const {
  guardarEventoPromo, registrarCheckoutActividad, registrarCompraPagada,
  normalizarVisitaId, atribucionValida, dispositivoCheckout
} = require('./promocion-analytics');

const app = express();

// ─── Firebase Admin init ─────────────────────────────────────────────────────
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});
const db = admin.firestore();
const auth = admin.auth();
registrarMetricasTecCapital(app, db, process.env.TECCAPITAL_METRICS_TOKEN_HASH);

// ─── Stripe init ─────────────────────────────────────────────────────────────
const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
const promocionesSalida = crearPromocionesSalida({ db, stripe });
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;

// Price IDs del club VIP (membresías)
const PRICE_MENSUAL = process.env.STRIPE_PRICE_MENSUAL || 'price_1TPb9nPBgqsOPfUYOzCZpX42';
const PRICE_ANUAL   = process.env.STRIPE_PRICE_ANUAL   || 'price_1TPbCQPBgqsOPfUYZhUk9OGQ';

// URL pública del sitio (para return_url de Stripe)
const SITIO_URL = process.env.SITIO_URL || 'https://visionpecuariamx.com';
// Cursos cuya aula vive dentro de su landing (se vuelve ahí tras pagar)
const AULA_EN_LANDING = {
  'gallinas-de-postura': '/gallinas-de-postura.html',
  'embutidos-artesanales': '/embutidos-artesanales.html'
};
const ORIGENES_LANDINGS = new Set(['https://visionpecuariamx.com', 'https://www.visionpecuariamx.com']);

// ─── Resend (envío de correos) ───────────────────────────────────────────────
// La API key vive en Railway como RESEND_API_KEY.
// El remitente vive en Railway como EMAIL_FROM (debe usar el dominio verificado
// en Resend: visionpecuariamx.com). Ejemplo: "Visión Pecuaria <cursos@visionpecuariamx.com>"
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const EMAIL_FROM = process.env.EMAIL_FROM || 'Visión Pecuaria <cursos@visionpecuariamx.com>';
const RESEND_REPLY_TO = process.env.RESEND_REPLY_TO || 'contacto@visionpecuariamx.com';

// ─── CORS global ─────────────────────────────────────────────────────────────
// Solo los frontends oficiales pueden invocar el API desde un navegador.
// Los webhooks de Stripe no envían Origin y siguen funcionando normalmente.
const ORIGENES_PERMITIDOS = new Set([
  'https://visionpecuariamx.com',
  'https://www.visionpecuariamx.com',
  'https://teccapitalweb.github.io',
  'http://127.0.0.1:8765',
  'http://localhost:8765'
]);

app.use((req, res, next) => {
  const origin = req.get('origin');
  if (origin && ORIGENES_PERMITIDOS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, stripe-signature');
  if (req.method === 'OPTIONS') {
    if (origin && !ORIGENES_PERMITIDOS.has(origin)) return res.sendStatus(403);
    return res.sendStatus(204);
  }
  next();
});

// ─── Raw body para Stripe (DEBE ir antes de express.json) ────────────────────
app.use('/stripe-webhook', express.raw({ type: 'application/json' }));
// 3 MB: /admin/cursos/material-archivo recibe archivos en base64 (límite propio de 2 MB)
app.use(express.json({ limit: '3mb' }));
registrarPreciosTecCapital(app, db, process.env.TEC_CAPITAL_COURSE_PRICES_TOKEN_HASH);

// ─── Helper: buscar miembro por email ────────────────────────────────────────
async function buscarMiembroPorEmail(email) {
  try {
    const user = await auth.getUserByEmail(email);
    const doc  = await db.collection('miembros').doc(user.uid).get();
    if (doc.exists) return { uid: user.uid, ref: doc.ref, userExists: true };
    return { uid: user.uid, ref: db.collection('miembros').doc(user.uid), userExists: true };
  } catch (e) {}

  const snap = await db.collection('miembros').where('email', '==', email).limit(1).get();
  if (!snap.empty) {
    const doc = snap.docs[0];
    return { uid: doc.id, ref: doc.ref, userExists: false };
  }
  return null;
}

// Helper: limpia strings
function sanearTexto(s) {
  if (!s) return '';
  return String(s).normalize('NFC').trim().slice(0, 500);
}

async function autenticarSolicitud(req, res) {
  const authorization = req.get('authorization') || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (!token) {
    res.status(401).json({ error: 'Sesión requerida' });
    return null;
  }
  try {
    return await auth.verifyIdToken(token);
  } catch (e) {
    res.status(401).json({ error: 'Sesión inválida o vencida' });
    return null;
  }
}

function fechaFirestoreAFecha(valor) {
  if (!valor) return null;
  if (typeof valor.toDate === 'function') return valor.toDate();
  if (typeof valor.seconds === 'number') return new Date(valor.seconds * 1000);
  const fecha = new Date(valor);
  return Number.isNaN(fecha.getTime()) ? null : fecha;
}

function membresiaVigente(datos) {
  if (!datos) return false;
  if (datos.estado === 'activo') return true;
  const fin = fechaFirestoreAFecha(datos.fechaFin);
  return datos.cancelado === true && fin && fin > new Date();
}

function cursoParaCatalogo(doc) {
  const datos = doc.data() || {};
  const clases = Array.isArray(datos.clases) ? datos.clases : [];
  const esMuestra = Number(datos.ordenDrip) === 1;
  return {
    id: doc.id,
    titulo: datos.titulo || 'Curso',
    instructor: datos.instructor || 'Visión Pecuaria',
    categoria: datos.categoria || 'General',
    descripcion: datos.descripcion || '',
    foto: datos.foto || '',
    ordenDrip: datos.ordenDrip || 999,
    diasDrip: datos.diasDrip || 8,
    clases: clases.map((clase, indice) => {
      const publica = {
        titulo: clase?.titulo || `Clase ${indice + 1}`,
        duracion: clase?.duracion || ''
      };
      // La única reproducción gratuita autorizada es la clase 1 del curso
      // marcado como muestra. Ningún otro URL/ID sale en el catálogo.
      if (esMuestra && indice === 0) {
        publica.url = clase?.url || '';
        publica.videoUrl = clase?.videoUrl || '';
        publica.bunnyLibraryId = clase?.bunnyLibraryId || '';
        publica.bunnyVideoId = clase?.bunnyVideoId || '';
        publica.bunnyActivo = clase?.bunnyActivo !== false;
      }
      return publica;
    })
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// EMAIL — Correo de bienvenida por curso (Resend)
// ═════════════════════════════════════════════════════════════════════════════

// Paletas por curso (fallback si el curso no tiene colorMarca en Firestore)
const PALETAS_CURSO = {
  'embutidos-artesanales': { primary: '#0f3d27', accent: '#d4a017', headerFrom: '#124019', headerTo: '#0d3016' },
  'gallinas-de-postura':   { primary: '#b45309', accent: '#f59e0b', headerFrom: '#c2620a', headerTo: '#9a4a08' }
};
const PALETA_DEFAULT = { primary: '#0f3d27', accent: '#d4a017', headerFrom: '#124019', headerTo: '#0d3016' };

// Aclara/oscurece un hex un porcentaje (para derivar tonos del header)
function ajustarHex(hex, pct) {
  const c = String(hex || '').replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(c)) return hex;
  const f = pct / 100;
  const r = parseInt(c.substr(0, 2), 16), g = parseInt(c.substr(2, 2), 16), b = parseInt(c.substr(4, 2), 16);
  const adj = (n) => {
    const v = f >= 0 ? n + (255 - n) * f : n * (1 + f);
    return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  };
  return '#' + adj(r) + adj(g) + adj(b);
}

// Construye el HTML del correo de bienvenida
function construirEmailCurso({ nombre, nombreCurso, ponente, sessionId, slug, colorMarca }) {
  // Determinar paleta: colorMarca del curso > paleta predefinida > default
  let paleta;
  if (colorMarca && /^#?[0-9a-fA-F]{6}$/.test(colorMarca)) {
    const base = colorMarca.startsWith('#') ? colorMarca : '#' + colorMarca;
    paleta = { primary: base, accent: '#d4a017', headerFrom: ajustarHex(base, 8), headerTo: ajustarHex(base, -20) };
  } else {
    paleta = PALETAS_CURSO[slug] || PALETA_DEFAULT;
  }

  // Aula permanente: el alumno entra con su correo verificado desde cualquier dispositivo
  const linkAcceso = `${SITIO_URL}/${encodeURIComponent(slug)}#mi-curso`;
  const primerNombre = (nombre || '').split(' ')[0] || 'alumno';
  const lineaPonente = ponente
    ? `<p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#4b5563;">Impartido por <b style="color:#1f2937;">${ponente}</b>.</p>`
    : '';

  return `<!DOCTYPE html>
<html lang="es">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.08);">

        <!-- Header -->
        <tr><td style="background:linear-gradient(135deg,${paleta.headerFrom},${paleta.headerTo});padding:36px 32px;text-align:center;">
          <div style="color:${paleta.accent};font-size:12px;font-weight:700;letter-spacing:3px;text-transform:uppercase;margin-bottom:10px;">Visión Pecuaria</div>
          <div style="color:#ffffff;font-size:24px;font-weight:800;line-height:1.25;">🎉 ¡Tu inscripción está confirmada!</div>
        </td></tr>

        <!-- Body -->
        <tr><td style="padding:36px 32px;">
          <p style="margin:0 0 18px;font-size:16px;color:#1f2937;">Hola <b>${primerNombre}</b>,</p>

          <p style="margin:0 0 8px;font-size:15px;line-height:1.65;color:#374151;">
            Bienvenido/a al curso <b style="color:#1f2937;">${nombreCurso}</b>. Tu pago se procesó correctamente y ya tienes
            <b>acceso permanente</b> al contenido en video y a los materiales descargables.
          </p>
          ${lineaPonente}

          <!-- Botón acceder -->
          <table role="presentation" cellpadding="0" cellspacing="0" style="margin:28px 0 24px;">
            <tr><td style="border-radius:12px;background:${paleta.primary};">
              <a href="${linkAcceso}" style="display:inline-block;padding:15px 32px;color:#ffffff;font-size:16px;font-weight:700;text-decoration:none;border-radius:12px;">
                🎬 Acceder al curso
              </a>
            </td></tr>
          </table>
          <p style="margin:-8px 0 22px;font-size:13px;line-height:1.6;color:#6b7280;">
            Entra con <b>este mismo correo</b> (con Google o creando tu contraseña). Así podrás volver a tus clases
            desde cualquier dispositivo, o con el botón <b>«Ya compré · Entrar a mi curso»</b> de la página del curso.
          </p>

          <!-- Nota certificado -->
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;margin-top:8px;">
            <tr><td style="padding:16px 18px;">
              <div style="font-size:12px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#6b7280;margin-bottom:6px;">📜 Sobre tu certificado</div>
              <div style="font-size:14px;line-height:1.55;color:#4b5563;">
                Tu certificado digital con folio válido IPCIL se te enviará por este medio
                <b>aproximadamente una semana después</b> de que completes el curso. No necesitas hacer nada:
                lo recibirás automáticamente.
              </div>
            </td></tr>
          </table>

          <p style="margin:24px 0 0;font-size:13px;line-height:1.6;color:#9ca3af;">
            Si el botón no funciona, copia y pega este enlace en tu navegador:<br>
            <a href="${linkAcceso}" style="color:${paleta.primary};word-break:break-all;">${linkAcceso}</a>
          </p>
        </td></tr>

        <!-- Footer -->
        <tr><td style="background:#f9fafb;padding:24px 32px;text-align:center;border-top:1px solid #e5e7eb;">
          <div style="font-size:13px;color:#6b7280;margin-bottom:4px;">© 2026 <b style="color:#374151;">Visión Pecuaria</b> · Excelencia en producción animal</div>
          <div style="font-size:12px;color:#9ca3af;">Este correo se envió porque te inscribiste a un curso en visionpecuariamx.com</div>
        </td></tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

// Envía el correo vía la API HTTP de Resend (sin dependencia npm, usa fetch nativo de Node 18+)
async function enviarCorreoCurso({ email, nombre, nombreCurso, ponente, sessionId, slug, colorMarca }) {
  if (!RESEND_API_KEY) {
    console.warn('⚠️ RESEND_API_KEY no configurada — se omite el envío de correo');
    return { ok: false, skipped: true };
  }
  if (!email) {
    console.warn('⚠️ Sin email — se omite el envío de correo');
    return { ok: false, skipped: true };
  }

  const html = construirEmailCurso({ nombre, nombreCurso, ponente, sessionId, slug, colorMarca });
  const asunto = `🎉 ¡Bienvenido/a al curso ${nombreCurso}! Ya tienes acceso`;

  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: EMAIL_FROM,
        to: [email],
        reply_to: RESEND_REPLY_TO,
        subject: asunto,
        html
      })
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      console.error(`❌ Resend respondió ${resp.status}:`, JSON.stringify(data));
      return { ok: false, status: resp.status, data };
    }
    console.log(`📧 Correo enviado a ${email} (curso ${slug}) — id ${data.id || '?'}`);
    return { ok: true, id: data.id };
  } catch (err) {
    console.error('❌ Error enviando correo con Resend:', err.message);
    return { ok: false, error: err.message };
  }
}


// Catálogo sin secretos de reproducción. Lo usan las vitrinas FREE y Progreso.
app.get('/catalogo-cursos', async (req, res) => {
  try {
    const snap = await db.collection('cursos').get();
    const cursos = snap.docs.map(cursoParaCatalogo)
      .sort((a, b) => (a.ordenDrip || 999) - (b.ordenDrip || 999));
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300');
    res.json({ cursos });
  } catch (err) {
    console.error('❌ Error catalogo-cursos:', err);
    res.status(500).json({ error: 'No se pudo cargar el catálogo' });
  }
});

// Contenido completo: solo para el dueño de una membresía vigente.
app.get('/cursos-membresia', async (req, res) => {
  try {
    const usuario = await autenticarSolicitud(req, res);
    if (!usuario) return;
    const miembro = await db.collection('miembros').doc(usuario.uid).get();
    if (!miembro.exists || !membresiaVigente(miembro.data())) {
      return res.status(403).json({ error: 'Membresía Élite vigente requerida' });
    }
    const snap = await db.collection('cursos').get();
    const cursos = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }))
      .sort((a, b) => (a.ordenDrip || 999) - (b.ordenDrip || 999));
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ cursos });
  } catch (err) {
    console.error('❌ Error cursos-membresia:', err);
    res.status(500).json({ error: 'No se pudieron cargar los cursos' });
  }
});

// Aula del alumno + conciliación administrativa (ver alumno.js)
require('./alumno').registrarRutasAlumno(app, { admin, db, auth, stripe });

// Health check
app.get('/', (req, res) => res.json({ status: 'Visión Pecuaria Webhook OK 🐄', stripe: true, cursos: true }));

// ═════════════════════════════════════════════════════════════════════════════
// 1) CREAR CHECKOUT SESSION — Club VIP (mensual/anual)
// ═════════════════════════════════════════════════════════════════════════════
app.post('/crear-checkout', async (req, res) => {
  try {
    const usuario = await autenticarSolicitud(req, res);
    if (!usuario) return;

    const { plan, nombre, whatsapp } = req.body;
    const email = (usuario.email || '').toLowerCase().trim();
    const uid = usuario.uid;

    if (!email) return res.status(400).json({ error: 'La cuenta no tiene email' });
    if (!plan || !['mensual', 'anual'].includes(plan)) {
      return res.status(400).json({ error: 'Plan inválido (mensual|anual)' });
    }

    const miembroActual = await db.collection('miembros').doc(uid).get();
    if (miembroActual.exists && membresiaVigente(miembroActual.data())) {
      return res.status(409).json({ error: 'Tu cuenta ya tiene una membresía Élite vigente' });
    }

    const priceId = plan === 'anual' ? PRICE_ANUAL : PRICE_MENSUAL;

    const nombreLimpio = sanearTexto(nombre);
    const whatsappLimpio = sanearTexto(whatsapp).replace(/\D/g, '');
    const uidLimpio = sanearTexto(uid);

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      ui_mode: 'embedded',
      line_items: [{ price: priceId, quantity: 1 }],
      customer_email: email,
      allow_promotion_codes: true,
      metadata: { uid: uidLimpio, nombre: nombreLimpio, whatsapp: whatsappLimpio, plan },
      subscription_data: {
        metadata: { uid: uidLimpio, email, nombre: nombreLimpio, whatsapp: whatsappLimpio, plan }
      },
      return_url: 'https://teccapitalweb.github.io/VisionPecuaria/?pago_exitoso=1&session_id={CHECKOUT_SESSION_ID}'
    });

    console.log('✅ Checkout session (club) creada:', session.id, 'para', email);
    res.json({
      clientSecret: session.client_secret,
      url: session.url || null,
      sessionId: session.id
    });

  } catch (err) {
    console.error('❌ Error crear-checkout:', err);
    res.status(500).json({ error: err.message });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 1.b) CREAR CHECKOUT SESSION — CURSOS INDIVIDUALES (nuevo)
//     Recibe: { slug, uid, email, nombre, whatsapp }
//     Devuelve: { clientSecret }
// ═════════════════════════════════════════════════════════════════════════════
function responderErrorPromocion(res, err) {
  return res.status(err.status).json({
    error: err.message,
    ...(err.codigo ? { codigo: err.codigo } : {}),
    ...(err.yaComprado ? { yaComprado: true, sessionId: null } : {})
  });
}

app.get('/alumno/promociones/cotizacion', async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const usuario = await autenticarSolicitud(req, res);
  if (!usuario) return;
  try {
    const origenSlug = sanearTexto(req.query.origenSlug);
    const destinoSlug = sanearTexto(req.query.destinoSlug);
    res.json(await obtenerOfertaPromocional(db, usuario, origenSlug, destinoSlug));
  } catch (err) {
    if (err.status) return responderErrorPromocion(res, err);
    console.error('❌ Error cotización de curso:', err);
    res.status(500).json({ error: 'No pudimos consultar la promoción' });
  }
});

app.post('/publico/cursos/regalo/apartar', async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const { cursoSlug, navegadorId, reclamar } = req.body || {};
    const reserva = await apartarRegalo(db, { cursoSlug, navegadorId, reclamar, secretoWebhook: STRIPE_WEBHOOK_SECRET });
    res.json({ ...reserva, ahora: new Date().toISOString() });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('No se pudo apartar el regalo de curso:', err.code || err.name);
    res.status(503).json({ error: 'No pudimos verificar esta oferta. Intenta de nuevo.' });
  }
});

app.post('/crear-checkout-curso/promocion-salida', async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const datos = req.body || {};
    const cotizacion = await promocionesSalida.cotizar(sanearTexto(datos.slug), datos);
    res.json(cotizacion || { disponible: false });
  } catch (err) {
    console.warn('No se pudo cotizar la promoción de salida:', err.code || err.name);
    res.status(503).json({ disponible: false });
  }
});

async function registrarActividadDeCheckout(req, {
  slug, sessionId, visitaRaw, origenSlug, atribucionOrigen, oferta, usuarioOferta, dispositivo, uid, email, nombre
}) {
  try {
    const visitaId = normalizarVisitaId(visitaRaw);
    const origenActividad = oferta ? origenSlug : ((await atribucionValida(db, atribucionOrigen, slug)) ? atribucionOrigen : null);
    if (visitaId && await atribucionValida(db, origenActividad, slug)) {
      const cabecera = req.get('authorization') || '';
      const usuario = usuarioOferta || (cabecera.startsWith('Bearer ')
        ? await auth.verifyIdToken(cabecera.slice(7).trim()).catch(() => null)
        : null);
      await registrarCheckoutActividad(db, {
        origenSlug: origenActividad, destinoSlug: slug, visitaId, usuario, sessionId, dispositivo
      });
    } else if (oferta) {
      await guardarEventoPromo(db, { origenSlug, destinoSlug: slug, tipo: 'checkout_creado', eventoId: sessionId, uid, email, nombre, dispositivo });
    }
  } catch (err) {
    console.warn('No se pudo registrar el checkout del curso:', err.code || err.name);
  }
}

function responderPromocionSalidaNoDisponible(res) {
  return res.status(409).json({
    codigo: 'promocion-salida-no-disponible',
    error: 'La promoción ya no está disponible.'
  });
}

app.post('/crear-checkout-curso', async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const {
      slug: slugRaw, uid: uidRaw, email: emailRaw, nombre: nombreRaw, whatsapp: whatsappRaw,
      origenSlug: origenRaw, atribucionOrigen, visitaId: visitaRaw, dispositivo, navegadorId, reservaRegalo, meta
    } = req.body || {};

    const slug = sanearTexto(slugRaw);
    const origenSlug = sanearTexto(origenRaw);
    let email = sanearTexto(emailRaw).toLowerCase();
    let uid = sanearTexto(uidRaw);
    let nombre = sanearTexto(nombreRaw);
    const whatsapp = sanearTexto(whatsappRaw).replace(/\D/g, '');

    if (!slug) return res.status(400).json({ error: 'Slug del curso requerido' });
    if (Object.hasOwn(req.body || {}, 'promocionSalida')) {
      if (origenSlug) return responderPromocionSalidaNoDisponible(res);
      try {
        const canje = await promocionesSalida.canjear(slug, req.body.promocionSalida);
        if (!canje) return responderPromocionSalidaNoDisponible(res);
        const { metadata, ...pago } = canje;
        await registrarActividadDeCheckout(req, {
          slug, sessionId: pago.sessionId, visitaRaw, atribucionOrigen, dispositivo
        });
        const regaloVence = Number(metadata.regaloVenceEn) * 1000;
        const regaloReservado = metadata.regaloSlug && Number.isSafeInteger(regaloVence) && regaloVence > Date.now()
          ? { cursoRegaloSlug: metadata.regaloSlug, venceEn: new Date(regaloVence).toISOString() }
          : null;
        return res.json({ ...pago, ...(regaloReservado ? { regaloReservado } : {}) });
      } catch (err) {
        console.warn('No se pudo reabrir el checkout con promoción:', err.code || err.name);
        return res.status(503).json({ error: 'No se pudo abrir el pago con promoción. Intenta de nuevo.' });
      }
    }
    let oferta;
    let usuarioOferta;
    if (origenSlug) {
      const usuario = await autenticarSolicitud(req, res);
      if (!usuario) return;
      try { oferta = await obtenerOfertaPromocional(db, usuario, origenSlug, slug); }
      catch (err) {
        if (err.status) return responderErrorPromocion(res, err);
        throw err;
      }
      uid = usuario.uid;
      email = usuario.email.toLowerCase().trim();
      nombre = sanearTexto(usuario.name);
      usuarioOferta = usuario;
    }
    // email/nombre/whatsapp son opcionales: el checkout directo deja que Stripe
    // recoja correo, nombre y teléfono en su propio formulario (como Sinergia).

    // 1) Leer el curso de Firestore
    const cursoSnap = await db.collection('cursosVenta').doc(slug).get();
    if (!cursoSnap.exists) {
      return res.status(404).json({ error: 'Curso no encontrado: ' + slug });
    }
    const curso = cursoSnap.data();

    if (curso.activo === false) {
      return res.status(400).json({ error: 'Este curso no está disponible en este momento' });
    }

    // 2) Determinar precio (lanzamiento si aplica, si no el normal)
    const montoCentavos = oferta?.montoCentavos ?? precioVigenteCentavos(curso);
    if (!montoCentavos) return res.status(400).json({ error: 'El curso no tiene precio configurado' });

    // 3) ¿Ya compró este curso?
    if (uid) {
      const accesoSnap = await db.collection('accesosCurso').doc(uid).collection('cursos').doc(slug).get();
      if (accesoSnap.exists) {
        const accesoData = accesoSnap.data();
        const yaTieneAcceso = accesoData?.activo === true || accesoData?.estado === 'activo';
        if (yaTieneAcceso) {
          return res.status(400).json({
            yaComprado: true,
            error: 'Ya tienes acceso a este curso',
            // Sin sessionId: no se expone el registro de compra a quien solo conoce el correo
            sessionId: null
          });
        }
      }
    }

    // 4) Crear Stripe Checkout Session (modo payment, no subscription)
    const nombreCurso = curso.nombre || curso.titulo || 'Curso Visión Pecuaria';
    const origenPeticion = req.get('origin');
    const origenRetorno = ORIGENES_LANDINGS.has(origenPeticion) ? origenPeticion : SITIO_URL;
    const rutaAula = Object.hasOwn(AULA_EN_LANDING, slug) ? AULA_EN_LANDING[slug] : null;
    const { claveEntrada, huellaEntrada } = rutaAula ? nuevaClaveEntrada() : {};
    // Stripe fija el correo al usar un Customer con email. Un prellenado por sí solo se puede editar.
    const clientePromo = oferta ? await stripe.customers.create({ email, ...(nombre ? { name: nombre } : {}), metadata: { uid } }) : null;
    const regalo = await prepararRegaloCheckout(db, {
      cursoSlug: slug, navegadorId, token: reservaRegalo, secretoWebhook: STRIPE_WEBHOOK_SECRET
    });
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      ui_mode: 'embedded',
      ...(clientePromo ? { customer: clientePromo.id, client_reference_id: uid } : email ? { customer_email: email } : {}),
      phone_number_collection: { enabled: true },
      line_items: [{
        price_data: {
          currency: oferta?.moneda || curso.moneda || 'mxn',
          product_data: {
            name: nombreCurso,
            description: curso.subtitulo || 'Curso online Visión Pecuaria'
          },
          unit_amount: montoCentavos
        },
        quantity: 1
      }],
      allow_promotion_codes: !oferta,
      metadata: {
        tipo: 'curso',
        ...(huellaEntrada ? { huellaEntrada } : {}),
        slug,
        uid,
        nombre,
        whatsapp,
        email,
        ...regalo.metadata,
        ...metadataMetaCheckout({
          slug, origen: req.get('origin'), agente: req.get('user-agent'),
          ip: ipCliente(req.get('x-forwarded-for'), req.socket?.remoteAddress), meta
        }),
        ...(oferta ? { promoOrigenSlug: origenSlug, promoDescuentoCentavos: String(oferta.descuentoCentavos) } : {})
      },
      // Gallinas y Embutidos tienen el aula dentro de su propia landing: al pagar se vuelve ahí y se entra directo.
      return_url: rutaAula
        ? `${origenRetorno}${rutaAula}?pago=ok&session_id={CHECKOUT_SESSION_ID}`
        : `${SITIO_URL}/curso-acceso.html?slug=${encodeURIComponent(slug)}&session_id={CHECKOUT_SESSION_ID}`
    });

    await registrarActividadDeCheckout(req, {
      slug, sessionId: session.id, visitaRaw, origenSlug, atribucionOrigen, oferta, usuarioOferta, dispositivo, uid, email, nombre
    });
    console.log(`✅ Checkout de curso creado: ${slug} para ${email} (${montoCentavos / 100})`);
    res.json({
      clientSecret: session.client_secret,
      sessionId: session.id,
      ...(claveEntrada ? { claveEntrada } : {}),
      ...(regalo.reservado ? { regaloReservado: regalo.reservado } : {}),
      ...(oferta ? { oferta } : {})
    });

  } catch (err) {
    console.error('❌ Error crear-checkout-curso:', err);
    res.status(500).json({ error: err.message });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 2) VERIFICAR SESSION
// ═════════════════════════════════════════════════════════════════════════════
app.get('/verificar-session/:sessionId', async (req, res) => {
  try {
    const session = await stripe.checkout.sessions.retrieve(req.params.sessionId);
    res.json({
      status: session.status,
      paymentStatus: session.payment_status,
      customerEmail: session.customer_email || session.customer_details?.email,
      metadata: session.metadata || {}
    });
  } catch (err) {
    console.error('❌ Error verificar-session:', err);
    res.status(500).json({ error: err.message });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 2.b) VERIFICAR SESSION DE CURSO — llamado por curso-acceso.html
//      GET /verificar-session-curso?session_id=cs_live_XXX&slug=gallinas-de-postura
//
//      Contrato (el cliente distingue "no existe" de "no pude verificar"):
//        200 { ok:true,  valido:true,  ...datos }  → pago confirmado
//        404 { ok:false, valido:false, motivo }    → el pago NO existe / no está pagado
//        503 { ok:false, valido:null,  motivo }    → no se pudo verificar (Stripe caído)
//        500                                        → error inesperado del servidor
//      `ok`/`error` se conservan por compatibilidad con clientes viejos.
// ═════════════════════════════════════════════════════════════════════════════
app.get('/verificar-session-curso', async (req, res) => {
  const noValido = (motivo) =>
    res.status(404).json({ ok: false, valido: false, motivo, error: motivo });
  const noVerificable = (motivo) =>
    res.status(503).json({ ok: false, valido: null, motivo, error: motivo });

  try {
    const { session_id, slug } = req.query;

    if (!session_id) {
      return noValido('session_id requerido');
    }

    // 1) Buscar en comprasCurso (fuente principal de verdad)
    const compraSnap = await db.collection('comprasCurso').doc(session_id).get();
    if (compraSnap.exists) {
      const compra = compraSnap.data();
      if (slug && compra.slug && compra.slug !== slug) {
        return noValido('Este pago no corresponde a este curso');
      }
      if (!compra.estado || compra.estado === 'confirmado') {
        return res.json({
          ok: true,
          valido: true,
          slug: compra.slug,
          nombre: compra.nombre || '',
          email: compra.email || '',
          whatsapp: compra.whatsapp || '',
          fechaCompra: compra.fechaCompra || null,
          montoPagadoCentavos: compra.montoPagadoCentavos || 0,
          ...(compra.regalo ? { regalo: compra.regalo } : {})
        });
      }
      if (compra.estado !== 'pendiente') return noValido('Pago no confirmado aún');
    }

    // 2) Fallback: consultar directamente a Stripe.
    //    Útil para pagos hechos antes de que el webhook actual estuviera desplegado,
    //    o si el webhook aún no ha procesado el evento (race condition).
    let session;
    try {
      session = await stripe.checkout.sessions.retrieve(session_id);
    } catch (e) {
      // Sesión inexistente en Stripe (id inventado o mal formado) → NO existe, definitivo.
      // Cualquier otro error (red, API caída) → no pudimos verificar, que el cliente reintente.
      if (e.type === 'StripeInvalidRequestError') {
        return noValido('Registro de pago no encontrado');
      }
      console.warn('No se pudo consultar sesión en Stripe:', e.message);
      return noVerificable('No se pudo verificar el pago en este momento');
    }
    try {
      if (session.payment_status !== 'paid') {
        return noValido('Pago no completado en Stripe');
      }
      const observadoPagadoEn = new Date();
      const meta = session.metadata || {};
      if (slug && meta.slug && meta.slug !== slug) {
        return noValido('Este pago no corresponde a este curso');
      }
      // Como no había registro, lo creamos ahora (recuperación automática)
      const email = (session.customer_email || session.customer_details?.email || '').toLowerCase().trim();
      const regalo = await regaloParaPago(db, session, observadoPagadoEn).catch(err => {
        console.warn('No pudimos revisar el regalo al recuperar el pago:', err.code || err.name);
        return null;
      });
      const compraRecuperada = {
        sessionId: session.id,
        slug: meta.slug || slug || null,
        uid: meta.uid || null,
        email,
        nombre: meta.nombre || email.split('@')[0],
        whatsapp: meta.whatsapp || session.customer_details?.phone || '',
        estado: 'confirmado',
        fechaCompra: new Date(session.created * 1000).toISOString(),
        montoPagadoCentavos: session.amount_total || 0,
        stripeCustomerId: session.customer || null,
        ...(regalo ? { regalo } : {}),
        recuperadoDesdeStripe: true
      };
      try {
        await db.collection('comprasCurso').doc(session.id).set(compraRecuperada, { merge: true });
        console.log(`♻️ Compra recuperada desde Stripe: ${session.id}`);
      } catch (e) {
        console.warn('No se pudo guardar la compra recuperada:', e.message);
      }
      return res.json({
        ok: true,
        valido: true,
        slug: compraRecuperada.slug,
        nombre: compraRecuperada.nombre,
        email: compraRecuperada.email,
        whatsapp: compraRecuperada.whatsapp,
        fechaCompra: compraRecuperada.fechaCompra,
        montoPagadoCentavos: compraRecuperada.montoPagadoCentavos,
        ...(regalo ? { regalo } : {}),
        _fromStripe: true
      });
    } catch (e) {
      console.error('❌ Error procesando sesión de Stripe:', e.message);
      return noVerificable('No se pudo verificar el pago en este momento');
    }
  } catch (err) {
    console.error('❌ Error verificar-session-curso:', err);
    res.status(500).json({ ok: false, valido: null, error: err.message });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// Compra de CURSO individual — idempotente
//   · Solo otorga acceso si Stripe reporta el pago como pagado
//     (OXXO / pagos diferidos quedan 'pendiente' hasta async_payment_succeeded).
//   · Un candado por sessionId evita duplicar pagos, cupos, certificados
//     pendientes y correos cuando Stripe reenvía el evento.
// ═════════════════════════════════════════════════════════════════════════════
async function procesarCompraCurso(session, fechaConfirmacion) {
  const pagado = session.payment_status === 'paid' || session.payment_status === 'no_payment_required';
  if (!pagado) {
    const ref = db.collection('comprasCurso').doc(session.id);
    const prev = await ref.get();
    if (!prev.exists || prev.data().estado !== 'confirmado') {
      await ref.set({
        sessionId: session.id,
        slug: session.metadata?.slug || null,
        uid: session.metadata?.uid || null,
        email: (session.customer_email || session.customer_details?.email || '').toLowerCase().trim(),
        nombre: session.metadata?.nombre || session.customer_details?.name || '',
        whatsapp: session.metadata?.whatsapp || session.customer_details?.phone || '',
        estado: 'pendiente',
        estadoPagoStripe: session.payment_status || null,
        fechaCompra: new Date().toISOString(),
        montoPagadoCentavos: session.amount_total || 0
      }, { merge: true });
    }
    console.log(`⏳ Pago de curso pendiente (${session.payment_status}): ${session.id}`);
    return;
  }

  const candado = db.collection('cursosProcesados').doc(session.id);
  try {
    await candado.create({ fecha: new Date().toISOString() });
  } catch (e) {
    if (e.code === 6 || /already exists/i.test(e.message || '')) {
      console.log(`↩️ Compra de curso ya procesada, se ignora reenvío: ${session.id}`);
      return;
    }
    throw e;
  }

  try {
      const email = (session.customer_email || session.customer_details?.email || '').toLowerCase().trim();
      const slug = session.metadata?.slug;
      const nombre = session.metadata?.nombre || session.customer_details?.name || email.split('@')[0];
      const whatsapp = session.metadata?.whatsapp || session.customer_details?.phone || '';
      let uid = session.metadata?.uid;
      if (!uid && email) {
        // Checkout directo (sin formulario previo): mismo uid sintético que usa el aula
        uid = require('./alumno')._internos.uidSintetico(email);
      }

      if (!email || !slug) {
        console.warn('⚠️ Curso: faltan email o slug en metadata');
        return;
      }

      // Se conserva la fecha de la sesión en el historial. Para la ventana del
      // regalo se toma la confirmación del pago de Stripe.
      const fechaISO = session.created
        ? new Date(Number(session.created) * 1000).toISOString()
        : new Date().toISOString();
      const montoCentavos = session.amount_total || 0;
      const regalo = await regaloParaPago(db, session, fechaConfirmacion);
      const moneda = /^[a-z]{3}$/i.test(session.currency || '') ? session.currency.toLowerCase() : 'mxn';
      const promoOrigenSlug = session.metadata?.promoOrigenSlug;
      const promoDescuentoCentavos = Number(session.metadata?.promoDescuentoCentavos);
      const tienePromoConfirmada = OFERTAS_PROMOCIONALES.some(p => p.origenSlug === promoOrigenSlug && p.destinoSlug === slug) &&
        Number.isSafeInteger(promoDescuentoCentavos) && promoDescuentoCentavos > 0;
      const dispositivo = await dispositivoCheckout(db, session.id, slug).catch(err => {
        console.warn('No se pudo consultar el dispositivo asociado al checkout:', err.code || err.name);
        return 'desconocido';
      });
      const compra = {
        sessionId: session.id,
        slug,
        uid: uid || null,
        email,
        nombre,
        whatsapp,
        estado: 'confirmado',
        fechaCompra: fechaISO,
        confirmadoEn: fechaConfirmacion.toISOString(),
        montoPagadoCentavos: montoCentavos,
        moneda,
        dispositivo,
        ...(tienePromoConfirmada ? { promoOrigenSlug, promoDescuentoCentavos } : {}),
        stripeCustomerId: session.customer || null,
        ...(regalo ? { regalo } : {})
      };

      // 1) COMPRA por sessionId (lo que curso-acceso.html busca primero)
      //    Esta colección se lee públicamente por session_id sin necesidad de auth
      await db.collection('comprasCurso').doc(session.id).set(compra, { merge: true });
      console.log(`✅ comprasCurso/${session.id} creado`);

      // 2) ACCESO al curso por uid (para lista de cursos comprados)
      if (uid) {
        await db.collection('accesosCurso').doc(uid).collection('cursos').doc(slug).set({
          slug,
          email,
          nombre,
          whatsapp,
          activo: true,                         // ← formato que espera curso-acceso.html
          estado: 'activo',                     // ← compatibilidad
          fechaCompra: fechaISO,
          stripeSessionId: session.id,
          montoPagadoCentavos: montoCentavos
        }, { merge: true });

        // Datos del alumno bajo el uid
        await db.collection('accesosCurso').doc(uid).set({
          email,
          nombre,
          whatsapp,
          ultimaActualizacion: fechaISO
        }, { merge: true });
        console.log(`✅ accesosCurso/${uid}/cursos/${slug} creado`);
        if (regalo) {
          const bonus = await aplicarRegalo(db, uid, compra, { email, nombre });
          if (bonus.otorgado) console.log(`🎁 accesosCurso/${uid}/cursos/${bonus.slug} creado`);
        }
      }

      // 3) INCREMENTAR cupo tomado del curso (para el contador de la landing)
      try {
        await db.collection('cursosVenta').doc(slug).update({
          cupoLanzamientoTomados: admin.firestore.FieldValue.increment(1),
          ultimoPago: fechaISO
        });
        console.log(`✅ cupo incrementado en cursosVenta/${slug}`);
      } catch (e) {
        console.warn(`⚠️ No se pudo incrementar cupo: ${e.message}`);
      }

      // 4) Registrar en pagos
      const monto = montoCentavos
        ? (montoCentavos / 100).toFixed(2) + ' ' + (session.currency || 'MXN').toUpperCase()
        : '—';
      await db.collection('pagos').add({
        tipo: 'curso',
        slug,
        nombre, email, whatsapp,
        monto,
        stripeSessionId: session.id,
        fecha: fechaISO,
        estado: 'confirmado'
      });

      // 5) Certificado pendiente (para IPCIL)
      await db.collection('certificadosPendientes').add({
        slug,
        uid: uid || null,
        nombre,
        email,
        whatsapp,
        fechaCompra: fechaISO,
        estado: 'pendiente',
        stripeSessionId: session.id
      });

      // 6) Correo de bienvenida (Resend) — datos del curso desde Firestore
      try {
        let nombreCurso = slug;
        let ponente = '';
        let colorMarca = null;
        try {
          const cursoDoc = await db.collection('cursosVenta').doc(slug).get();
          if (cursoDoc.exists) {
            const c = cursoDoc.data();
            nombreCurso = c.nombre || c.titulo || slug;
            ponente = c.instructorNombre || '';
            colorMarca = c.colorMarca || null;
          }
        } catch (e) {
          console.warn(`⚠️ No se pudo leer el curso para el correo: ${e.message}`);
        }
        await enviarCorreoCurso({ email, nombre, nombreCurso, ponente, sessionId: session.id, slug, colorMarca });
      } catch (e) {
        // El correo nunca debe tumbar el webhook: si falla, el acceso ya quedó guardado
        console.error(`⚠️ Falló el envío de correo (acceso ya activado): ${e.message}`);
      }

      console.log(`✅ Curso activado: ${slug} para ${email}`);
  } catch (err) {
    // Liberar el candado para que el reintento de Stripe vuelva a procesar
    await candado.delete().catch(() => {});
    throw err;
  }
}

async function procesarEventoCompraCurso(event) {
  const session = event.data.object;
  const segundos = Number(event.created);
  const fechaStripe = Number.isSafeInteger(segundos) && segundos > 0 ? new Date(segundos * 1000) : null;
  const confirmadoEn = fechaStripe && !Number.isNaN(fechaStripe.getTime()) ? fechaStripe : new Date();
  await procesarCompraCurso(session, confirmadoEn);
  try { await registrarCompraPagada(db, session, confirmadoEn); }
  catch (err) { console.warn('No se pudo registrar la métrica del pago de curso:', err.code || err.name); }
  await reportarCompraMeta({ db, session, confirmadoEn, liveMode: event.livemode });
}

// ═════════════════════════════════════════════════════════════════════════════
// 3) WEBHOOK STRIPE — actualizar Firestore cuando pasa algo
// ═════════════════════════════════════════════════════════════════════════════
app.post('/stripe-webhook', async (req, res) => {
  let event;
  const sig = req.headers['stripe-signature'];

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('❌ Firma Stripe inválida:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  const checkout = event.data?.object;
  if (event.type.startsWith('checkout.session.') &&
      checkout?.mode === 'payment' && checkout.metadata?.origen === 'agrotec-agronomia') {
    return res.status(200).json({ received: true });
  }

  console.log('📩 Evento Stripe:', event.type);

  try {
    switch (event.type) {

      // ─── Pago exitoso ─────────────────────────────────────────────────────
      case 'checkout.session.completed': {
        const session = event.data.object;
        const tipo = session.metadata?.tipo || 'membresia';

        // ── RAMA A: pago de CURSO individual (nuevo) ──
        if (tipo === 'curso') {
          await procesarEventoCompraCurso(event);
          break;
        }

        // ── RAMA B: membresía club VIP (comportamiento original) ──
        const email = (session.customer_email || session.customer_details?.email || '').toLowerCase().trim();
        const nombre = session.metadata?.nombre || session.customer_details?.name || email.split('@')[0];
        let whatsapp = session.metadata?.whatsapp || '';
        const planKey = session.metadata?.plan || 'mensual';
        const plan = planKey === 'anual' ? 'VIP Anual' : 'VIP Mensual';

        if (!email) {
          console.warn('⚠️ Sin email en session');
          return res.status(200).json({ received: true });
        }

        const vence = new Date();
        plan === 'VIP Anual' ? vence.setFullYear(vence.getFullYear() + 1) : vence.setMonth(vence.getMonth() + 1);
        const venceStr = vence.toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' });

        let uid = session.metadata?.uid || null;

        if (!uid) {
          try {
            const user = await auth.getUserByEmail(email);
            uid = user.uid;
          } catch (e) {
            try {
              const newUser = await auth.createUser({
                email: email,
                displayName: nombre || email.split('@')[0],
                emailVerified: true
              });
              uid = newUser.uid;
            } catch (createError) {
              console.error(`❌ No se pudo crear usuario Auth: ${createError.message}`);
            }
          }
        }

        if (!whatsapp && uid) {
          try {
            const freeDoc = await db.collection('usuarios_free').doc(uid).get();
            if (freeDoc.exists) {
              const freeData = freeDoc.data();
              if (freeData.whatsapp) whatsapp = freeData.whatsapp;
            }
          } catch (e) {}
        }
        if (!whatsapp) whatsapp = session.customer_details?.phone || '';

        const docId = uid || email;
        if (docId) {
          await db.collection('miembros').doc(docId).set({
            nombre, email, whatsapp, plan,
            estado: 'activo',
            vence: venceStr,
            fechaRegistro: new Date().toISOString(),
            stripeCustomerId: session.customer,
            stripeSubscriptionId: session.subscription,
            ultimoPago: new Date().toISOString(),
            uid: uid || null,
          }, { merge: true });

          const monto = session.amount_total
            ? (session.amount_total / 100).toFixed(2) + ' ' + (session.currency || 'MXN').toUpperCase()
            : '—';

          await db.collection('pagos').add({
            tipo: 'membresia',
            nombre, email, plan, monto,
            stripeSessionId: session.id,
            stripeSubscriptionId: session.subscription,
            fecha: new Date().toISOString(),
            estado: 'confirmado'
          });

          console.log(`✅ Miembro activado: ${email} | Plan: ${plan}`);
        }
        break;
      }

      // ─── Pagos diferidos (OXXO, etc.) de cursos ─────────────────────────────
      case 'checkout.session.async_payment_succeeded': {
        const session = event.data.object;
        if (session.metadata?.tipo === 'curso') await procesarEventoCompraCurso(event);
        break;
      }

      case 'checkout.session.async_payment_failed': {
        const session = event.data.object;
        if (session.metadata?.tipo === 'curso') {
          await db.collection('comprasCurso').doc(session.id).set({
            estado: 'fallido', fallidoEn: new Date().toISOString()
          }, { merge: true });
        }
        break;
      }

      case 'customer.subscription.updated': {
        const sub = event.data.object;
        const email = (sub.metadata?.email || '').toLowerCase().trim();
        if (email) {
          const m = await buscarMiembroPorEmail(email);
          if (m && m.userExists) {
            const nuevoEstado = sub.status === 'active' || sub.status === 'trialing' ? 'activo' : 'inactivo';
            const vence = new Date(sub.current_period_end * 1000);
            const venceStr = vence.toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' });
            await m.ref.update({
              estado: nuevoEstado,
              vence: venceStr,
              fechaFin: admin.firestore.Timestamp.fromMillis(sub.current_period_end * 1000),
              stripeSubscriptionId: sub.id,
              cancelado: Boolean(sub.cancel_at_period_end),
              cancelarAlFinal: Boolean(sub.cancel_at_period_end)
            });
          }
        }
        break;
      }

      case 'customer.subscription.deleted': {
        const sub = event.data.object;
        const email = (sub.metadata?.email || '').toLowerCase().trim();
        if (email) {
          const m = await buscarMiembroPorEmail(email);
          if (m && m.userExists) {
            await m.ref.update({ estado: 'inactivo', canceladoEn: new Date().toISOString() });
          }
        }
        break;
      }

      default:
        console.log('ℹ️ Evento sin handler:', event.type);
    }

    res.status(200).json({ received: true });

  } catch (err) {
    console.error('❌ Error procesando webhook:', err);
    res.status(500).json({ error: err.message });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 4) CANCELACIÓN DIRECTA Y SEGURA
// ═════════════════════════════════════════════════════════════════════════════
app.post('/cancelar-membresia', async (req, res) => {
  try {
    const usuario = await autenticarSolicitud(req, res);
    if (!usuario) return;

    // El UID sale exclusivamente del token de Firebase. Nunca se permite
    // cancelar una cuenta indicando un correo arbitrario en el body.
    const ref = db.collection('miembros').doc(usuario.uid);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'No encontramos una membresía activa en tu cuenta' });

    const datos = doc.data() || {};
    const subId = datos.stripeSubscriptionId;
    if (!subId) return res.status(409).json({ error: 'Esta membresía no tiene una suscripción de Stripe asociada' });

    const suscripcion = await stripe.subscriptions.retrieve(subId);
    if (suscripcion.status === 'canceled') {
      return res.status(409).json({ error: 'La suscripción ya está cancelada' });
    }

    const actualizada = suscripcion.cancel_at_period_end
      ? suscripcion
      : await stripe.subscriptions.update(subId, { cancel_at_period_end: true });
    const fechaFin = admin.firestore.Timestamp.fromMillis(actualizada.current_period_end * 1000);

    await ref.update({
      estado: 'activo',
      cancelado: true,
      cancelarAlFinal: true,
      fechaFin,
      canceladoEn: new Date().toISOString()
    });

    res.status(200).json({
      success: true,
      accesoHasta: new Date(actualizada.current_period_end * 1000).toISOString()
    });
  } catch (err) {
    console.error('❌ Error cancelar-membresia:', err);
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Visión Pecuaria Webhook (Stripe) running on port ${PORT}`));
