# Architecture and service boundaries

- API gateway: public ingress, request correlation, rate limiting, routing. Authentication is validated by identity and domain services; add gateway token verification and service-to-service identity before production.
- Identity: user credentials, sessions, verification and OAuth/OTP adapters.
- Domain: profiles, garage, ride lifecycle, participant requests, GPS persistence, SOS event creation, journeys, social posts/clubs, expenses and notifications.
- Realtime: Socket.IO ride rooms; Redis adapter for horizontal fan-out. Add membership authorization by calling ride service before room join in production.
- AI: planner/copilot orchestration boundary. Mock mode is explicit and does not invent live facts.
- Route intelligence: Google Maps Routes API adapter boundary and approximate Haversine fallback clearly labelled as straight-line only.
- Worker: RabbitMQ durable queue consumer skeleton for notification events.
- PostgreSQL schemas enforce logical service ownership. Use transactional outbox before relying on cross-service event delivery.

## Production hardening gaps
RBAC is not yet enforced for admin endpoints; role/permission schema and policies must be completed. OAuth token verification, OTP provider integration, email verification delivery, media upload presigning, push delivery, message persistence, club membership, ride invitation workflows, route provider calls, AI model integration, payment/settlement provider and SOS escalation are integration milestones. Realtime room access requires server-side membership authorization. Do not expose this baseline to public traffic until addressed.
