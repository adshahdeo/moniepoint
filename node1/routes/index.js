const express = require('express');
const router = express.Router();
const KVStore = require('../models/assessment');

const store = new KVStore();

router.get('/health', (req, res) => {
  res.json({ status: 'healthy', port: process.env.PORT});
});

router.put('/put', async (req, res, next) => {
  const q = req.query;
  const {key, value} = q;
  await store.put(key, value);
  res.json({
    title: 'put',
    key: key,
    value: value,
    success: true
  });
});

router.get('/read', async (req, res, next) => {
  const q = req.query;
  const key = q.key;
  const val = await store.get(key);
  res.json({ title: 'read' , value: val});
});

router.get('/readrange', async (req, res, next) => {
  const q = req.query;
  const range = await store.readRange(q.start, q.end);
  res.json({ title: 'readrange', value: range});
});

router.post('/batchput', async (req, res, next) => {
  try {
    await store.batchPut(req.body);
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ error: 'Invalid JSON' });
  }
});

router.delete('/delete', async (req, res, next) => {
  const q = req.query;
  await store.delete(q.key);
  res.json({ title: 'delete', deleted: true });
});

module.exports = router;
