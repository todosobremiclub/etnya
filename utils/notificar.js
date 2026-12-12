// utils/notificar.js
//
// Lógica común para decidir A QUIÉN le llega una noticia o notificación
// y para mandar el push. Destinos posibles:
//
//   'todos' → todas las socias (topic "general" de Firebase)
//   'sede'  → socias de las sedes elegidas (craig / goyena)
//   'mora'  → socias con falta de pago: el mes actual no está pagado.
//             NUNCA incluye becadas/os ni socias inactivas.
//
// La regla de "falta de pago" es la misma que usa la app en /app/perfil.

const pool = require('../db');
const admin = require('../firebase');

const TZ = 'America/Argentina/Buenos_Aires';
const DESTINOS = ['todos', 'sede', 'mora'];

function normalizarSede(s) {
  const val = String(s || '').trim().toLowerCase();
  if (val.includes('craig')) return 'craig';
  if (val.includes('goyena')) return 'goyena';
  return '';
}

/** Lista de sedes normalizadas a partir de un array, un JSON o un texto. */
function parsearSedes(raw) {
  if (raw == null || raw === '') return [];
  let arr = raw;
  if (typeof raw === 'string') {
    try { arr = JSON.parse(raw); } catch { arr = raw.split(','); }
  }
  if (!Array.isArray(arr)) arr = [arr];
  return [...new Set(arr.map(normalizarSede).filter(Boolean))];
}

/** 'YYYY-MM' del mes actual en hora Argentina. */
function mesActualAR(d = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit',
  }).formatToParts(d);
  const y = p.find(x => x.type === 'year').value;
  const m = p.find(x => x.type === 'month').value;
  return `${y}-${m}`;
}

// Condición SQL "está en falta de pago" (alias "a" = alumnos).
// $1 = mes actual 'YYYY-MM'. MAX(mes_pagado)::text funciona tanto si la
// columna es texto 'YYYY-MM' como si es fecha 'YYYY-MM-DD'.
const SQL_MORA_BASE = `
  NOT EXISTS (SELECT 1 FROM becados b WHERE b.alumno_id = a.id)
  AND COALESCE((SELECT MAX(p.mes_pagado)::text FROM pagos p WHERE p.alumno_id = a.id), '') < $1
`;
const SQL_MORA_CON_ESTADO = `
  ${SQL_MORA_BASE}
  AND LOWER(COALESCE(a.estado_pago::text, '')) NOT IN ('al_dia','ok','pago','true','1')
`;
const SQL_ACTIVA = `COALESCE(a.activo::text, 'true') NOT IN ('false', 'f', '0')`;

/** Ejecuta una consulta que usa estado_pago; si la columna no existe, usa la versión sin ella. */
async function queryMora(sqlCon, sqlSin, params) {
  try {
    return await pool.query(sqlCon, params);
  } catch (err) {
    if (String(err.code) === '42703') return pool.query(sqlSin, params);
    throw err;
  }
}

/** Socias (activas, con token de la app) que corresponden al destino. */
async function alumnasDestino(destino, sedes = []) {
  const mes = mesActualAR();
  if (destino === 'mora') {
    const base = (cond) => `
      SELECT a.id, a.sede, a.fcm_token
      FROM alumnos a
      WHERE a.fcm_token IS NOT NULL AND ${SQL_ACTIVA} AND ${cond}`;
    const { rows } = await queryMora(base(SQL_MORA_CON_ESTADO), base(SQL_MORA_BASE), [mes]);
    return rows;
  }
  const { rows } = await pool.query(
    `SELECT a.id, a.sede, a.fcm_token FROM alumnos a
     WHERE a.fcm_token IS NOT NULL AND ${SQL_ACTIVA}`
  );
  if (destino === 'sede') {
    const set = new Set(parsearSedes(sedes));
    return rows.filter(r => set.has(normalizarSede(r.sede)));
  }
  return rows;
}

/**
 * Manda el push. 'todos' va por el topic "general" (llega también a
 * celulares que todavía no guardaron su token); 'sede' y 'mora' van
 * socia por socia. Devuelve cuántos envíos salieron bien.
 */
async function enviarPush({ titulo, cuerpo, destino = 'todos', sedes = [], data = {} }) {
  const notification = { title: String(titulo || ''), body: String(cuerpo || '') };
  const dataStr = Object.fromEntries(
    Object.entries(data || {}).map(([k, v]) => [k, String(v)])
  );

  try {
    if (destino === 'todos') {
      await admin.messaging().send({ topic: 'general', notification, data: dataStr });
      console.log(`🔔 Push "${titulo}" enviado a todas (topic general)`);
      return { enviados: 'todas' };
    }

    const alumnas = await alumnasDestino(destino, sedes);
    const tokens = [...new Set(alumnas.map(a => a.fcm_token).filter(Boolean))];
    let ok = 0;
    for (let i = 0; i < tokens.length; i += 500) {
      const lote = tokens.slice(i, i + 500);
      const r = await admin.messaging().sendEachForMulticast({
        tokens: lote, notification, data: dataStr,
      });
      ok += r.successCount;
    }
    console.log(`🔔 Push "${titulo}" (${destino}) enviado a ${ok}/${tokens.length} socias`);
    return { enviados: ok, total: tokens.length };
  } catch (err) {
    console.error('⚠️ Error enviando push:', err.message);
    return { enviados: 0, error: err.message };
  }
}

/** Sede normalizada y si está en falta de pago, para una socia puntual. */
async function datosAlumna(alumnoId) {
  const mes = mesActualAR();
  const base = (cond) => `
    SELECT a.sede, (${SQL_ACTIVA} AND ${cond}) AS en_mora
    FROM alumnos a WHERE a.id = $2`;
  const { rows } = await queryMora(
    base(SQL_MORA_CON_ESTADO), base(SQL_MORA_BASE), [mes, alumnoId]
  );
  const r = rows[0] || {};
  return { sede: normalizarSede(r.sede), enMora: r.en_mora === true };
}

/** ¿Le corresponde a esta socia un ítem con este destino/sedes? */
function corresponde(item, alumna) {
  const destino = item.destino || 'todos';
  if (destino === 'todos') return true;
  if (!alumna) return false;
  if (destino === 'mora') return alumna.enMora;
  if (destino === 'sede') return parsearSedes(item.sedes).includes(alumna.sede);
  return false;
}

module.exports = {
  DESTINOS,
  TZ,
  normalizarSede,
  parsearSedes,
  mesActualAR,
  alumnasDestino,
  enviarPush,
  datosAlumna,
  corresponde,
};
