import pool from '../config/db.js';

/* Allow only users with the market data feature enabled (users.ismarketdataallowed) */
const requireMarketData = async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      'SELECT ismarketdataallowed FROM users WHERE id = $1',
      [req.user.id]
    );

    if (!rows[0]?.ismarketdataallowed) {
      return res.status(403).json({
        success: false,
        message: 'Market charts are not enabled for this account',
      });
    }

    next();
  } catch (error) {
    console.error('Market Data Check Error:', error);
    return res.status(500).json({ success: false, message: 'Failed to verify access' });
  }
};

export default requireMarketData;
