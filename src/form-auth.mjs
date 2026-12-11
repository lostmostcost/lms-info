import { readBody } from "./http.mjs";

const encoder = new TextEncoder();

export async function sameSecret(expected, received) {
  if (!/^[a-f0-9]{64}$/.test(received ?? "")) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(expected), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const proof = await crypto.subtle.sign("HMAC", key, encoder.encode("hal-campus-secret"));
  const candidate = await crypto.subtle.importKey("raw", encoder.encode(received), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", candidate, proof, encoder.encode("hal-campus-secret"));
}

export async function sign(key, input) {
  const secret = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", secret, encoder.encode(input));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function form(request, limit = 2048) {
  if (request.headers.get("Origin") !== new URL(request.url).origin) return null;
  return new URLSearchParams(await readBody(request, "application/x-www-form-urlencoded", limit));
}
