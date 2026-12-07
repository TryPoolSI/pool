import { createTransport } from "npm:nodemailer@10.6.4";
import type { InvitationMessage } from "./handler.ts";

export function createGmailSender(address: string, appPassword: string) {
  const gmail = createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user: address, pass: appPassword },
    disableFileAccess: true,
    disableUrlAccess: true,
  });

  return async (message: InvitationMessage) => {
    const result = await gmail.sendMail({
      ...message,
      from: { name: "Pool", address },
      signal: AbortSignal.timeout(12_000),
    });
    return result.accepted.length === 1 && result.rejected.length === 0;
  };
}
