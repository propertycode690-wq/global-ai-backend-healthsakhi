import express from 'express';
import { getHealthCards } from '../services/healthCardsService.js';

export const healthCardsRouter = express.Router();

/**
 * GET /api/health-cards?category=parenting
 * Public: question-and-answer cards from approved documents only.
 * A category without cards returns an empty list.
 */
healthCardsRouter.get('/', async (req, res) => {
  const category = String(req.query.category || '').trim().toLowerCase();
  if (!category) {
    return res.status(400).json({ success: false, error: 'category is required.' });
  }
  try {
    return res.json({ success: true, category, ...(await getHealthCards(category)) });
  } catch (error) {
    console.error('[Health Cards] Load failed:', error.message);
    return res.status(500).json({ success: false, error: 'Question cards could not be loaded.' });
  }
});
