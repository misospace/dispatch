/**
 * Client-side auth helper for Dispatch browser UI.
 *
 * When DISPATCH_AUTH_MODE="basic", all fetch calls to Dispatch API routes
 * must include an `Authorization: Basic ...` header with the operator's
 * credentials.
 *
 * When DISPATCH_AUTH_MODE="oidc", session cookies are managed by NextAuth
 * and sent automatically by the browser — no manual header attachment needed.
 *
 * This module provides hooks and utilities for both auth modes.
 */

const AUTH_SESSION_KEY = "dispatch-auth-credentials";

/**
 * Encode username:password as Base64 for the Basic Auth header.
 */
function encodeBasicAuth(username: string, password: string): string {
  return btoa(`${username}:${password}`);
}

/**
 * Store Basic Auth credentials in sessionStorage.
 */
export function storeBasicAuthCredentials(username: string, password: string): void {
  const encoded = encodeBasicAuth(username, password);
  sessionStorage.setItem(AUTH_SESSION_KEY, encoded);
}

/**
 * Clear stored Basic Auth credentials from sessionStorage.
 */
export function clearBasicAuthCredentials(): void {
  sessionStorage.removeItem(AUTH_SESSION_KEY);
}

/**
 * Retrieve stored Basic Auth credentials.
 */
export function getStoredBasicAuthCredentials(): string | null {
  return sessionStorage.getItem(AUTH_SESSION_KEY);
}

/**
 * Check if Basic Auth credentials are stored.
 */
export function hasBasicAuthCredentials(): boolean {
  return sessionStorage.getItem(AUTH_SESSION_KEY) !== null;
}

/**
 * Wrap fetch to automatically attach Basic Auth credentials when stored.
 */
export async function authedFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const stored = sessionStorage.getItem(AUTH_SESSION_KEY);
  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string> || {}),
  };
  if (stored && !headers.Authorization) {
    headers.Authorization = `Basic ${stored}`;
  }
  return fetch(url, { ...options, headers });
}
