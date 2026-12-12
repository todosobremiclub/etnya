
const express = require('express');
const router = express.Router();
const pool = require('../db');
const { asegurarSnapshotMes } = require('./reportesRoutes'); // Importamos la función para congelar esperado

// ===== Validaciones =====
function montoValido(m) {
  const n = Number(m);
  return Number.isFinite(n) && n > 0 && n < 100000000;
}
// 'YYYY-MM' (o 'YYYY-MM-DD'), entre 2000 y dos años hacia adelante
function mesValido(m) {
  const t = String(m || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])(-\d{2})?$/.test(t)) return false;
  const y = parseInt(t.slice(0, 4), 10);
  return y >= 2000 && y <= new Date().getFullYear() + 2;
}

// Registrar pago
router.post('/', async (req, res) => {
  const { alumno_id, mes_pagado, monto, cuenta } = req.body;
  const fecha_pago = new Date();

  if (!alumno_id || !mes_pagado || !monto || !cuenta) {
    return res.status(400).json({ error: 'Faltan datos obligatorios.' });
  }
  if (!(parseInt(alumno_id, 10) > 0) || !mesValido(mes_pagado) || !montoValido(monto) || String(cuenta).length > 80) {
    return res.status(400).json({ error: 'Datos inválidos: revisá el mes (AAAA-MM) y el monto.' });
  }

  try {
    // Evitar duplicados alumno+mes
    const existe = await pool.query(
      `SELECT 1 FROM pagos WHERE alumno_id = $1 AND mes_pagado = $2`,
      [alumno_id, mes_pagado]
    );
    if (existe.rows.length > 0) {
      return res.status(409).json({ error: 'Ya existe un pago para ese mes.' });
    }

    // Leer datos del alumno para snapshot
    const rAlumno = await pool.query(
      `SELECT numero_alumno, nombre, apellido, sede, tipo_clase
         FROM alumnos
        WHERE id = $1`,
      [alumno_id]
    );
    if (rAlumno.rows.length === 0) {
      return res.status(400).json({ error: 'Alumno inexistente.' });
    }
    const { numero_alumno, nombre, apellido, sede, tipo_clase } = rAlumno.rows[0];

    // Insert con snapshot
    await pool.query(
      `INSERT INTO pagos (
         alumno_id,
         alumno_numero, alumno_nombre, alumno_apellido, alumno_sede, alumno_modalidad,
         mes_pagado, monto, cuenta, fecha_pago
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        alumno_id,
        numero_alumno, nombre, apellido, sede, tipo_clase,
        mes_pagado, monto, cuenta, fecha_pago
      ]
    );

    // ✅ Congelar esperado del mes si no existe
    try {
      const mes = String(mes_pagado).slice(0, 7); // Normaliza a 'YYYY-MM'
      await asegurarSnapshotMes(mes);
      console.log(`Snapshot de esperado creado para el mes ${mes}`);
    } catch (e) {
      console.error('Error al congelar esperado del mes:', e);
    }

    res.status(200).json({ message: 'Pago registrado correctamente.' });
  } catch (error) {
    console.error('Error al guardar pago:', error);
    res.status(500).json({ error: 'Error al guardar el pago.' });
  }
});

// Obtener todos los pagos
router.get('/', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM pagos ORDER BY fecha_pago DESC`
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error al obtener pagos:', error);
    res.status(500).json({ error: 'Error al obtener pagos' });
  }
});

// Eliminar un pago por ID
router.delete('/:id', async (req, res) => {
  const { id } = req.params;

  try {
    await pool.query('DELETE FROM pagos WHERE id = $1', [id]);
    res.sendStatus(200);
  } catch (error) {
    console.error('Error al eliminar pago:', error);
    res.status(500).json({ error: 'Error al eliminar el pago.' });
  }
});

// ===== Pagos de clases de prueba (con sede) =====
async function ensureTablaPagosPrueba() {
  // crea tabla si no existe
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pagos_prueba (
      id SERIAL PRIMARY KEY,
      comentario TEXT,
      monto NUMERIC NOT NULL,
      cuenta TEXT NOT NULL,
      sede TEXT NOT NULL DEFAULT 'General',
      fecha_pago TIMESTAMP NOT NULL DEFAULT NOW()
    );
  `);
  // por si la tabla ya existía sin la columna 'sede'
  await pool.query(`ALTER TABLE pagos_prueba ADD COLUMN IF NOT EXISTS sede TEXT NOT NULL DEFAULT 'General';`);
}

// POST /pagos/prueba
router.post('/prueba', async (req, res) => {
  const { comentario, monto, cuenta, sede } = req.body || {};
  if (!monto || !cuenta || !sede) {
    return res.status(400).json({ error: 'Faltan datos: monto, cuenta y sede son obligatorios.' });
  }
  if (!montoValido(monto) || String(cuenta).length > 80 || String(sede).length > 60 || String(comentario || '').length > 500) {
    return res.status(400).json({ error: 'Datos inválidos: revisá el monto.' });
  }
  try {
    await ensureTablaPagosPrueba();
    await pool.query(
      `INSERT INTO pagos_prueba (comentario, monto, cuenta, sede) VALUES ($1, $2, $3, $4)`,
      [comentario || null, monto, cuenta, sede]
    );
    res.status(200).json({ message: 'Pago de prueba registrado.' });
  } catch (e) {
    console.error('Error al guardar pago de prueba:', e);
    res.status(500).json({ error: 'Error al guardar pago de prueba.' });
  }
});

// GET /pagos/prueba
router.get('/prueba', async (_req, res) => {
  try {
    await ensureTablaPagosPrueba();
    const r = await pool.query(`SELECT * FROM pagos_prueba ORDER BY fecha_pago DESC`);
    res.json(r.rows);
  } catch (e) {
    console.error('Error al obtener pagos de prueba:', e);
    res.status(500).json({ error: 'Error al obtener pagos de prueba' });
  }
});

// DELETE /pagos/prueba/:id
router.delete('/prueba/:id', async (req, res) => {
  const { id } = req.params || {};
  try {
    await pool.query(`DELETE FROM pagos_prueba WHERE id = $1`, [id]);
    res.sendStatus(200);
  } catch (e) {
    console.error('Error al eliminar pago de prueba:', e);
    res.status(500).json({ error: 'Error al eliminar pago de prueba.' });
  }
});




module.exports = router;

