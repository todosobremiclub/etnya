// scripts/notificacionesProgramadas.js
//
// Envía las notificaciones programadas desde el panel:
//   - 'unica'   → un día y hora puntual (se envía una vez y queda inactiva)
//   - 'mensual' → todos los meses el mismo día y hora (ej. día 11 a las
//                 10:00 para avisar a quienes tienen falta de pago).
//                 Si el mes no tiene ese día (ej. 31 en febrero), sale el
//                 último día del mes.
//
// Revisa cada 5 minutos (hora Argentina). Si el servidor estaba dormido
// (Render gratis) a la hora programada, la envía apenas se despierta,
// dentro del mismo mes. Nunca se envía dos veces la misma.

const cron = require('node-cron');
const pool = require('../db');
const { enviarPush, TZ } = require('../utils/notificar');

/** Fecha/hora actual en Argentina: { y, m, d, hhmm: 'HH:MM', mes: 'YYYY-MM' } */
function ahoraAR(date = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(date).map(x => [x.type, x.value])
  );
  return {
    y: +p.year, m: +p.month, d: +p.day,
    hhmm: `${p.hour}:${p.minute}`,
    mes: `${p.year}-${p.month}`,
  };
}

/** Día efectivo del mes (si pidió 31 y el mes tiene 30, es el 30). */
function diaEfectivo(diaMes, y, m) {
  const diasDelMes = new Date(y, m, 0).getDate();
  return Math.min(diaMes, diasDelMes);
}

/** ¿Ya pasó, en el mes actual, el momento de una programada mensual? */
function yaPasoEsteMes(diaMes, hora, now = ahoraAR()) {
  const dia = diaEfectivo(diaMes, now.y, now.m);
  const hhmm = String(hora).slice(0, 5);
  return now.d > dia || (now.d === dia && now.hhmm >= hhmm);
}

/** Guarda en el historial (lo que ve la socia en la app) y manda el push. */
async function enviar(p) {
  await pool.query(
    `INSERT INTO notificaciones (titulo, mensaje, destino, sedes)
     VALUES ($1, $2, $3, $4)`,
    [p.titulo, p.mensaje, p.destino, p.sedes]
  );
  return enviarPush({
    titulo: p.titulo,
    cuerpo: p.mensaje,
    destino: p.destino,
    sedes: p.sedes || [],
    data: { tipo: 'notificacion' },
  });
}

async function revisarProgramadas() {
  try {
    const now = ahoraAR();

    // 1) Únicas vencidas y no enviadas. El UPDATE ... RETURNING las
    //    "reserva" para que no se manden dos veces.
    const { rows: unicas } = await pool.query(
      `UPDATE notificaciones_programadas
          SET activa = false, enviada_en = NOW()
        WHERE tipo = 'unica' AND activa = true AND enviada_en IS NULL
          AND fecha_hora <= NOW()
        RETURNING *`
    );
    for (const p of unicas) {
      console.log(`📨 Programada única #${p.id} "${p.titulo}"`);
      await enviar(p);
    }

    // 2) Mensuales cuyo momento de este mes ya llegó y que todavía no
    //    salieron este mes.
    const { rows: mensuales } = await pool.query(
      `SELECT * FROM notificaciones_programadas
        WHERE tipo = 'mensual' AND activa = true
          AND (ultimo_mes IS NULL OR ultimo_mes <> $1)`,
      [now.mes]
    );
    for (const p of mensuales) {
      if (!yaPasoEsteMes(p.dia_mes, p.hora, now)) continue;
      const { rowCount } = await pool.query(
        `UPDATE notificaciones_programadas
            SET ultimo_mes = $2, enviada_en = NOW()
          WHERE id = $1 AND (ultimo_mes IS NULL OR ultimo_mes <> $2)`,
        [p.id, now.mes]
      );
      if (!rowCount) continue; // ya la mandó otra pasada
      console.log(`📨 Programada mensual #${p.id} "${p.titulo}" (${now.mes})`);
      await enviar(p);
    }
  } catch (err) {
    console.error('Error en revisarProgramadas:', err);
  }
}

function iniciarNotificacionesProgramadas() {
  setTimeout(revisarProgramadas, 45 * 1000); // al arrancar (tras la migración)
  cron.schedule('*/5 * * * *', revisarProgramadas);
  console.log('⏰ Job de notificaciones programadas iniciado (cada 5 min).');
}

module.exports = {
  iniciarNotificacionesProgramadas,
  revisarProgramadas,
  yaPasoEsteMes,
  ahoraAR,
  enviar,
};
