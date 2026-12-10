import { useQuery } from "@tanstack/react-query";
import { verifiedUser } from "@/lib/auth/identity";
import { membershipError, type MembershipState } from "@/lib/membership";
import { createClient } from "@/lib/supabase/client";
import { queryClient } from "./cache";
import { Fields, type CommandInput } from "./fields";
import { useSession } from "./session";

export const ACCOUNT_DETAIL_LIMITS = {
  displayName: 80,
  phone: 40,
  homeAddress: 500,
} as const;

export type AccountDetails = {
  displayName: string;
  phone: string;
  homeAddress: string;
};

function accountDetailsKey(userId: string | undefined) {
  return ["account", userId, "details"] as const;
}

function saveAccountError(code?: string): string {
  switch (code) {
    case "PT401":
    case "PGRST301":
      return membershipError("PT401");
    case "PT400":
    case "23514":
      return "Check your name, phone number, and home address, then try again.";
    default:
      return "That didn’t go through. Your entries are still here, so check your connection and try again.";
  }
}

export function useAccountDetails() {
  const { user, ready, error } = useSession();
  return useQuery({
    queryKey: accountDetailsKey(user?.id),
    enabled: Boolean(user && ready && !error),
    queryFn: async ({ signal }): Promise<AccountDetails> => {
      const { data, error } = await createClient()
        .from("profiles")
        .select("display_name,account_details(phone,home_address)")
        .eq("id", user!.id)
        .abortSignal(signal)
        .maybeSingle();
      if (error) throw new Error("Pool couldn’t load your account details.");
      return {
        displayName: data?.display_name ?? "",
        phone: data?.account_details?.phone ?? "",
        homeAddress: data?.account_details?.home_address ?? "",
      };
    },
  });
}

export async function saveAccountDetails(
  userId: string,
  values: CommandInput,
): Promise<MembershipState> {
  const fields = new Fields(values);
  const displayName = fields.get("display_name")?.trim() ?? "";
  const phone = fields.get("phone")?.trim() ?? "";
  const homeAddress = fields.get("home_address")?.trim() ?? "";
  if (!displayName) return { error: "Enter your name." };
  if (displayName.length > ACCOUNT_DETAIL_LIMITS.displayName)
    return { error: "Use 80 characters or fewer for your name." };
  if (phone.length > ACCOUNT_DETAIL_LIMITS.phone)
    return { error: "Use 40 characters or fewer for your phone number." };
  if (homeAddress.length > ACCOUNT_DETAIL_LIMITS.homeAddress)
    return { error: "Use 500 characters or fewer for your home address." };

  const client = createClient();
  const { data: { session } } = await client.auth.getSession();
  if (session?.user.id !== userId) return { error: membershipError("PT401") };
  const verified = await verifiedUser(client, session.access_token);
  if (verified?.id !== userId) return { error: membershipError("PT401") };

  // Bind the write to the session that opened the form when another tab
  // changes accounts. The RPC checks the token's current Auth record.
  const { data, error } = await client
    .rpc("save_account_details", {
      p_display_name: displayName,
      p_phone: phone,
      p_home_address: homeAddress,
    })
    .setHeader("Authorization", `Bearer ${session.access_token}`)
    .single();
  if (error) return { error: saveAccountError(error.code) };

  const accountPrefix = { queryKey: ["account", userId] };
  await queryClient.cancelQueries(accountPrefix);
  queryClient.setQueriesData<AccountDetails>(
    { queryKey: accountDetailsKey(userId), exact: true },
    {
      displayName: data.display_name,
      phone: data.phone ?? "",
      homeAddress: data.home_address ?? "",
    },
  );
  void queryClient.invalidateQueries(accountPrefix);
  return { message: "Account details saved" };
}
