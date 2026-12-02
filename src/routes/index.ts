/** Mounts /health and the GraphQL endpoint behind CORS, the rate limit and the token check (ADR-0014, ADR-0015, ADR-0017). */
import type { Express, Request, Response } from 'express';
import cors from 'cors';
import { rateLimit } from 'express-rate-limit';
import { env } from '../config/env.js';
import { createGraphQLServer } from '../graphql/server.js';
import { createAuthenticate } from '../middleware/auth.js';
import { healthRoutes } from '../modules/health/routes/health.routes.js';

/** Mounts /health and the GraphQL endpoint on the app. */
export function mountRoutes(app: Express): void {
  // Plain probe for the host; not part of the API.
  app.use('/health', healthRoutes);

  // The API: one GraphQL endpoint (ADR-0017). CORS for the frontend's origin only
  // (ADR-0014), then the rate limit, then the token check (ADR-0015), then Yoga.
  const yoga = createGraphQLServer();
  // Yoga's call signatures don't fit Express 5's handler overloads, so it is wrapped.
  const graphql = async (req: Request, res: Response): Promise<void> => {
    await yoga(req, res);
  };
  app.use(
    yoga.graphqlEndpoint,
    cors({ origin: env.frontendOrigin }),
    rateLimit({ windowMs: 60_000, limit: env.rateLimitPerMinute }),
    createAuthenticate(),
    graphql,
  );
}
