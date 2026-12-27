import { createApp } from "./app";
import { GitHubStore } from "./store";
import { Vault } from "./vault";

const env = process.env;
const missing = ["VAULT_REPO", "GITHUB_TOKEN", "MCP_API_TOKEN"].filter(k => !env[k]);
if (missing.length) { console.error(`Startup refused: set ${missing.join(", ")}.`); process.exit(1); }
if (!/^[\w.-]+\/[\w.-]+$/.test(env.VAULT_REPO!)) { console.error("Startup refused: VAULT_REPO must be owner/name."); process.exit(1); }
const vault = new Vault(new GitHubStore(env.VAULT_REPO!, env.GITHUB_TOKEN!, env.VAULT_BRANCH || "main"));
createApp(env, vault).listen(Number(env.PORT || 10000), "0.0.0.0", () => console.log("AI vault ready"));
