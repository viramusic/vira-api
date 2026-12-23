// Tests should not need a local .env or any real service credentials.
process.env.DATABASE_URL ??= "postgresql://vira:vira@localhost:5432/vira_test";
process.env.JAMENDO_CLIENT_ID ??= "test-jamendo-client";
process.env.LAVALINK_PASSWORD ??= "test-lavalink-password";
