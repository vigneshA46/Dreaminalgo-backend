import pkg from "pg";
const { Pool } = pkg;
import bcrypt from 'bcrypt'


const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: {
    rejectUnauthorized: false
  }
});

export const initDB = async () => {


  try {
    // Enable UUID extension
    await pool.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp";`);

    /* USERS */
   await pool.query(`
  CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    email VARCHAR(255) UNIQUE NOT NULL,
    passwordhash TEXT,
    fullname VARCHAR(255),
    role VARCHAR(50) DEFAULT 'user',
    mobile_number TEXT,
    isactive BOOLEAN DEFAULT false,
    tokens INTEGER DEFAULT 0,
    auth_provider VARCHAR(20) NOT NULL DEFAULT 'local',
    remarks TEXT,
    status TEXT,
    iscustomexit BOOLEAN NOT NULL DEFAULT false,
    createdat TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updatedat TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
`);


    /* REFRESH TOKEN */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS refreshtoken (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        userid UUID REFERENCES users(id) ON DELETE CASCADE,
        tokenhash TEXT NOT NULL,
        expiresat TIMESTAMP NOT NULL,
        revokedat TIMESTAMP,
        createdat TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    /* ADMINS */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS admins (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        admincode VARCHAR(50) UNIQUE NOT NULL,
        name VARCHAR(255),
        email VARCHAR(255) UNIQUE NOT NULL,
        passwordhash TEXT NOT NULL,
        role VARCHAR(50),
        isactive BOOLEAN DEFAULT true,
        lastlogin TIMESTAMP,
        createdby UUID REFERENCES admins(id),
        createdat TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updatedat TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    /* ADMIN REFRESH TOKEN */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS adminrefreshtoken (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        adminid UUID REFERENCES admins(id) ON DELETE CASCADE,
        tokenhash TEXT NOT NULL,
        expiresat TIMESTAMP NOT NULL,
        createdat TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await pool.query(`
  CREATE TABLE IF NOT EXISTS email_verifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    expires_at TIMESTAMP NOT NULL,
    verified_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS broker_accounts (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,

  broker_name VARCHAR(50) NOT NULL,
  client_id VARCHAR(100) ,

  credentials JSONB NOT NULL,

  status VARCHAR(20) DEFAULT 'connected',
  token_expires_at TIMESTAMP,
  last_sync TIMESTAMP,

  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  UNIQUE(user_id, broker_name, client_id)
  );
  `)

  await pool.query(`
  CREATE TABLE IF NOT EXISTS strategies (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

      name VARCHAR(255) NOT NULL,
      description TEXT,

      created_by UUID REFERENCES users(id),
      is_admin_strategy BOOLEAN DEFAULT false,

      state_id TEXT,

      capital_required NUMERIC,

      tokens_required INTEGER DEFAULT 1,

      reducetokenonmultiplies BOOLEAN DEFAULT TRUE,

      reductionmultiplier INTEGER DEFAULT 1
        CHECK (reductionmultiplier >= 1),

      status VARCHAR(20) DEFAULT 'pending',
      -- pending / approved / rejected / active / disabled

      category TEXT DEFAULT 'others',

      is_paid BOOLEAN DEFAULT false,

      starting_time TIME,
      ending_time TIME,

      is_user_feature BOOLEAN DEFAULT FALSE,
      users UUID[] DEFAULT '{}',

      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
`);


  
await pool.query(`
  CREATE TABLE IF NOT EXISTS saved_strategies (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,

    strategy_id UUID REFERENCES strategies(id) ON DELETE SET NULL,

    name VARCHAR(255) NOT NULL,
    description TEXT,

    is_admin_strategy BOOLEAN DEFAULT false,

    state_id TEXT,

    capital_required NUMERIC,

    tokens_required INTEGER DEFAULT 1,

    reducetokenonmultiplies BOOLEAN DEFAULT TRUE,

    reductionmultiplier INTEGER DEFAULT 1
      CHECK (reductionmultiplier >= 1),

    status VARCHAR(20) DEFAULT 'active',

    category TEXT DEFAULT 'others',

    is_paid BOOLEAN DEFAULT false,

    starting_time TIME,
    ending_time TIME,

    is_user_feature BOOLEAN DEFAULT FALSE,

    users UUID[] DEFAULT '{}',

    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT unique_user_saved_strategy
      UNIQUE (user_id, strategy_id)
  );
`);





      await pool.query(`
        CREATE TABLE IF NOT EXISTS strategy_subscriptions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  strategy_id UUID REFERENCES strategies(id) ON DELETE CASCADE,

  status VARCHAR(20) DEFAULT 'active',
  -- active / expired / cancelled

  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMP
  );  
        `)

        
    await pool.query(`
  CREATE TABLE IF NOT EXISTS paper_trades (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  run_id UUID,
  strategy_id UUID,
  timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  event_type VARCHAR(20),   -- ENTRY / EXIT
  leg_name VARCHAR(100),
  token BIGINT,
  symbol VARCHAR(50),
  side VARCHAR(10),         -- BUY / SELL
  lots INTEGER,
  quantity INTEGER,
  price NUMERIC,
  trade_id UUID,            -- 🔥 links entry & exit
  reason TEXT,
  deployed_by UUID,
  pnl TEXT,
  cum_pnl TEXT,
  createdat TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
`);

      await pool.query(`
  CREATE TABLE IF NOT EXISTS paper_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    run_id UUID,

    timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

    strategy_id UUID,
    leg_name VARCHAR(100),

    token BIGINT,
    symbol VARCHAR(50),

    action VARCHAR(100),
    price NUMERIC,

    log_type VARCHAR(50),
    remark TEXT,

    createdat TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
`);

        await pool.query(`
CREATE TABLE IF NOT EXISTS trader_signal (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    creator_name TEXT NOT NULL,
    index_id TEXT NOT NULL,
    description TEXT,
    index_name TEXT NOT NULL,
    config_json JSONB NOT NULL,
    isapproved BOOLEAN DEFAULT false,
    status TEXT DEFAULT 'inactive',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
`);



await pool.query(`
  CREATE TABLE IF NOT EXISTS instruments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    index_name VARCHAR(100) NOT NULL,
    segment VARCHAR(10) NOT NULL,
    dhan VARCHAR(50),
    smartapi VARCHAR(50),
    kite VARCHAR(50),
    aliceblue VARCHAR(50),
    zebu VARCHAR(50),
    flattrade VARCHAR(50)
  );
`); 

await pool.query(`
  CREATE TABLE IF NOT EXISTS create_strategy (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID,
    index_id VARCHAR(30),
    startergy_name VARCHAR(30), 
    description TEXT,
    entry_settings JSONB,
    config_json JSONB,
    status VARCHAR(20),
    created_by VARCHAR(20),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
`);

await pool.query(`
      CREATE TABLE IF NOT EXISTS trade_legs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        startergy_id TEXT,
        leg VARCHAR(2) CHECK (leg IN ('CE','PE')) NOT NULL,
        symbol TEXT NOT NULL,
        strike_price NUMERIC NOT NULL,
        token TEXT,
        date DATE NOT NULL,
        pnl NUMERIC DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await pool.query(`
      ALTER TABLE trade_legs
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    `);

    
  await pool.query(
    `CREATE TABLE IF NOT EXISTS deployments (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  strategy_id UUID NOT NULL,

  type VARCHAR(20) NOT NULL, -- paper | dhan | angelone

  broker_account_id UUID NULL REFERENCES broker_accounts(id) ON DELETE SET NULL,

  status VARCHAR(20) DEFAULT 'ACTIVE', -- ACTIVE | STOPPED | FAILED

  multiplier INTEGER NOT NULL,

  auto_deploy BOOLEAN DEFAULT true,

  deployed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);`
  )

  await pool.query(`
CREATE TABLE IF NOT EXISTS real_trades (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    user_id BIGINT NOT NULL,
    strategy_id BIGINT NOT NULL,
    broker_id BIGINT NOT NULL,

    order_id VARCHAR(100),

    event_type VARCHAR(10) NOT NULL,
    leg_name VARCHAR(10),
    symbol VARCHAR(50) NOT NULL,

    side VARCHAR(10) NOT NULL,
    order_type VARCHAR(10),
    product_type VARCHAR(20),
    exchange VARCHAR(10),

    lot INTEGER,
    quantity INTEGER NOT NULL,
    filled_quantity INTEGER DEFAULT 0,

    price NUMERIC(10, 2),
    average_price NUMERIC(10, 2),

    status VARCHAR(15) NOT NULL,

    reason TEXT,

    timestamp TIMESTAMP NOT NULL,
    executed_at TIMESTAMP,

    pnl NUMERIC(12, 2) DEFAULT 0,
    cum_pnl NUMERIC(12, 2) DEFAULT 0,

    raw_response JSONB,

    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
`);


await pool.query(`
CREATE TABLE IF NOT EXISTS real_trade_groups (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

  user_id TEXT,
  strategy_id TEXT,
  broker_id TEXT,

  trade_id UUID,              -- 🔥 links ENTRY & EXIT

  trade_date DATE,
  timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  event_type VARCHAR(20),     -- ENTRY / EXIT
  leg_name VARCHAR(100),

  symbol VARCHAR(50),
  side VARCHAR(10),           -- BUY / SELL

  quantity INTEGER,
  price NUMERIC,

  reason TEXT,

  pnl NUMERIC(12,2),
  cum_pnl NUMERIC(12,2),

  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
`);

await pool.query(`
  CREATE TABLE IF NOT EXISTS coupons (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  code VARCHAR(50) UNIQUE NOT NULL,
  free_tokens INTEGER NOT NULL,
  max_uses INTEGER DEFAULT 1, -- total allowed uses
  used_count INTEGER DEFAULT 0,
  is_active BOOLEAN DEFAULT true,
  expires_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
  `)

  await pool.query(`
    CREATE TABLE IF NOT EXISTS coupon_redemptions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  coupon_id UUID REFERENCES coupons(id) ON DELETE CASCADE,
  redeemed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, coupon_id) -- prevents reuse by same user
);
    `)


     await pool.query(`
      CREATE TABLE IF NOT EXISTS tutorials (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    `)

      await pool.query(
        `
       CREATE TABLE IF NOT EXISTS deployment_configs (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

  user_id UUID,
  strategy_id UUID,
  broker_account_id UUID,

  type VARCHAR(20),
  multiplier INTEGER,

  auto_deploy BOOLEAN DEFAULT true,

  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
); 
        `
      )
      await pool.query(
        `
        CREATE TABLE IF NOT EXISTS notifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    title TEXT NOT NULL,
    message TEXT NOT NULL,

    type VARCHAR(50) DEFAULT 'info', 
    -- info, success, warning, error, announcement

    created_by UUID, 
    -- admin id (optional FK)

    created_at TIMESTAMP DEFAULT NOW(),
    starts_at TIMESTAMP DEFAULT NOW(),
    expires_at TIMESTAMP, -- for your "valid 1 week" logic

    is_active BOOLEAN DEFAULT TRUE,

    -- Optional future-proof fields
    target_type VARCHAR(50) DEFAULT 'all',
    -- all / specific_users / premium / etc.

    metadata JSONB DEFAULT '{}' 
    -- for links, buttons, extra data
);
        `
      )

      await pool.query(`
        CREATE TABLE IF NOT EXISTS stock_option_strategy_selection (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    trade_date DATE NOT NULL,

    symbol VARCHAR(50) NOT NULL,

    prev_close NUMERIC(15,2),
    iep NUMERIC(15,2),
    chng NUMERIC(15,2),
    pct_chng NUMERIC(10,2),

    final_price NUMERIC(15,2),
    final_quantity BIGINT,

    value_cr NUMERIC(15,2),
    ffm_cap_cr NUMERIC(20,2),

    status VARCHAR(20) DEFAULT 'APPROVED',

    created_at TIMESTAMP DEFAULT NOW(),

    UNIQUE(trade_date, symbol)
  );
        `)

    await pool.query(`
        CREATE TABLE IF NOT EXISTS tokenlogs (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        previous_tokens INTEGER NOT NULL,
        updated_tokens INTEGER NOT NULL,
        notes TEXT,
        createdat TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
      `)

      await pool.query(`
        CREATE TABLE IF NOT EXISTS  expenses_income (
      id SERIAL PRIMARY KEY,
    date DATE NOT NULL DEFAULT CURRENT_DATE,
    type VARCHAR(20) NOT NULL CHECK (type IN ('expense', 'income')),
    amount NUMERIC(12, 2) NOT NULL,
    notes TEXT
    ); `
    )
    
    await pool.query(`
  CREATE TABLE IF NOT EXISTS exit_monitors (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id UUID NOT NULL
      REFERENCES users(id)
      ON DELETE CASCADE,

    broker_account_id UUID NOT NULL
      REFERENCES broker_accounts(id)
      ON DELETE CASCADE,

    symbol TEXT NOT NULL,
    security_id TEXT,

    index_name TEXT,
    index_security_id TEXT,

    option_type TEXT
      CHECK (option_type IN ('CE', 'PE')),

    strike TEXT,

    quantity INTEGER NOT NULL
      CHECK (quantity > 0),

    -- indicator exit (can be switched off; then these three are NULL)
    indicator_enabled BOOLEAN NOT NULL DEFAULT true,

    timeframe INTEGER
      CHECK (timeframe > 0),

    indicator TEXT
      CHECK (indicator IN ('EMA9', 'EMA20', 'PARABOLIC_SAR', 'HALFTREND')),

    indicator_period INTEGER,

    tracking_source TEXT
      CHECK (tracking_source IN ('INDEX', 'OPTION')),

    -- price exit: one of NONE / FIXED (target and/or SL) / TRAILING
    price_exit_type TEXT NOT NULL DEFAULT 'NONE'
      CHECK (price_exit_type IN ('NONE', 'FIXED', 'TRAILING')),

    price_source TEXT
      CHECK (price_source IN ('INDEX', 'OPTION')),

    target_price NUMERIC(12, 2),

    sl_price NUMERIC(12, 2),

    trailing_start NUMERIC(12, 2),

    trailing_points NUMERIC(12, 2),

    current_sl NUMERIC(12, 2),

    exit_reason TEXT
      CHECK (exit_reason IN ('INDICATOR', 'TARGET', 'STOP_LOSS', 'TRAILING_SL')),

    entry_price NUMERIC(12, 2),

    entry_trade_id UUID,

    exit_trade_id UUID,

    status TEXT NOT NULL DEFAULT 'ACTIVE'
      CHECK (
        status IN (
          'ACTIVE',
          'EXITED',
          'STOPPED',
          'FAILED'
        )
      ),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    exited_at TIMESTAMPTZ,

    CONSTRAINT exit_monitors_has_exit_check
      CHECK (indicator_enabled OR price_exit_type <> 'NONE'),

    CONSTRAINT exit_monitors_indicator_fields_check
      CHECK (
        NOT indicator_enabled
        OR (indicator IS NOT NULL AND timeframe IS NOT NULL AND tracking_source IS NOT NULL)
      ),

    CONSTRAINT exit_monitors_price_fields_check
      CHECK (price_exit_type = 'NONE' OR price_source IS NOT NULL)
  );
`);


await pool.query(`
  CREATE TABLE IF NOT EXISTS exit_monitor_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    exit_monitor_id UUID NOT NULL
      REFERENCES exit_monitors(id)
      ON DELETE CASCADE,

    event_type TEXT NOT NULL
      CHECK (
        event_type IN (
          'STARTED',
          'CANDLE',
          'SIGNAL',
          'EXIT',
          'ERROR'
        )
      ),

    candle_time TIMESTAMPTZ,

    indicator_value NUMERIC(12, 4),

    candle_close NUMERIC(12, 4),

    message TEXT,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`);



/* await pool.query(
  `ALTER TABLE strategies
ADD COLUMN ending_time TIME;`)  */
/* await pool.query(
  `
  ALTER TABLE deployment_configs
ADD CONSTRAINT unique_deployment_config
UNIQUE (user_id, strategy_id, broker_account_id, type);
  `
) */


    /* BACKTEST: strategies that have a backtest engine (rows seeded from backtest.registry.js) */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS backtest_strategies (
        key VARCHAR(100) PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    /* BACKTEST: which user may backtest which strategy */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS backtest_strategy_access (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        strategy_key VARCHAR(100) NOT NULL REFERENCES backtest_strategies(key) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        granted_by UUID REFERENCES admins(id) ON DELETE SET NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (strategy_key, user_id)
      );
    `);

    /* BACKTEST: every user run (usage / audit) */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS backtest_runs (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id UUID REFERENCES users(id) ON DELETE CASCADE,
        strategy_key VARCHAR(100) NOT NULL,
        run_date DATE NOT NULL,
        status VARCHAR(20) NOT NULL,
        net_pnl NUMERIC,
        trades INTEGER,
        error TEXT,
        duration_sec NUMERIC,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    /* BACKTEST: per user + strategy rights. A row = may run; can_read / can_write are independent extras */
    await pool.query(`
      ALTER TABLE backtest_strategy_access
        ADD COLUMN IF NOT EXISTS can_run BOOLEAN NOT NULL DEFAULT true,
        ADD COLUMN IF NOT EXISTS can_read BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS can_write BOOLEAN NOT NULL DEFAULT false;
    `);

    /* BACKTEST: may use the Cloudflare copy of the market data ("Use Cloudflare data" switch) instead of the platform Dhan login */
    await pool.query(`
      ALTER TABLE backtest_strategy_access
        ADD COLUMN IF NOT EXISTS can_cloudflare BOOLEAN NOT NULL DEFAULT false;
    `);

    /* BACKTEST: saved results. One version per strategy + day (a new save replaces the old one).
       Same idea as trade_legs / paper_trades. Times are IST wall-clock. */
    await pool.query(`
      CREATE TABLE IF NOT EXISTS backtest_trade_legs (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        strategy_key VARCHAR(100) NOT NULL REFERENCES backtest_strategies(key) ON DELETE CASCADE,
        trade_date DATE NOT NULL,
        leg VARCHAR(2) NOT NULL CHECK (leg IN ('CE','PE')),
        strikes JSONB NOT NULL DEFAULT '[]',
        trades INTEGER NOT NULL DEFAULT 0,
        wins INTEGER NOT NULL DEFAULT 0,
        pnl NUMERIC NOT NULL DEFAULT 0,
        leg_data JSONB,
        day_meta JSONB,
        settings JSONB,
        run_id UUID,
        saved_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (strategy_key, trade_date, leg)
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS backtest_trades (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        strategy_key VARCHAR(100) NOT NULL REFERENCES backtest_strategies(key) ON DELETE CASCADE,
        trade_date DATE NOT NULL,
        run_id UUID,
        trade_id UUID,
        timestamp TIMESTAMP,
        event_type VARCHAR(20),
        leg_name VARCHAR(10),
        symbol VARCHAR(60),
        side VARCHAR(10),
        lots INTEGER,
        quantity INTEGER,
        price NUMERIC,
        reason TEXT,
        pnl NUMERIC,
        cum_pnl NUMERIC,
        details JSONB,
        saved_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);
    /* the configs of the run (timeframe, strike, SL, MTM ... + the strategy's other parameters) */
    await pool.query(`ALTER TABLE backtest_trade_legs ADD COLUMN IF NOT EXISTS configs JSONB;`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_backtest_trades_day ON backtest_trades (strategy_key, trade_date);`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_backtest_trades_trade ON backtest_trades (trade_id);`);

    console.log("✅ Database connected & tables verified");
  } catch (error) {
    console.error("❌ Database initialization failed", error);
    process.exit(1);
  }
};

export default pool;
 