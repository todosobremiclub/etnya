
const express = require('express');
const router = express.Router();
const pool = require('../db');

// Obtener cuentas
router.get('/', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM cuentas ORDER BY nombre');
    res.json(result.rows);
  } catch (e) {
    console.error('GET /cuentas', e.message);
    res.status(500).json({ error: 'Error al obtener cuentas' });
  }
});

// Agregar cuenta
router.post('/', async (req, res) => {
  const nombre = String(req.body?.nombre || '').trim();
  if (!nombre || nombre.length > 80) return res.status(400).json({ error: 'Nombre inválido' });
  try {
    await pool.query('INSERT INTO cuentas (nombre) VALUES ($1)', [nombre]);
    res.sendStatus(200);
  } catch (e) {
    console.error('POST /cuentas', e.message);
    res.status(500).json({ error: 'Error al agregar la cuenta' });
  }
});

// Eliminar cuenta
router.delete('/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'id inválido' });
  try {
    await pool.query('DELETE FROM cuentas WHERE id = $1', [id]);
    res.sendStatus(200);
  } catch (e) {
    console.error('DELETE /cuentas', e.message);
    res.status(500).json({ error: 'Error al eliminar la cuenta' });
  }
});

module.exports = router;
