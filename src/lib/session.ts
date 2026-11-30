/**
 * Session helpers for Dispatch OIDC authentication.
 *
 * Provides utilities to check and access the current OIDC session
 * from server components, API routes, and middleware.
 */

import { auth as nextAuth } from "@/lib/auth-next";
import type { Session } from "@auth/core/types";

/**
 * Get the current session. Returns null if no session exists.
 */
export async function getSession(): Promise<Session | null> {
  return await nextAuth();
}
