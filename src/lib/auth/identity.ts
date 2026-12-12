import type { SupabaseClient, User } from "@supabase/supabase-js";

export function isConfirmedEmailUser(user: User | null): user is User {
  return Boolean(user?.email && user.email_confirmed_at && !user.is_anonymous);
}

export async function verifiedUser(client: SupabaseClient, accessToken?: string) {
  // Never authorize from getSession() or the user object stored in a cookie.
  const { data, error } = await client.auth.getUser(accessToken);
  const user = data.user;
  return !error && isConfirmedEmailUser(user) ? user : null;
}

export async function accountAuthorization(
  client: SupabaseClient,
  expectedAccount: string | undefined,
): Promise<string> {
  const { data: { session } } = await client.auth.getSession();
  // Bind the request to its account-scoped cache key, even if another tab
  // switches accounts before the request starts. The RPC verifies authority.
  if (!expectedAccount || session?.user.id !== expectedAccount)
    throw new Error("Your account changed. Open this screen again.");
  return `Bearer ${session.access_token}`;
}
