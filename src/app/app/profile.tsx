import { Redirect } from "expo-router";
import { ACCOUNT_PATH } from "@/lib/auth/paths";

export default function ProfileRedirect() {
  return <Redirect href={ACCOUNT_PATH} />;
}
