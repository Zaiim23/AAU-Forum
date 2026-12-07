# AAU Forum

AAU Forum is a real-time discussion platform built with Node.js, Express, MongoDB, and Socket.io. It was originally developed as a group project during the 2nd semester of Software Engineering at Aalborg University Copenhagen and was later continued independently with the group's permission. This repository contains the continued version.

The application provides posts, comments, polls, events, direct messages, notifications, profiles, and dark mode in a single system.

## Live Demo

A live version of the application is available at:

[https://aau-forum.onrender.com](https://aau-forum.onrender.com)

The demo is hosted on Render's free tier. If the instance has been inactive, the first request may take 20–30 seconds while it starts.

## Features

- Email-only registration and login with six-digit one-time verification codes
- First-time email verification before any authenticated session is created
- Public user profiles with bio and activity overview
- Role selection (student semesters, professor, recruiter, and more)
- Posts with tags and comments
- Events with images and live attendance counts
- Polls with deadlines and previous poll history
- Real-time direct messaging
- Notification dropdown with clickable links
- Dark mode / light mode toggle
- Responsive design
- Image upload with validation
- Socket.io for live updates and notifications

## Technologies

- Node.js
- Express
- MongoDB (Mongoose)
- EJS (templating)
- Multer (file uploads)
- express-session (authentication)
- Socket.io (real-time features)
- Vanilla JavaScript and CSS

## Security

This project is a prototype, but security-relevant behaviour is handled explicitly in the following areas.

### Session handling

- Authentication uses `express-session` with a server-side session store. The browser only receives an opaque session cookie; user data is kept on the server.
- Session cookies are configured with `httpOnly` (inaccessible to client-side JavaScript), `sameSite: 'lax'` (mitigates cross-site request forgery), and a seven-day expiry.
- The session signing secret is supplied through the `SESSION_SECRET` environment variable and is never committed to the repository. Development and test use a random ephemeral secret; production requires a valid non-empty secure value.
- Protected routes are guarded by a `requireLogin` middleware, which reloads the user from MongoDB and requires `emailVerified === true` plus an exact session-version match. Sessions contain only `{ _id, sessionVersion }`. Owner-only actions verify ownership before making changes.
- Socket.io connections reuse the same Express session middleware and the same strict minimal-session validation. Conversation rooms can only be joined by authenticated users who are participants in the conversation.

### Authentication and CSRF

- Authentication is email-only; no passwords are used. Registration and OTP requests use a normalized email address, and accounts cannot authenticate before `emailVerified === true`.
- `POST /register`, `POST /email-otp/request`, and `POST /email-otp/verify` are the authentication endpoints. Six-digit OTPs are verified before an authenticated session is established. Session regeneration rotates the CSRF token.
- State-changing requests require `_csrf` in the body or multipart form (multipart form fields are checked before Multer processing) or the `X-CSRF-Token` header. Token comparison is constant-time. Safe `GET`, `HEAD`, and `OPTIONS` methods do not require CSRF validation, and `_csrf` is preserved.
- Authentication abuse controls are in-memory per-IP/per-email rate limits; distributed deployments need a shared persistent rate-limit store.
- OTPs are sent through an injected email sender. Production can use the Gmail API transport; automated tests do not contact Google, Gmail, email recipients, or MongoDB.

### Input validation

- Request bodies are trimmed and checked for required fields before they reach the database.
- Mongoose schemas enforce required fields and length limits (for example, comments are capped at 1,000 characters and bios at 500).
- Uploaded images are restricted to JPEG, PNG, GIF, and WebP, capped at 5 MB, and stored with sanitised filenames. Uploaded files are served from a dedicated directory rather than executed.
- EJS templates escape rendered values by default, which prevents untrusted content from being interpreted as HTML.
- Invalid MongoDB identifiers are checked before queries, and malformed requests receive a generic error page instead of internal details.

### Known security limitations

This is not a hardened production deployment. Persistent MongoDB-backed sessions, HTTP security headers + CSP, and the production Gmail API Email OTP transport are implemented. Before real-world use:

- Replace process-local rate limiting with a shared/distributed rate-limit store for multi-instance or restart-resistant quotas.
- Verify live Gmail API delivery + production OAuth + sender + provider configuration in an approved environment; live delivery has not yet been verified.
- Complete production-specific security testing and verify deployment configuration.
- For multi-instance operation, address Socket.IO adapter + distributed session-operation serialization + session concurrency separately.

## Production Email OTP: Gmail API

Production uses the **Gmail API with OAuth 2.0**, not SMTP and not a paid email service. Use a dedicated sender account, `aauforum.dk@gmail.com`. The OAuth client and refresh token must authorize this account with only the required `https://www.googleapis.com/auth/gmail.send` scope. `EMAIL_FROM` must contain a valid sender address on that account (or a separately verified alias); a display name is not accepted.

### Google setup

1. Create or select a Google Cloud project and enable the **Gmail API**.
2. Configure the OAuth consent screen. If it is in testing with an external audience, add the dedicated sender as an authorized test user. Use a verified application/organization configuration appropriate for production rather than leaving unrelated users in testing.
3. Create an **OAuth 2.0 Client ID** + client secret. Web applications need a matching redirect URI during authorization; Desktop apps can complete authorization locally. That redirect URI is used only while obtaining authorization, not read by this application.
4. Complete OAuth authorization for `aauforum.dk@gmail.com` with `gmail.send`, obtain a **refresh token**, and keep it outside the repository. Do not reuse a refresh token issued for another account or a broader unnecessary scope.
5. Store the client ID, client secret, refresh token, sender address, and independent OTP HMAC secret in protected environment variables. Never commit `.env`, paste tokens into source/docs, print provider credentials, or expose OTPs/message contents in logs.

### Required production environment variables

| Variable | Purpose | Secret |
| --- | --- | --- |
| `GOOGLE_OAUTH_CLIENT_ID` | OAuth2Client client ID for the Google Cloud OAuth client. | No |
| `GOOGLE_OAUTH_CLIENT_SECRET` | OAuth2Client client secret. | Yes |
| `GOOGLE_OAUTH_REFRESH_TOKEN` | Refresh token authorized for `aauforum.dk@gmail.com` with `gmail.send`. | Yes |
| `EMAIL_FROM` | Valid bare sender email address, `aauforum.dk@gmail.com`. | No |
| `OTP_SECRET` | Independent random HMAC secret, at least 32 secure characters; **not** `SESSION_SECRET`. | Yes |

Production also retains `NODE_ENV=production`, `MONGODB_URI`, `SESSION_SECRET`, `PORT`, and session/proxy configuration. In production, missing, blank, malformed, or invalid values above fail startup safely; there is no insecure fallback. No real Gmail, Google OAuth, or MongoDB operation is performed by unit/integration tests.

Suggested protected environment entries (replace every `<...>` value; never commit real values):

```env
NODE_ENV=production
GOOGLE_OAUTH_CLIENT_ID=<google-oauth-client-id>
GOOGLE_OAUTH_CLIENT_SECRET=<google-oauth-client-secret>
GOOGLE_OAUTH_REFRESH_TOKEN=<authorized-gmail-refresh-token>
EMAIL_FROM=aauforum.dk@gmail.com
OTP_SECRET=<independent-generated-secret-32-or-more-characters>
MONGODB_URI=<mongodb-connection-string>
SESSION_SECRET=<separate-long-random-session-secret>
PORT=3000
```

### Transport + deployment checks

- `services/gmailApiTransport.js` sends `POST https://gmail.googleapis.com/gmail/v1/users/me/messages/send`. `google-auth-library` `OAuth2Client` obtains an access token using `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, and `GOOGLE_OAUTH_REFRESH_TOKEN`. Access tokens are neither stored in repository configuration nor logged.
- Messages are UTF-8 MIME. `To`, `From`, `Subject`, optional `Reply-To`, HTML/text content, and header injection are validated; `Subject` uses RFC 2047 encoding, body content is base64-encoded, CRLF line endings are generated, and the complete MIME message is base64url-encoded in `{ raw }`. Only generated output is sent.
- `services/productionEmailOtp.js` constructs `createGmailApiTransport` → `createEmailDelivery` → `createEmailOtpService`, reusing `createMongoOtpStore({ OTPToken })`. `mongoOtpStore` stores only keyed HMAC-SHA256 OTP hashes, expiry, failed attempts, and normalized email; plaintext OTPs are not stored. OTP requests remain single-use-at-verification, five-minute, five-attempt service behavior provided by the existing service; provider delivery failure does not expose diagnostics.
- The existing `OTPToken` model uses collection `otp_tokens`. This change creates no collection, documents, migrations, or indexes. Before production, separately verify MongoDB permissions + existing `emailNormalized`, `expiresAt`, and any TTL indexes, without synchronizing or deleting indexes.
- On an approved staging deployment, verify OAuth refresh + `gmail.send`, sender + `EMAIL_FROM`, recipient delivery, OTP request + verify + registration + session creation, provider-outage generic responses + sanitized logs, rate limiting + CSRF + OTP expiry/attempts + concurrent verification, MongoDB OTP persistence, restarts, production runtime + Render environment + egress. **No live Gmail/Google/MongoDB verification was performed in this repository change.** Rotate any credential exposed outside protected environment storage.

## Getting Started

### Prerequisites

Before running the project locally, make sure you have the following installed:

- **Node.js** (version 20.19 or later) – download from [https://nodejs.org](https://nodejs.org)
- **MongoDB** – either a local installation or a free cloud cluster from [MongoDB Atlas](https://www.mongodb.com/cloud/atlas)

### Installation

1. Clone the repository:
   ```bash
   git clone https://github.com/Zaiim23/AAU-Forum.git
   ```

2. Navigate into the project folder:
   ```bash
   cd AAU-Forum
   ```

3. Install dependencies:
   ```bash
   npm install
   ```

4. Create a `.env` file in the project root with the following content:
   ```env
   MONGODB_URI=your_mongodb_connection_string
   SESSION_SECRET=replace-this-with-a-long-random-value
   PORT=3000
   ```

   Replace `your_mongodb_connection_string` with your own MongoDB connection string. A free connection string is available from [MongoDB Atlas](https://www.mongodb.com/cloud/atlas).

5. Start the application:
   ```bash
   npm start
   ```

6. Open [http://localhost:3000](http://localhost:3000) in your browser.

For development with automatic restarts, use:
```bash
npm run dev
```

## Project Background

AAU Forum originated as a second-semester group project at Aalborg University Copenhagen. The project addressed a common problem: students had to use multiple platforms to stay informed about events, ask academic questions, and connect with peers, which made relevant information difficult to find.

The group researched the problem through surveys, interviews, and design sprints, then built a working forum as the semester project.

After the course ended, the project was continued independently with the group's permission. Group members are not named in this public repository.

## Independent Development

The later development of this repository includes the following changes:

- Restructured the project from a single folder into an MVC-like architecture
- Replaced password authentication with email-only six-digit OTP login and first-time email verification
- Added sessions and user authentication middleware
- Implemented public user profiles with bio and activity overview
- Added role selection with options for students, staff, and external partners
- Built a notification system with Socket.io and a clickable dropdown
- Added real-time messaging, comments, poll votes, and event attendance
- Implemented dark mode with persistent user preference
- Added image upload validation and default avatar fallback
- Added event and poll deletion for owners
- Fixed bugs discovered during testing
- Translated the user interface to English
- Documented the project for public use

## Privacy

Personal and confidential information has been removed. University reports, process analyses, private communication, and personal group information are not included. Collaborator names are omitted for privacy.

## Known Limitations

This is a prototype. Current limitations include:

- Persistent MongoDB-backed sessions replace in-memory sessions; verify external session retention + TTL + backups + restarts in production
- Uploaded images are stored on the server filesystem and may not persist between deploys on free hosting
- Gmail API delivery requires protected production OAuth + sender configuration; live Gmail delivery has not been verified in this repository
- No moderation tools
- No persistent notification storage across sessions

## License

This project is released under the MIT License. See [LICENSE](LICENSE) for the full text.
