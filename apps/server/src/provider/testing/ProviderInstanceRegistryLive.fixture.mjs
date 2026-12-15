#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
const requiredCwd = process.env.T3_CLAUDE_REQUIRED_CWD;
if (requiredCwd && process.cwd() !== NodeFS.realpathSync(requiredCwd)) {
  process.stderr.write(`claude: refusing to run outside ${requiredCwd}\n`);
  process.exit(1);
}
if (process.argv.includes("--version")) {
  process.stdout.write("claude 2.1.219\n");
  process.exit(0);
}
const loginMarker = process.env.T3_CLAUDE_LOGIN_MARKER;
const signedOut = loginMarker !== undefined && !NodeFS.existsSync(loginMarker);
if (process.env.T3_CLAUDE_PROBE_LOG)
  NodeFS.appendFileSync(process.env.T3_CLAUDE_PROBE_LOG, "probe\n");
// Claude Code applies its settings `env` over the process environment.
const settingsPath = `${process.env.CLAUDE_CONFIG_DIR}/settings.json`;
if (NodeFS.existsSync(settingsPath))
  Object.assign(process.env, JSON.parse(NodeFS.readFileSync(settingsPath, "utf8")).env);
const lines = NodeReadline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type !== "control_request") return;
  if (message.request?.subtype === "get_settings" && process.env.T3_CLAUDE_SETTINGS_UNSUPPORTED) {
    process.stdout.write(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: message.request_id,
          error: "Unsupported control request subtype: get_settings",
        },
      }) + "\n",
    );
    return;
  }
  if (message.request?.subtype === "get_settings") {
    const sources = JSON.parse(process.env.T3_CLAUDE_SETTINGS_SOURCES ?? "[]");
    // Like Claude Code, `effective` is the last-writer merge, which hides per-source caps.
    const effective = { modelSettings: {} };
    for (const { settings } of sources) {
      Object.assign(effective, settings, {
        modelSettings: Object.assign(effective.modelSettings, settings.modelSettings),
      });
    }
    process.stdout.write(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: message.request_id,
          response: { effective, sources },
        },
      }) + "\n",
    );
    return;
  }
  if (message.request?.subtype !== "initialize") return;
  const probeStatePath = process.env.T3_CLAUDE_PROBE_STATE;
  const probeState =
    probeStatePath && NodeFS.existsSync(probeStatePath)
      ? JSON.parse(NodeFS.readFileSync(probeStatePath, "utf8"))
      : undefined;
  if (probeState?.probeLog) NodeFS.appendFileSync(probeState.probeLog, "initialize\n");
  if (probeState?.renew) NodeFS.writeFileSync(probeState.renew.path, probeState.renew.contents);
  if (probeState?.fail) {
    process.stdout.write(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: message.request_id,
          error: "initialization failed",
        },
      }) + "\n",
    );
    return;
  }
  process.stdout.write(
    JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: message.request_id,
        response: {
          commands: [],
          agents: [],
          models: [],
          output_style: "default",
          available_output_styles: ["default"],
          account: probeState?.account
            ? probeState.account
            : signedOut
              ? { tokenSource: "none", apiProvider: "firstParty" }
              : process.env.CLAUDE_CODE_OAUTH_TOKEN
                ? // Claude Code names no account for a token, even beside a saved login.
                  { tokenSource: "CLAUDE_CODE_OAUTH_TOKEN", apiProvider: "firstParty" }
                : { email: "test@example.com", subscriptionType: "pro", tokenSource: "claude.ai" },
        },
      },
    }) + "\n",
  );
});
// Stay alive for control requests only while the parent lives; SDK abort does not await child exit.
const keepAlive = setInterval(() => {}, 1_000);
lines.on("close", () => {
  clearInterval(keepAlive);
  process.exit(0);
});
