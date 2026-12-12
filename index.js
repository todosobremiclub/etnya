// index.js
require('dotenv').config();

// ===== Claves obligatorias =====
// Sin estas variables el servidor NO arranca (antes usaba 'cambia-esto',
// un valor que está en el código y con el que cualquiera podía firmar
// tokens válidos). Se cargan en Render → Environment.
for (const k of ['JWT_ADMIN_SECRET', 'JWT_SECRET', 'DATABASE_URL']) {
  if (!process.env[k]) {
    console.error(`❌ Falta la variable de entorno ${k}. El servidor no arranca.`);
    process.exit(1);
  }
}
// Recomendaciones (solo avisan en el log, no frenan el arranque)
for (const k of ['JWT_ADMIN_SECRET', 'JWT_SECRET']) {
  if (process.env[k].length < 32) console.warn(`⚠️ ${k} es corta (menos de 32 caracteres): conviene cambiarla.`);
}
if (process.env.JWT_ADMIN_SECRET === process.env.JWT_SECRET) {
  console.warn('⚠️ JWT_ADMIN_SECRET y JWT_SECRET son iguales: conviene que sean distintas.');
}
const express = require('express');
const cors = require('cors');
const path = require('path');
const jwt = require('jsonwebtoken');

const app = express();
// Render pone un proxy delante: sin esto todas las socias comparten el
// mismo contador del límite de intentos de login.
app.set('trust proxy', 1);
app.disable('x-powered-by');

// ===== Headers de seguridad =====
// - No se puede meter el panel dentro de un iframe de otro sitio (clickjacking).
// - El navegador no "adivina" tipos de archivo (nosniff).
// - Solo HTTPS (HSTS).
// - No se manda la URL de origen a otros sitios (evita filtrar tokens de links).
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  next();
});

// Un error no capturado en una ruta no debe tirar abajo todo el servidor.
process.on('unhandledRejection', (err) => {
  console.error('⚠️ Promesa rechazada sin manejar:', err && err.message ? err.message : err);
});
app.use(express.static(path.join(__dirname, 'public')));

// ===== Página pública: Política de Privacidad (requerida por Google Play) =====
// Sirve public/privacy.html tanto en /privacy como en /privacy.html
app.get('/privacy', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'privacy.html'));
});

// ===== Página pública: Soporte (requerida por App Store Connect) =====
// Sirve public/soporte.html tanto en /soporte como en /soporte.html
app.get('/soporte', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'soporte.html'));
});

const rateLimit = require('express-rate-limit');          // NUEVO
const authMobileRoutes = require('./routes/authMobileRoutes'); // NUEVO
const appMobileRoutes  = require('./routes/appMobileRoutes');  // NUEVO
const noticiasRoutes = require('./routes/noticiasRoutes');
const notificacionesRoutes = require("./routes/notificacionesRoutes");
const profesoresRoutes = require('./routes/profesores.js');


// ===== DB =====
const pool = require('./db');

// ====== CONFIG ======
const JWT_ADMIN_SECRET = process.env.JWT_ADMIN_SECRET;

// ===== Migración automática (no rompe si ya existe) =====
(async () => {
  try {
    // clases
    await pool.query(`ALTER TABLE clases ADD COLUMN IF NOT EXISTS estado TEXT`);
    await pool.query(`ALTER TABLE clases ADD COLUMN IF NOT EXISTS nota   TEXT`);
    await pool.query(`ALTER TABLE clases ADD COLUMN IF NOT EXISTS recordatorio_enviado BOOLEAN DEFAULT FALSE`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_clases_fecha_sede ON clases(fecha, sede)`);

    // alumnos: token de notificaciones push (FCM) del dispositivo de la app
    await pool.query(`ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS fcm_token TEXT`);

    // alumnos: registro de aceptación de términos y condiciones desde la app
    await pool.query(`ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS terminos_aceptados_en TIMESTAMP`);

    // noticias: categorías configurables (solapa Configuración del panel)
    // + vista previa (texto corto que se ve en la tarjeta de la app, antes
    // de abrir la noticia completa).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS noticias_categorias (
        id     SERIAL PRIMARY KEY,
        nombre TEXT NOT NULL UNIQUE,
        color  TEXT NOT NULL DEFAULT '#B7E4C7'
      )
    `);
    await pool.query(`ALTER TABLE noticias ADD COLUMN IF NOT EXISTS categoria_id INT REFERENCES noticias_categorias(id)`);
    await pool.query(`ALTER TABLE noticias ADD COLUMN IF NOT EXISTS vista_previa TEXT`);

    // no_clases (bloques sin clase por sede/día/hora)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS no_clases (
        id   SERIAL PRIMARY KEY,
        sede TEXT NOT NULL,
        dow  INT  NOT NULL CHECK (dow BETWEEN 1 AND 7), -- 1=Lun ... 7=Dom
        hora TIME NOT NULL
      )
    `);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_no_clases ON no_clases(sede, dow, hora)`);

    // notificaciones: destino (todos / sede / mora = falta de pago)
    await pool.query(`ALTER TABLE notificaciones ADD COLUMN IF NOT EXISTS destino TEXT NOT NULL DEFAULT 'todos'`);
    await pool.query(`ALTER TABLE notificaciones ADD COLUMN IF NOT EXISTS sedes TEXT[]`);

    // noticias: permitir el destino 'mora' (si había un CHECK que solo
    // aceptaba 'todos'/'sede', se quita; la validación queda en la ruta)
    const { rows: checks } = await pool.query(`
      SELECT conname FROM pg_constraint
       WHERE conrelid = 'public.noticias'::regclass AND contype = 'c'
         AND pg_get_constraintdef(oid) ILIKE '%destino%'
    `);
    for (const c of checks) {
      await pool.query(`ALTER TABLE public.noticias DROP CONSTRAINT IF EXISTS "${c.conname}"`);
    }

    // notificaciones programadas (única o mensual)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS notificaciones_programadas (
        id          SERIAL PRIMARY KEY,
        titulo      TEXT NOT NULL,
        mensaje     TEXT NOT NULL,
        destino     TEXT NOT NULL DEFAULT 'todos',
        sedes       TEXT[],
        tipo        TEXT NOT NULL CHECK (tipo IN ('unica', 'mensual')),
        fecha_hora  TIMESTAMPTZ,            -- unica
        dia_mes     INT CHECK (dia_mes BETWEEN 1 AND 31), -- mensual
        hora        TIME,                   -- mensual (hora Argentina)
        activa      BOOLEAN NOT NULL DEFAULT TRUE,
        ultimo_mes  TEXT,                   -- mensual: 'YYYY-MM' del último envío
        enviada_en  TIMESTAMPTZ,
        creada_en   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // Configuración interna (marcas de "esto ya se hizo una vez")
    await pool.query(`CREATE TABLE IF NOT EXISTS app_config (clave TEXT PRIMARY KEY, valor TEXT)`);

    // El aviso de mora del día 11 (antes fijo en scripts/avisosPago.js)
    // pasa a ser una notificación programada editable desde el panel.
    // Se crea una sola vez.
    const { rowCount: yaSembrado } = await pool.query(
      `SELECT 1 FROM app_config WHERE clave = 'seed_aviso_mora'`
    );
    if (!yaSembrado) {
      const { yaPasoEsteMes, ahoraAR } = require('./scripts/notificacionesProgramadas');
      const now = ahoraAR();
      await pool.query(
        `INSERT INTO notificaciones_programadas
           (titulo, mensaje, destino, tipo, dia_mes, hora, ultimo_mes)
         VALUES ($1, $2, 'mora', 'mensual', 11, '10:00', $3)`,
        [
          'Tenés un pago pendiente',
          'Todavía no registramos el pago de este mes. ¡Te esperamos para regularizarlo!',
          yaPasoEsteMes(11, '10:00', now) ? now.mes : null,
        ]
      );
      await pool.query(`INSERT INTO app_config (clave, valor) VALUES ('seed_aviso_mora', 'ok')`);
    }

    // adjuntos: nombre original del archivo (para mostrarlo en el panel;
    // en Storage se guarda con un nombre generado)
    await pool.query(`ALTER TABLE adjuntos ADD COLUMN IF NOT EXISTS nombre_original TEXT`);

    console.log('Migración: clases/no_clases listas (creadas/actualizadas si no existían).');

    // Una sola vez: pasar a privados los adjuntos que se subieron como
    // públicos (antes se usaba makePublic). Después se ven con links
    // temporales que genera el panel.
    const { rowCount: yaPrivados } = await pool.query(
      `SELECT 1 FROM app_config WHERE clave = 'adjuntos_privados'`
    );
    if (!yaPrivados) {
      require('./routes/alumnosRoutes').privatizarAdjuntosExistentes()
        .then(n => pool.query(
          `INSERT INTO app_config (clave, valor) VALUES ('adjuntos_privados', $1)
           ON CONFLICT (clave) DO NOTHING`, [String(n)]))
        .catch(e => console.error('Error pasando adjuntos a privados:', e.message));
    }
  } catch (err) {
    console.error('Error en migración automática:', err);
  }
})();

// ===== Recordatorio push 1 hora antes de cada clase =====
require('./scripts/recordatorios').iniciarRecordatorios();

// ===== Notificaciones programadas (únicas y mensuales) =====
// Incluye el aviso de falta de pago del día 11, que antes estaba fijo en
// scripts/avisosPago.js (ese archivo queda sin uso).
require('./scripts/notificacionesProgramadas').iniciarNotificacionesProgramadas();

// ===== Extensión automática de la agenda (clases fijas hasta el 31/12 del año siguiente) =====
require('./scripts/extenderAgenda').iniciarExtensionAgenda();

// ===== Middlewares =====
app.use(cors());
app.use(express.json());

// ===== Limpieza de texto peligroso =====
// Saca los caracteres < y > de todo texto que llega en el body (nombres,
// observaciones, comentarios, etc.) para que nadie pueda guardar código
// HTML/JS que después se ejecute en el panel (XSS). No se aplica a los
// logins para no alterar contraseñas.
function limpiarTexto(v) {
  if (typeof v === 'string') return v.replace(/[<>]/g, '');
  if (Array.isArray(v)) return v.map(limpiarTexto);
  if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) v[k] = limpiarTexto(v[k]);
  }
  return v;
}
app.use((req, _res, next) => {
  if (req.body && !['/admin/login', '/auth/login'].includes(req.path)) {
    limpiarTexto(req.body);
  }
  next();
});

app.use('/noticias', noticiasRoutes);
app.use("/notificaciones", notificacionesRoutes);
app.use("/api/asignaciones", verificarAdminJWT, profesoresRoutes);

// ====== Rutas para la App Móvil (NO pisan nada) ======
// Limitador solo para /auth/login (mitiga fuerza bruta)
const loginLimiter = rateLimit({ windowMs: 60 * 1000, max: 20 });
app.use('/auth/login', loginLimiter);
// Login del panel: 10 intentos cada 15 minutos por IP
app.use('/admin/login', rateLimit({ windowMs: 15 * 60 * 1000, max: 10 }));

// Prefijos NUEVOS (no afectan rutas actuales)
app.use('/auth', authMobileRoutes);
app.use('/app',  appMobileRoutes);
// ======================================================


// ===== Helpers de auth (admin panel) =====
function verificarAdminJWT(req, res, next) {
  try {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (!token) return res.status(401).send('Falta token');
    const payload = jwt.verify(token, JWT_ADMIN_SECRET);
    // Solo tokens del panel (tienen rol). Un token de socia de la app no
    // tiene rol: se rechaza aunque las dos claves fueran iguales.
    if (!payload.rol) {
      return res.status(401).send('Token inválido');
    }
    req.user = { id: payload.id, username: payload.username, rol: payload.rol };
    next();
  } catch (e) {
    return res.status(401).send('Token inválido');
  }
}

function soloAdmin(req, res, next) {
  if (req.user?.rol === 'admin') return next();
  return res.status(403).send('No autorizado');
}

// ===== Login admin con roles (admin / operador) =====
// Tabla esperada: admins(id, username, password, rol)
// password almacenado con bcrypt vía pgcrypto: crypt('pass', gen_salt('bf'))
app.post('/admin/login', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (!username || !password) return res.status(400).send('Faltan credenciales');

    const qUser = `SELECT id, username, password, rol FROM admins WHERE username=$1 LIMIT 1`;
    const { rows } = await pool.query(qUser, [username]);
    const u = rows[0];
    if (!u) return res.status(401).send('Usuario o contraseña inválidos');

    // Verificar hash con pgcrypto
    const { rows: chk } = await pool.query(`SELECT crypt($1, $2) = $2 AS ok`, [password, u.password]);
    if (!chk[0]?.ok) return res.status(401).send('Usuario o contraseña inválidos');

    const token = jwt.sign({ id: u.id, username: u.username, rol: u.rol }, JWT_ADMIN_SECRET, { expiresIn: '7d' });
    res.json({ token, username: u.username, rol: u.rol });
  } catch (e) {
    console.error('login admin error', e);
    res.status(500).send('Error login');
  }
});

// ===== Rutas =====
const alumnosRoutes     = require('./routes/alumnosRoutes');
const tiposClaseRoutes  = require('./routes/tiposClase');
const feriadosRoutes    = require('./routes/feriadosRoutes');
const pagosRoutes       = require('./routes/pagosRoutes');
const cuentasRoutes     = require('./routes/cuentasRoutes');
const reportesRoutes    = require('./routes/reportesRoutes');
const becadosRoutes     = require('./routes/becadosRoutes');
const gastosRoutes      = require('./routes/gastosRoutes');
const clasesRoutes      = require('./routes/clasesRoutes');
const noClasesRoutes    = require('./routes/noClasesRoutes'); // 👈 nuevo

// Rutas del panel: TODAS piden el token del panel (antes eran públicas
// y cualquiera con la URL podía leer, cambiar o borrar datos).
app.use('/alumnos',     verificarAdminJWT, alumnosRoutes);
app.use('/tipos-clase', verificarAdminJWT, tiposClaseRoutes);
// Feriados: la app de las socias los lee sin token (solo fechas), así
// que la lectura queda abierta; crear, editar y borrar pide login.
app.use('/feriados', (req, res, next) =>
  req.method === 'GET' ? next() : verificarAdminJWT(req, res, next), feriadosRoutes);
app.use('/pagos',       verificarAdminJWT, pagosRoutes);
app.use('/cuentas',     verificarAdminJWT, cuentasRoutes);
app.use('/becados',     verificarAdminJWT, becadosRoutes);
app.use('/clases',      verificarAdminJWT, clasesRoutes);
app.use('/no-clases',   verificarAdminJWT, noClasesRoutes);

// Rutas PROTEGIDAS solo para ADMIN:
app.use('/reportes', verificarAdminJWT, soloAdmin, reportesRoutes);
app.use('/gastos',   verificarAdminJWT, soloAdmin, gastosRoutes);

// ===== Listado de rutas en consola =====
const printRoutes = (label) => {
  console.log(`Rutas ${label}:`);
  app._router.stack
    .filter(l => l.route)
    .forEach(l => {
      const methods = Object.keys(l.route.methods).join(',').toUpperCase();
      console.log(methods.padEnd(12), l.route.path);
    });
};
printRoutes('registradas');

// ===== Static (panel admin) =====
app.use(express.static(path.join(__dirname, 'public/admin-panel')));

// ===== Error handler =====
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Error interno' });
});

// ===== Start =====
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor escuchando en el puerto ${PORT}`);
});
