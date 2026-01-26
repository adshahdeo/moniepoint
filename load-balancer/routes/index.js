const express = require('express');
const router = express.Router();
const LoadBalancer = require('../models/LoadBalancer');

const lb = new LoadBalancer();

// PUT /put?key=foo&value=bar
router.put('/put', async (req, res, next) => {
  try {
    const result = await lb.writeToMaster('put', '/put', req.query);
    res.json({ title: 'put', ...req.query });
  } catch (error) {
    res.status(503).json({ error: error.message });
  }
});

// GET /read?key=foo
router.get('/read', async (req, res, next) => {
  try {
    const data = await lb.readFromReplica('/read', req.query);
    res.json({ title: 'read', value: data });
  } catch (error) {
    res.status(503).json({ error: error.message });
  }
});

// GET /readrange?start=aaa&end=zzz
router.get('/readrange', async (req, res, next) => {
  try {
    const data = await lb.readFromReplica('/readrange', req.query);
    res.json({ title: 'readrange', value: data });
  } catch (error) {
    res.status(503).json({ error: error.message });
  }
});

// POST /batchput
router.post('/batchput', async (req, res, next) => {
  try {
    await lb.writeToMaster('post', '/batchput', req.body);
    res.json({ success: true });
  } catch (error) {
    res.status(503).json({ error: error.message });
  }
});

// DELETE /delete?key=foo
router.delete('/delete', async (req, res, next) => {
  try {
    await lb.writeToMaster('delete', '/delete', req.query);
    res.json({ title: 'delete', deleted: true });
  } catch (error) {
    res.status(503).json({ error: error.message });
  }
});

module.exports = router;
