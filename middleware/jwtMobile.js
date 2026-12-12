// middleware/jwtMobile.js
const jwt = require('jsonwebtoken');
const db = require('../db');

// Única ruta que acepta el token por la URL (?token=): el recibo en PDF,
// que la app abre como link normal sin poder mandar headers. En el resto
// el token tiene que ir en el header Authorization, para que no quede en
// historiales ni en logs.
const RUTA_RECIBO = /^\/pagos\/\d+\/recibo\.pdf$/;

module.exports = async function jwtMobile(req, res, next) {
  let payload;
  try {
    const auth = req.headers.authorization || '';
    const parts = auth.split(' ');
    let token = parts.length === 2 ? parts[1] : null;
    if (!token && RUTA_RECIBO.test(req.path)) token = req.query.token || null;
    if (!token) return res.status(401).json({ error: 'Sin token' });

    payload = jwt.verify(token, process.env.JWT_SECRET);
    if (!payload || !payload.uid) return res.status(401).json({ error: 'Token inválido' });
  } catch (e) {
    return res.status(401).json({ error: 'Token inválido' });
  }

  // La socia tiene que seguir existiendo y estar activa: si se la da de
  // baja desde el panel, pierde el acceso en el momento (antes seguía
  // entrando hasta que vencía el token).
  try {
    const { rows } = await db.query(
      `SELECT COALESCE(activo::text, 'true') NOT IN ('false', 'f', '0') AS activa
         FROM alumnos WHERE id = $1`,
      [payload.uid]
    );
    if (!rows.length || rows[0].activa !== true) {
      return res.status(401).json({ error: 'Usuario inactivo' });
    }
  } catch (e) {
    console.error('jwtMobile: no se pudo verificar la socia', e.message);
    return res.status(500).json({ error: 'Error interno' });
  }

  req.user = payload; // { numero, uid }
  next();
};
