// scripts/extenderAgenda.js
//
// Extiende automáticamente la agenda de clases fijas (recurrentes) para que
// siempre esté programada hasta el 31/12 del AÑO SIGUIENTE.
//
// Cómo funciona:
//  - Para cada alumna/o ACTIVA/O toma su horario fijo actual: los
//    días/horas/sedes de sus clases normales (no recuperación ni prueba)
//    en las últimas 4 semanas de su agenda.
//  - Repite ese horario semana a semana desde su última clase hasta el
//    horizonte, sin duplicar clases que ya existan.
//  - Solo extiende a quien tiene clases desde hace 30 días o más adelante (así
//    no "revive" la agenda de alguien que dejó de venir).
//
// Corre al iniciar el servidor y todos los días a las 03:00 (hora Argentina).
// Es idempotente: correrlo varias veces no genera duplicados.

const cron = require('node-cron');
const pool = require('../db');

/** Último día programable: 31/12 del año siguiente (ej. hoy 2026 → 2027-12-31). */
function fechaHorizonte(hoy = new Date()) {
  return `${hoy.getFullYear() + 1}-12-31`;
}

async function extenderAgenda() {
  const hasta = fechaHorizonte();
  try {
    const { rowCount } = await pool.query(
      `
      WITH regulares AS (
        SELECT c.alumno_id, c.fecha, c.hora, c.sede
        FROM clases c
        JOIN alumnos a ON a.id = c.alumno_id
        WHERE c.alumno_id IS NOT NULL
          AND COALESCE(c.tipo, 'normal') NOT IN ('recuperacion', 'prueba')
          -- ignora fechas absurdas para que una fila inválida no frene el proceso
          AND c.fecha BETWEEN DATE '2000-01-01' AND DATE '2100-12-31'
          AND COALESCE(a.activo::text, 'true') NOT IN ('false', 'f', '0')
      ),
      ultima AS (
        SELECT alumno_id, MAX(fecha) AS max_f
        FROM regulares
        GROUP BY alumno_id
      ),
      patrones AS (
        -- horario fijo actual = lo que tiene en sus últimas 4 semanas
        SELECT r.alumno_id,
               EXTRACT(ISODOW FROM r.fecha)::int AS dow,
               r.hora,
               r.sede,
               MAX(r.fecha) AS ultima_fecha
        FROM regulares r
        JOIN ultima u ON u.alumno_id = r.alumno_id
        WHERE r.fecha > u.max_f - INTERVAL '28 days'
          AND u.max_f >= CURRENT_DATE - INTERVAL '30 days'
        GROUP BY r.alumno_id, dow, r.hora, r.sede
      ),
      nuevas AS (
        SELECT p.alumno_id, d::date AS fecha, p.hora, p.sede
        FROM patrones p
        CROSS JOIN LATERAL generate_series(
          p.ultima_fecha + 7,
          $1::date,
          INTERVAL '7 days'
        ) AS d
      )
      INSERT INTO clases (alumno_id, fecha, hora, sede)
      SELECT n.alumno_id, n.fecha, n.hora, n.sede
      FROM nuevas n
      WHERE NOT EXISTS (
        SELECT 1 FROM clases c
        WHERE c.alumno_id = n.alumno_id
          AND c.fecha = n.fecha
          AND c.hora = n.hora
          AND c.sede = n.sede
      )
      `,
      [hasta]
    );
    console.log(`📅 extenderAgenda: ${rowCount} clases nuevas creadas (horizonte ${hasta}).`);
    return rowCount;
  } catch (err) {
    console.error('Error en extenderAgenda:', err);
    return 0;
  }
}

function iniciarExtensionAgenda() {
  // Una pasada al arrancar (con un pequeño margen para que termine la
  // migración automática de index.js) y luego todos los días.
  setTimeout(extenderAgenda, 30 * 1000);
  cron.schedule('0 3 * * *', extenderAgenda, {
    timezone: 'America/Argentina/Buenos_Aires',
  });
  console.log('⏰ Job de extensión automática de agenda iniciado (03:00 ART).');
}

module.exports = { iniciarExtensionAgenda, extenderAgenda, fechaHorizonte };
