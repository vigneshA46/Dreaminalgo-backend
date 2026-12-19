import pool from '../config/db.js';

/* Allow only users with the forex feature enabled (users.isforexallowed) */
const requireForex = async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT isforexallowed FROM users WHERE id = $1', [req.user.id]);

    if (!rows[0]?.isforexallowed) {
      return res.status(403).json({ success: false, message: 'Forex data is not enabled for this account' });
    }

    next();
  } catch (error) {
    console.error('Forex Access Check Error:', error);
    return res.status(500).json({ success: false, message: 'Failed to verify access' });
  }
};

export default requireForex;
