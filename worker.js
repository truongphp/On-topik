import { onRequestPost as authPost } from "./functions/api/auth.js";
import { onRequestPost as syncPost } from "./functions/api/sync.js";
import { onRequestGet as groupGet } from "./functions/api/group.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const context = { request, env, ctx };

    if (url.pathname === "/api/auth" && request.method === "POST") {
      return authPost(context);
    }
    if (url.pathname === "/api/sync" && request.method === "POST") {
      return syncPost(context);
    }
    if (url.pathname === "/api/group" && request.method === "GET") {
      return groupGet(context);
    }
    if (url.pathname.startsWith("/functions/") || url.pathname === "/schema.sql" || url.pathname === "/wrangler.toml") {
      return new Response("Not Found", { status: 404 });
    }

    return env.ASSETS.fetch(request);
  }
};
