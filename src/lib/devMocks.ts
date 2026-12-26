// Development only: lets the window open in a plain browser (`npm run dev`) for UI work.
// `?missing` shows the "install cloudflared" state, `?confirm` the close question.
import { emit } from "@tauri-apps/api/event";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";

const params = new URLSearchParams(location.search);

export function installBrowserMocks() {
  mockWindows("main");
  mockIPC(
    async (cmd) => {
      switch (cmd) {
        case "status":
          return params.has("missing")
            ? { port: 4780, tunnel: "missing", url: "", error: "" }
            : { port: 4780, tunnel: "ready", url: "https://sample-words.trycloudflare.com", error: "" };
        case "get_turn":
          return { urls: "", username: "", credential: "" };
        case "studio_look":
          return { cat: null, language: null };
        case "install_tunnel":
          await emit("nearroom://status", { port: 4780, tunnel: "installing", url: "", error: "" });
          return null;
        default:
          return null;
      }
    },
    { shouldMockEvents: true },
  );
  if (params.has("confirm")) setTimeout(() => void emit("nearroom://confirm-close", null), 300);
}
