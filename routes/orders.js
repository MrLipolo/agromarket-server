import { Router } from 'express';
import { pool } from '../db/pool.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { checkoutSchema } from '../validation/schemas.js';

const router = Router();
const adminOnly = [requireAuth, requireRole('admin')];

// Checkout is atomic. Lock rows in a stable order so simultaneous buyers cannot oversell stock.
router.post('/checkout', requireAuth, validate(checkoutSchema), async (req, res, next) => {
  const quantities = new Map();
  for (const item of req.body.items) {
    quantities.set(item.productId, (quantities.get(item.productId) || 0) + item.quantity);
  }
  const ids = [...quantities.keys()].sort((a, b) => a - b);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: products } = await client.query(
      'SELECT id, name, price, stock FROM products WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE', [ids]
    );
    if (products.length !== ids.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Товар не найден' });
    }
    const shortage = products.filter((product) => product.stock < quantities.get(product.id))
      .map((product) => ({ productId: product.id, name: product.name, available: product.stock }));
    if (shortage.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Недостаточно товара', details: shortage });
    }
    const total = products.reduce((sum, product) => sum + Number(product.price) * quantities.get(product.id), 0);
    const { rows: [order] } = await client.query(
      `INSERT INTO orders (buyer_id, address, total, name, email, quantity)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, status, total, address, created_at`,
      [req.user.id, req.body.address, total, 'Покупатель', `user-${req.user.id}@agromarket.local`,
        [...quantities.values()].reduce((sum, quantity) => sum + quantity, 0)]
    );
    for (const product of products) {
      const quantity = quantities.get(product.id);
      await client.query('INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1, $2, $3, $4)',
        [order.id, product.id, quantity, product.price]);
      await client.query('UPDATE products SET stock = stock - $1 WHERE id = $2', [quantity, product.id]);
    }
    await client.query('COMMIT');
    return res.status(201).json({ ...order, items: products.map((product) => ({
      productId: product.id, name: product.name, quantity: quantities.get(product.id), price: Number(product.price),
    })) });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return next(error);
  } finally {
    client.release();
  }
});

router.get('/my', requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT o.id, o.status, o.total, o.address, o.created_at,
              json_agg(json_build_object('productId', i.product_id, 'name', p.name,
                'quantity', i.quantity, 'price', i.price) ORDER BY p.name) AS items
         FROM orders o JOIN order_items i ON i.order_id = o.id JOIN products p ON p.id = i.product_id
        WHERE o.buyer_id = $1 GROUP BY o.id ORDER BY o.created_at DESC`, [req.user.id]
    );
    return res.json(rows);
  } catch (error) { return next(error); }
});

router.post('/:id/cancel', requireAuth, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [order] } = await client.query(
      "SELECT id, status FROM orders WHERE id = $1 AND buyer_id = $2 FOR UPDATE", [req.params.id, req.user.id]
    );
    if (!order) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Заказ не найден' }); }
    if (order.status !== 'new') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Заказ уже нельзя отменить' }); }
    const { rows: items } = await client.query('SELECT product_id, quantity FROM order_items WHERE order_id = $1 ORDER BY product_id FOR UPDATE', [order.id]);
    for (const item of items) await client.query('UPDATE products SET stock = stock + $1 WHERE id = $2', [item.quantity, item.product_id]);
    await client.query("UPDATE orders SET status = 'cancelled' WHERE id = $1", [order.id]);
    await client.query('COMMIT');
    return res.json({ id: order.id, status: 'cancelled' });
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); return next(error); }
  finally { client.release(); }
});

// GET /api/orders — только для ADMIN
router.get('/', adminOnly, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT o.*, p.name AS product_name
    FROM orders o
    LEFT JOIN products p ON p.id = o.product_id
    ORDER BY o.created_at DESC
  `);
  res.json(rows);
});

// POST /api/orders — доступен ВСЕМ (оставить заявку может любой покупатель)
router.post('/', async (req, res) => {
  const { product_id, name, email, phone, quantity, date, comment } = req.body || {};

  if (!name || !email || !quantity) {
    return res.status(400).json({ error: 'Поля name, email и quantity обязательны' });
  }
  if (Number(quantity) < 10) {
    return res.status(400).json({ error: 'Минимальный объём заказа — 10 кг' });
  }

  const { rows } = await pool.query(
    `INSERT INTO orders (product_id, name, email, phone, quantity, delivery_date, comment)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [product_id || null, name, email, phone || null, quantity, date || null, comment || null]
  );
  res.status(201).json(rows[0]);
});

// PATCH /api/orders/:id — только для ADMIN (смена статуса заявки)
router.patch('/:id', adminOnly, async (req, res) => {
  const { status } = req.body || {};
  if (!status) return res.status(400).json({ error: 'Поле status обязательно' });

  const { rows } = await pool.query(
    `UPDATE orders SET status = $1 WHERE id = $2 RETURNING *`,
    [status, req.params.id]
  );
  if (rows.length === 0) return res.status(404).json({ error: 'Заявка не найдена' });
  res.json(rows[0]);
});

export default router;
