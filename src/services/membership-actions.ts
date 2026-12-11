import { Fields, type CommandInput } from "./fields";

import { queryClient, revalidatePath } from "@/services/cache";
import { familyPath, loadActiveFamily } from "@/services/active-family";
import {
  captureInvitation,
  forgetInvitation,
  normalizeInvitationCode,
  normalizePersonalCode,
} from "@/services/invitation-link";
import { createClient } from "@/lib/supabase/client";
import { verifiedUser } from "@/lib/auth/identity";
import {
  invitationCodeNotFound,
  invitationNotFound,
  membershipError,
  personalCodeNotFound,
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
  notFoundMessage = invitationNotFound,
): MembershipState {
  return {
    error:
      code === "PT404"
        ? notFoundMessage
        : membershipError(code, reason, kind),
    ...(code === "PT404" ? { issue: "invite-unavailable" } : {}),
    ...(code === "PT409" && reason === "active_family_exists"
      ? { issue: "active-family" }
      : {}),
  };
}

function circleFamilyArgs(data: Fields, kind: "guardian" | "circle") {
  const familyChoice =
    kind === "circle" ? requiredText(data, "family_choice") : null;
  return familyChoice === "new"
    ? { p_new_family_name: requiredText(data, "name") }
    : familyChoice
      ? { p_family_id: uuid(data, "family_choice") }
      : {};
}

function captureAcceptedInvitation(command: string | null, data: Fields) {
  if (command === "accept-invitation") {
    const input = data.get("token");
    const token = typeof input === "string" ? input.trim() : "";
    const kind = data.get("kind");
    if (token && /^[a-f0-9]{64}$/.test(token)) {
      if (kind === null) return captureInvitation({ token });
      if (kind === "guardian" || kind === "circle")
        return captureInvitation({ kind, token });
    }
  }
  if (command === "accept-invitation-code") {
    const input = data.get("code");
    const trimmed = typeof input === "string" ? input.trim() : "";
    if (trimmed && trimmed.length <= 32) {
      const code = normalizeInvitationCode(trimmed);
      if (code) return captureInvitation({ code });
    }
  }
  return null;
}

async function executeMembership(
  previous: MembershipState,
  data: Fields,
): Promise<MembershipState> {
  // Every hidden field and previous state is untrusted. RPCs repeat authority
  // checks for callers that bypass these actions. Never log bearer tokens.
  const command = data.get("command");
  const pending = captureAcceptedInvitation(command, data);
  const client = await createClient();
  const familyWrite =
    command === "create-family" ||
    command === "accept-invitation" ||
    command === "accept-invitation-code" ||
    command === "accept-account-invitation";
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
        const invitation = await client.rpc("create_invitation", {
          p_kind: kind,
          p_scope_id: uuid(data, "scope_id"),
          p_email: requiredText(data, "email", 254),
        });
        if (invitation.error)
          return {
            error: membershipError(
              invitation.error.code,
              invitation.error.message,
            ),
          };
        revalidatePath("/app", "layout");
        return {
          token: invitation.data[0].token,
          kind,
          message:
            "Invitation ready. Copy the link and send it yourself. It works for 7 days.",
        };
      }
      case "create-shareable-invitation": {
        const kind = requiredText(data, "kind");
        if (kind !== "guardian" && kind !== "circle")
          throw new Error("validation");
        const invitation = await client.rpc("create_shareable_invitation", {
          p_kind: kind,
          p_scope_id: uuid(data, "scope_id"),
        });
        if (invitation.error)
          return {
            error: membershipError(
              invitation.error.code,
              invitation.error.message,
            ),
          };
        revalidatePath("/app", "layout");
        return {
          token: invitation.data[0].token,
          code: invitation.data[0].code,
          expiresAt: invitation.data[0].expires_at,
          kind,
          message:
            "Shareable invitation ready. Copy or share the code or link. It works once for 7 days.",
        };
      }
      case "create-personal-code-invitation": {
        const kind = requiredText(data, "kind");
        if (kind !== "guardian" && kind !== "circle")
          throw new Error("validation");
        const personalCode = normalizePersonalCode(
          requiredText(data, "personal_code", 32),
        );
        if (!personalCode) {
          return {
            error:
              "Enter a valid personal code (for example, POOL-XXXX-XXXX-XXXX).",
          };
        }
        const invitation = await client.rpc(
          "create_personal_code_invitation",
          {
            p_kind: kind,
            p_scope_id: uuid(data, "scope_id"),
            p_personal_code: personalCode,
          },
        );
        if (invitation.error)
          return {
            error: membershipError(
              invitation.error.code,
              invitation.error.message,
            ),
          };
        if (invitation.data[0]?.status !== "created")
          return { error: personalCodeNotFound };
        revalidatePath("/app", "layout");
        return {
          message:
            "Invitation sent. They’ll see it next time they open Pool, and it expires in 7 days.",
        };
      }
      case "preview-invitation":
      case "accept-invitation": {
        const linkKind = data.get("kind");
        if (
          linkKind !== null &&
          linkKind !== "guardian" &&
          linkKind !== "circle"
        )
          throw new Error("validation");
        const token = requiredText(data, "token", 64);
        if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("validation");
        if (command === "preview-invitation") {
          const preview = await client.rpc("invitation_preview", {
            ...(linkKind ? { p_kind: linkKind } : {}),
            p_token: token,
          });
          if (preview.error)
            return invitationError(
              preview.error.code,
              preview.error.message,
              linkKind ?? undefined,
            );
          const row = preview.data[0];
          return {
            preview: {
              kind: row.kind as "guardian" | "circle",
              name: row.scope_name,
              inviterName: row.inviter_name,
              expires: row.expires_at,
            },
          };
        }
        const effectiveKind = data.get("effective_kind") ?? linkKind;
        if (effectiveKind !== "guardian" && effectiveKind !== "circle")
          throw new Error("validation");
        // Pressing "Join" is the acceptance; the database takes no separate flag.
        const accepted = await client.rpc("accept_invitation", {
          ...(linkKind ? { p_kind: linkKind } : {}),
          p_token: token,
          p_display_name: requiredText(data, "display_name"),
          ...circleFamilyArgs(data, effectiveKind),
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
            effectiveKind,
          );
        }
        await refreshMembership(user.id);
        if (!accepted.data) return checkBeforeRetry;
        void forgetInvitation(pending).catch(() => {});
        return {
          message:
            effectiveKind === "guardian"
              ? "You joined the family"
              : "You joined the circle",
          path: familyPath(accepted.data),
        };
      }
      case "preview-invitation-code":
      case "accept-invitation-code": {
        const code = normalizeInvitationCode(requiredText(data, "code", 32));
        if (!code) {
          return {
            error:
              "Enter a valid invitation code (for example, JOIN-XXXX-XXXX-XXXX).",
          };
        }
        if (command === "preview-invitation-code") {
          const preview = await client.rpc("invitation_preview_code", {
            p_code: code,
          });
          if (preview.error)
            return invitationError(
              preview.error.code,
              preview.error.message,
              undefined,
              invitationCodeNotFound,
            );
          const row = preview.data[0];
          if (row.status === "unavailable")
            return {
              error: invitationCodeNotFound,
              issue: "invite-unavailable",
            };
          if (row.status === "expired_or_used")
            return { error: membershipError("PT410") };
          return {
            preview: {
              kind: row.kind as "guardian" | "circle",
              name: row.scope_name,
              inviterName: row.inviter_name,
              expires: row.expires_at,
            },
          };
        }
        const effectiveKind = requiredText(data, "effective_kind");
        if (effectiveKind !== "guardian" && effectiveKind !== "circle")
          throw new Error("validation");
        const accepted = await client.rpc("accept_invitation_code", {
          p_code: code,
          p_display_name: requiredText(data, "display_name"),
          ...circleFamilyArgs(data, effectiveKind),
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
            effectiveKind,
            invitationCodeNotFound,
          );
        }
        const row = accepted.data[0];
        if (!row || row.status !== "accepted" || !row.family_id) {
          return {
            error: invitationCodeNotFound,
            issue: "invite-unavailable",
          };
        }
        await refreshMembership(user.id);
        void forgetInvitation(pending).catch(() => {});
        return {
          message:
            effectiveKind === "guardian"
              ? "You joined the family"
              : "You joined the circle",
          path: familyPath(row.family_id),
        };
      }
      case "accept-account-invitation": {
        const effectiveKind = requiredText(data, "effective_kind");
        if (effectiveKind !== "guardian" && effectiveKind !== "circle")
          throw new Error("validation");
        const accepted = await client.rpc("accept_account_invitation", {
          p_id: uuid(data, "invitation_id"),
          p_display_name: requiredText(data, "display_name"),
          ...circleFamilyArgs(data, effectiveKind),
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
            effectiveKind,
            "This invitation is no longer available.",
          );
        }
        await refreshMembership(user.id);
        return {
          message:
            effectiveKind === "guardian"
              ? "You joined the family"
              : "You joined the circle",
          path: familyPath(accepted.data),
        };
      }
      case "decline-invitation":
        result = await client.rpc("decline_invitation", {
          p_id: uuid(data, "invitation_id"),
        });
        message = "Invitation declined";
        break;
      case "rotate-personal-code": {
        const rotated = await client.rpc("rotate_personal_code");
        if (rotated.error)
          return {
            error: membershipError(rotated.error.code, rotated.error.message),
          };
        await refreshMembership(user.id);
        return {
          code: rotated.data,
          message: "New personal code ready",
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
