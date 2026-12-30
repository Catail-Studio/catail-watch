// Catail Watch's Rust side (src-tauri/src/commands.rs).
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type TunnelState = "missing" | "installing" | "connecting" | "ready" | "";

export type Status = {
  port: number;
  /** "missing" (cloudflared isn't installed), "installing", "connecting" or "ready". */
  tunnel: TunnelState;
  url: string;
  error: string;
};

/** A relay (TURN) server for networks that block direct connections. */
export type Turn = { urls: string; username: string; credential: string };
export type Look = { cat: string | null; language: string | null };

export const status = () => invoke<Status>("status");
export const openPage = () => invoke<void>("open_page");
export const openBrowser = () => invoke<void>("open_browser");
export const installTunnel = () => invoke<void>("install_tunnel");
export const getTurn = () => invoke<Turn>("get_turn");
export const saveTurn = (turn: Turn) => invoke<void>("save_turn", { turn });
export const quit = () => invoke<void>("quit");
export const studioLook = () => invoke<Look>("studio_look");

export const onStatus = (handler: (s: Status) => void): Promise<UnlistenFn> =>
  listen<Status>("watch://status", (e) => handler(e.payload));
export const onConfirmClose = (handler: () => void): Promise<UnlistenFn> =>
  listen("watch://confirm-close", () => handler());
