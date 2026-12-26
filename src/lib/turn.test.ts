import { describe, expect, it } from "vitest";
import { cleanTurn, validTurn } from "./turn";

const turn = (urls: string) => ({ urls, username: "", credential: "" });

describe("relay addresses", () => {
  it("accepts empty and turn/turns addresses", () => {
    expect(validTurn(turn(""))).toBe(true);
    expect(validTurn(turn("turn:relay.example.com:3478"))).toBe(true);
    expect(validTurn(turn("turn:a.com:3478, turns:a.com:5349"))).toBe(true);
  });
  it("refuses anything else", () => {
    expect(validTurn(turn("https://relay.example.com"))).toBe(false);
    expect(validTurn(turn("turn:a.com, stun:b.com"))).toBe(false);
  });
  it("trims what is saved", () => {
    expect(cleanTurn({ urls: " turn:a.com ", username: " u ", credential: " p " })).toEqual({
      urls: "turn:a.com",
      username: "u",
      credential: "p",
    });
  });
});
