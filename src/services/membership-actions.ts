import { FunctionsHttpError } from "@supabase/supabase-js";
import { Fields, type CommandInput } from "./fields";

import { queryClient, revalidatePath } from "@/services/cache";
import { familyPath, loadActiveFamily } from "@/services/active-family";
import { forgetInvitation } from "@/services/invitation-link";
import { createClient } from "@/lib/supabase/client";
import { verifiedUser } from "@/lib/auth/identity";
import {
  invitationNotFound,
  membershipError,
  requiredText,
  uuid,
  type MembershipState,
} from "@/lib/membership";

async function refreshMembership(userId: string) {
  const account = { queryKey: ["account", userId] };
  await queryClient.cancelQueries(account);
  void queryClient.invalidateQueries(account);
}

function invitationError(
  code: string,
  reason?: string,
  kind?: "guardian" | "circle",
): MembershipState {
  return {
    error:
      code === "PT404"
        ? invitationNotFound
        : membershipError(code, reason, kind),
    ...(code === "PT404" ? { issue: "invite-unavailable" } : {}),
    ...(code === "PT409" && reason === "active_family_exists"
      ? { issue: "active-family" }
      : {}),
  };
}

async function executeMembership(
  previous: MembershipState,
  data: Fields,
): Promise<MembershipState> {
  const client = await createClient();
  // Every hidden field and previous state is untrusted. RPCs repeat authority
  // checks for callers that bypass these actions. Never log bearer tokens.
  const command = data.get("command");
  const familyWrite =
    command === "create-family" || command === "accept-invitation";
  const checkBeforeRetry: MembershipState = {
    error:
      "Pool couldn’t confirm that went through. Open My family to check before you try again.",
    issue: "retry-membership",
  };
  const user = await verifiedUser(client).catch(() => null);
  if (!user) return { error: membershipError("PT401"), issue: previous.issue };
  try {
    if (familyWrite && previous.issue === "retry-membership") {
      const current = await loadActiveFamily(client, user.id);
      if (current && command === "create-family") {
        await refreshMembership(user.id);
        return {
          error: membershipError("PT409", "active_family_exists"),
          issue: "active-family",
        };
      }
    }
    let result: {
      data: unknown;
      error: { code: string; message: string } | null;
    };
    let path: string | undefined;
    let message = "Saved";
    switch (command) {
      case "create-family": {
        const created = await client.rpc("create_family", {
          p_name: requiredText(data, "name"),
          p_display_name: requiredText(data, "display_name"),
        });
        if (
          created.error?.code === "PT409" &&
          created.error.message === "active_family_exists"
        ) {
          await refreshMembership(user.id);
          return {
            error: membershipError(created.error.code, created.error.message),
            issue: "active-family",
          };
        }
        if (!created.error) {
          await refreshMembership(user.id);
          return {
            message: "Family created",
            path: familyPath(created.data),
          };
        }
        result = created;
        break;
      }
      case "create-circle":
        result = await client.rpc("create_circle", {
          p_family_id: uuid(data, "family_id"),
          p_name: requiredText(data, "name"),
        });
        if (!result.error) path = `/app/circles/${result.data}`;
        message = "Circle created";
        break;
      case "create-invitation": {
        const kind = requiredText(data, "kind");
        if (!["guardian", "circle"].includes(kind))
          throw new Error("validation");
        const body = {
          kind,
          scopeId: uuid(data, "scope_id"),
          email: requiredText(data, "email", 254),
        };
        const { data: invitation, error } = await client.functions.invoke<{
          email: string;
          alreadyPending?: true;
        }>("send-membership-invitation", { body });
        revalidatePath("/app", "layout");
        if (error || !invitation?.email) {
          const response =
            error instanceof FunctionsHttpError
              ? await error.context.json().catch(() => null)
              : null;
          switch (response?.code) {
            case "PT400":
            case "PT401":
            case "PT404":
              return { error: membershipError(response.code) };
            case "PT409":
              return {
                error: "Pool couldn’t retry this invitation. Revoke it from Open invitations, then send a new one.",
              };
            case "PT429":
              return {
                error: "You’ve reached the invitation limit. Wait a little while and try again.",
              };
            case "invitation-closed":
              return {
                error: "This invitation was closed while Pool was sending it. Send a new invitation if you still want to invite them.",
              };
            case "delivery-in-progress":
              return {
                error: "Pool is still confirming this email. Wait a moment, then try again with the same address.",
              };
            case "delivery-unavailable":
              return {
                error: "Invitation email is unavailable right now. Try again later.",
              };
            default:
              return {
                error: "Pool couldn’t confirm the email was sent. Try again with the same address.",
              };
          }
        }
        return {
          email: invitation.email,
          alreadyPending: invitation.alreadyPending,
          message: invitation.alreadyPending
            ? `An invitation is already pending for ${invitation.email}.`
            : "Invitation sent",
        };
      }
      case "preview-invitation":
      case "accept-invitation": {
        const kind = requiredText(data, "kind");
        const token = requiredText(data, "token", 64);
        if (
          (kind !== "guardian" && kind !== "circle") ||
          !/^[a-f0-9]{64}$/.test(token)
        )
          throw new Error("validation");
        if (command === "preview-invitation") {
          const preview = await client.rpc("invitation_preview", {
            p_kind: kind,
            p_token: token,
          });
          if (preview.error) return invitationError(preview.error.code);
          return {
            preview: {
              name: preview.data[0].scope_name,
              expires: preview.data[0].expires_at,
            },
          };
        }
        // Pressing "Join" is the acceptance; the database takes no separate flag.
        const familyChoice =
          kind === "circle" ? requiredText(data, "family_choice") : null;
        const accepted = await client.rpc("accept_invitation", {
          p_kind: kind,
          p_token: token,
          p_display_name: requiredText(data, "display_name"),
          ...(familyChoice === "new"
            ? { p_new_family_name: requiredText(data, "name") }
            : familyChoice
              ? { p_family_id: uuid(data, "family_choice") }
              : {}),
        });
        if (accepted.error) {
          if (!accepted.error.code) {
            await refreshMembership(user.id);
            return checkBeforeRetry;
          }
          if (accepted.error.code === "PT409") await refreshMembership(user.id);
          return invitationError(
            accepted.error.code,
            accepted.error.message,
            kind,
          );
        }
        await refreshMembership(user.id);
        void forgetInvitation(token).catch(() => {});
        return {
          message: kind === "guardian" ? "You joined the family" : "You joined the circle",
          path: familyPath(accepted.data),
        };
      }
      case "revoke-invitation":
        result = await client.rpc("revoke_invitation", {
          p_id: uuid(data, "invitation_id"),
        });
        message = "Invitation revoked";
        break;
      case "remove-guardian":
        if (data.get("confirm") !== "yes") throw new Error("validation");
        result = await client.rpc("remove_family_member", {
          p_family_id: uuid(data, "family_id"),
          p_user_id: uuid(data, "user_id"),
        });
        message = "Guardian removed";
        break;
      case "remove-family":
        if (data.get("confirm") !== "yes") throw new Error("validation");
        result = await client.rpc("remove_circle_family", {
          p_circle_id: uuid(data, "circle_id"),
          p_family_id: uuid(data, "family_id"),
        });
        message = "Family removed";
        break;
      default:
        throw new Error("validation");
    }
    if (result.error) {
      if (familyWrite && !result.error.code) {
        await refreshMembership(user.id);
        return checkBeforeRetry;
      }
      return {
        error: membershipError(result.error.code, result.error.message),
      };
    }
    revalidatePath("/app", "layout");
    return { message, path };
  } catch (error) {
    if (
      familyWrite &&
      !(error instanceof Error && error.message === "validation")
    ) {
      await refreshMembership(user.id);
      return checkBeforeRetry;
    }
    return {
      error: membershipError(
        error instanceof Error && error.message === "validation"
          ? "PT400"
          : "unknown",
      ),
    };
  }
}

export function membershipAction(
  previous: MembershipState,
  input: CommandInput,
) {
  return executeMembership(previous, new Fields(input));
}
