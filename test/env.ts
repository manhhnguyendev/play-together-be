process.env.NODE_ENV = 'test';
process.env.API_PREFIX = 'api/v2';
process.env.APP_TIMEZONE = 'Asia/Ho_Chi_Minh';
process.env.CORS_ORIGINS = '*';
process.env.DATABASE_DRIVER = 'pglite';
process.env.PGLITE_DIR = 'memory://';
process.env.AUTO_MIGRATE = 'true';
process.env.DB_LOGGING = 'false';
process.env.JOBS_ENABLED = 'false';
process.env.UPLOAD_DIR = '.data/test-uploads';
process.env.MAX_UPLOAD_MB = '1';
// Small on purpose so the byte ceiling is reachable inside a test without shipping fifty megabytes.
process.env.MAX_USER_STORE_MB = '2';
// Generous here: the functional specs share one throttle window, and the ceiling has its own suite.
process.env.UPLOADS_PER_MINUTE = '500';
process.env.JWT_ACCESS_SECRET = 'test-access-secret-test-access-secret-1234';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-test-refresh-secret-12';
process.env.JWT_ACCESS_TTL = '900';
process.env.JWT_REFRESH_TTL = '2592000';
process.env.BCRYPT_ROUNDS = '4';
process.env.THROTTLE_TTL = '60';
process.env.THROTTLE_LIMIT = '100000';
process.env.EXPOSE_OTP = 'true';
process.env.SEED_DEMO_DATA = 'false';
