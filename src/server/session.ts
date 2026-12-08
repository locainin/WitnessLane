// Checks the local server's request and session boundaries
// Validates the request host and origin before serving the API
// Compares the bearer token for authenticated operations

import { timingSafeEqual } from "node:crypto";

export function allowedHost(request: Request, port: number): boolean {
  // The exact authority also prevents DNS rebinding to this service
  return request.headers.get("host") === `127.0.0.1:${port}`;
}

export function allowedRequest(request: Request, port: number): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = request.headers.get("origin");
  // A missing origin permits authenticated local command-line clients
  return !origin || origin === `http://127.0.0.1:${port}`;
}

export function authenticated(request: Request, token: string): boolean {
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${token}`);
  // Equal-length values are compared without an early mismatch exit
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
