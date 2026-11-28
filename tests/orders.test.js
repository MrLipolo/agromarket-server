import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import app from '../app.js';
import { pool } from '../db/pool.js';
import { getUserToken } from './helpers.js';

describe('Оформление заказа с резервированием остатков', () => {
  let product;
  let token;

  beforeEach(async () => {
    const result = await pool.query('SELECT id, name, price FROM products ORDER BY id LIMIT 1');
    product = result.rows[0];
    await pool.query('UPDATE products SET stock = 5 WHERE id = $1', [product.id]);
    token = await getUserToken();
  });

  it('создаёт заказ, считает цену по базе и списывает остаток', async () => {
    const response = await request(app).post('/api/orders/checkout').set('Authorization', `Bearer ${token}`)
      .send({ address: 'Алматы, улица Абая 10', items: [{ productId: product.id, quantity: 2, price: 1 }] });
    expect(response.status).toBe(201);
    expect(response.body.total).toBe(Number(product.price) * 2);
    expect((await pool.query('SELECT stock FROM products WHERE id = $1', [product.id])).rows[0].stock).toBe(3);
  });

  it('возвращает 409 и не меняет остаток при нехватке', async () => {
    const response = await request(app).post('/api/orders/checkout').set('Authorization', `Bearer ${token}`)
      .send({ address: 'Алматы, улица Абая 10', items: [{ productId: product.id, quantity: 6 }] });
    expect(response.status).toBe(409);
    expect(response.body.details[0].available).toBe(5);
    expect((await pool.query('SELECT stock FROM products WHERE id = $1', [product.id])).rows[0].stock).toBe(5);
  });

  it('не продаёт последнюю штуку двум покупателям одновременно', async () => {
    await pool.query('UPDATE products SET stock = 1 WHERE id = $1', [product.id]);
    const submit = () => request(app).post('/api/orders/checkout').set('Authorization', `Bearer ${token}`)
      .send({ address: 'Алматы, улица Абая 10', items: [{ productId: product.id, quantity: 1 }] });
    const responses = await Promise.all([submit(), submit()]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    expect((await pool.query('SELECT stock FROM products WHERE id = $1', [product.id])).rows[0].stock).toBe(0);
  });
});
