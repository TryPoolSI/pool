import { authLock } from "./auth-lock";
import "react-native-url-polyfill/auto";
import {
  createClient as supabaseClient,
  type SupabaseClient,
} from "@supabase/supabase-js";
import { publicConfig } from "./config";
import { storage } from "./storage";
import type { Database } from "./database.types";
let client: SupabaseClient<Database> | undefined;
let emailActionClient: SupabaseClient<Database> | undefined;
let emailUpdateAttempt = 0;
export function createClient() {
  if (!client) {
    const { url, key } = publicConfig();
    client = supabaseClient<Database>(url, key, {
      auth: {
        ...authLock,
        storage,
        storageKey: "pool-auth-v2",
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
        flowType: "pkce",
      },
    });
  }
  return client;
}

export function createEmailActionClient() {
  // OTP verification can return a session. Keep it separate from Pool's
  // signed-in account, including sessions in other tabs.
  return (emailActionClient ??= createIsolatedEmailClient("pool-email-action"));
}

export function createEmailUpdateClient() {
  return createIsolatedEmailClient(`pool-email-update-${++emailUpdateAttempt}`);
}

function createIsolatedEmailClient(storageKey: string) {
  const { url, key } = publicConfig();
  return supabaseClient<Database>(url, key, {
    auth: {
      storageKey,
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
      skipAutoInitialize: true,
      flowType: "implicit",
    },
  });
}
