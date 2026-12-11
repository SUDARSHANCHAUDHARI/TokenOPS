import "dotenv/config";
import * as fs from "fs";
import * as path from "path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { DebugAgent, TestAgent, ReviewAgent } from "@tokenops/agents";
import { globalTracker } from "@tokenops/analytics";

const app = Fastify({ logger: true });

// Only the web UI may call this unauthenticated API from a browser
app.register(cors, { origin: process.env.WEB_ORIGIN ?? "http://localhost:3000" });

// Per-IP request limit for every route; /analyze sets a lower one below
app.register(rateLimit, { max: 100, timeWindow: "1 minute" });

const agents = {
  debug: new DebugAgent(),
  test: new TestAgent(),
  review: new ReviewAgent(),
} as const;

type AgentName = keyof typeof agents;

// /analyze may only read files under this root (no auth on this API)
const analyzeRoot = fs.realpathSync(path.resolve(process.env.ANALYZE_ROOT ?? process.cwd()));

// Add the routes once the rate limiter has loaded, so its limits apply to them
app.after(() => {
  // POST /analyze
  // Body: { agent: "debug" | "test" | "review", file: string }
  app.post<{
    Body: { agent: AgentName; file: string };
  }>("/analyze", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
    const { agent: agentName, file } = request.body;

    if (!agentName || !Object.hasOwn(agents, agentName)) {
      return reply.status(400).send({
        error: `Invalid agent. Valid agents: ${Object.keys(agents).join(", ")}`,
      });
    }

    if (!file) {
      return reply.status(400).send({ error: "file path is required" });
    }

    let resolved: string;
    try {
      // realpath so a symlink under the root cannot point outside it
      resolved = fs.realpathSync(path.resolve(analyzeRoot, file));
    } catch {
      return reply.status(404).send({ error: "file not found" });
    }
    if (!resolved.startsWith(analyzeRoot + path.sep)) {
      return reply.status(403).send({ error: `Path outside allowed root ${analyzeRoot}. Set ANALYZE_ROOT to change it.` });
    }

    const result = await agents[agentName].run(resolved);
    return result;
  });

  // GET /analytics
  // Returns session-level token usage report
  app.get("/analytics", async () => {
    return globalTracker.report();
  });

  // GET /health
  app.get("/health", async () => ({ status: "ok", service: "tokenops-api" }));
});

const port = Number(process.env.API_PORT ?? 3001);
const host = process.env.HOST ?? "127.0.0.1";

app.listen({ port, host }, (err) => {
  if (err) {
    app.log.error(err);
    process.exit(1);
  }
});
