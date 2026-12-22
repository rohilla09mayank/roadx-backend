# Integration configuration checklist

| Integration | Environment keys | Current behavior |
|---|---|---|
| Supabase PostgreSQL | DATABASE_URL, DB_SSL | Standard pg driver; migrations via direct/session connection |
| Google Maps | GOOGLE_MAPS_API_KEY, GOOGLE_MAPS_MAP_ID | Placeholder; Haversine fallback is not navigation |
| Google OAuth | GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET | Explicit 501 until ID token verification adapter added |
| Apple Sign in | APPLE_CLIENT_ID, APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY | Explicit 501 until JWT/JWKS verification added |
| SMS/OTP | SMS_PROVIDER, SMS_API_KEY | Explicit 501 |
| Email | SMTP_* | Not connected |
| Push | FCM_* | Not connected |
| Object storage | S3_* | MinIO available; upload endpoints not wired |
| LLM | LLM_PROVIDER, OPENAI_API_KEY | Mock mode; provider adapter boundary |
| Payments | None | Intentionally deferred; no payment endpoints |

Never put secrets in source control or mobile app bundles. Use restricted server keys, least privilege and secret manager in cloud deployments.
