# API overview

All public APIs are prefixed `/api/v1`. JSON errors use `{error:{code,message,requestId}}` where implemented. Authenticated endpoints require Bearer access token.

| Method | Path | Purpose |
|---|---|---|
| POST | /auth/register | Create account |
| POST | /auth/login | Login and issue access/refresh tokens |
| POST | /auth/refresh | Rotate refresh token |
| POST | /auth/logout | Revoke refresh token |
| POST | /auth/otp/request | OTP provider placeholder |
| POST | /auth/oauth/google | Google OAuth placeholder |
| POST | /auth/oauth/apple | Apple OAuth placeholder |
| GET/PUT | /profile/me | Read/update rider profile |
| GET/POST | /vehicles | List/create vehicles |
| GET/POST | /rides | Discover/create rides |
| GET | /rides/:id | Ride detail |
| POST | /rides/:id/join | Request/join ride |
| POST | /rides/:id/location | Persist participant GPS point |
| POST | /safety/sos | Create SOS event; no dispatch guarantee |
| GET/POST | /journeys | List/create private journey records |
| GET/POST | /expenses | List/create expense with validated splits |
| GET/POST | /posts | Public feed list/create post |
| GET/POST | /clubs | List/create clubs |
| GET | /notifications | List notifications |
| PATCH | /notifications/:id/read | Mark notification read |
| GET | /admin/overview | Basic counts; must add RBAC before production |
| POST | /ai/plan | Draft AI trip plan |
| POST | /ai/copilot | AI copilot adapter |
| POST | /routes/estimate | Route estimate; approximate fallback clearly labelled |

Realtime Socket.IO: connect with `auth.token`; emit `ride:join {rideId}`, `ride:location {rideId,lat,lng}`, listen for `ride:participant-location` and `ride:event`.
