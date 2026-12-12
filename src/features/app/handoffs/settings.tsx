import { useState } from "react";
import { Switch, View } from "react-native";
import * as UI from "@/ui/elements";
import Link from "@/ui/link";
import { createScreen } from "@/ui/remote";
import { captureFocus } from "@/ui/platform";
import { colors, spacing, styles } from "@/ui/styles";
import { createClient } from "@/lib/supabase/client";
import { notFound } from "@/lib/navigation";
import { rideTime } from "@/lib/rides";
import { useSession } from "@/services/session";
import {
  practiceCommandResult,
  usePracticeSettings,
  type PracticeImpact,
} from "@/services/practice-handoffs";
import { ActionDialog, Disclosure, PageHeading } from "../presentation";

type Choice = {
  circle: string;
  family: string;
  adult: string;
  child?: string;
  version: number;
  enabled: boolean;
  name: string;
};
type ImpactSummary = {
  child_name: string;
  destination: string;
  ends_at: string;
  timezone: string;
};

const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

async function loadSettings({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ circle?: string; child?: string; ride?: string }>;
}) {
  const { id } = await params;
  const { circle, child, ride } = await searchParams;
  if (!uuid.test(id)) notFound();
  const client = createClient();
  const [family, children] = await Promise.all([
    client.from("families").select("id").eq("id", id).maybeSingle(),
    client
      .from("children")
      .select("id,display_name")
      .eq("family_id", id)
      .order("display_name"),
  ]);
  if (family.error || children.error)
    throw new Error("Pool couldn’t load practice handoffs.");
  if (!family.data) notFound();
  return {
    model: {
      familyId: id,
      children: children.data,
      circle,
      child,
      ride: ride && uuid.test(ride) ? ride : undefined,
    },
  };
}

function Settings({
  familyId,
  children,
  circle: initialCircle,
  child: initialChild,
  ride,
}: Awaited<ReturnType<typeof loadSettings>>["model"]) {
  const { user } = useSession();
  const settings = usePracticeSettings(familyId);
  const [pending, setPending] = useState(false);
  const [dialog, setDialog] = useState<{
    choice: Choice;
    impact: PracticeImpact;
    restore: () => void;
  }>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [rides, setRides] = useState<string[]>([]);
  const client = createClient();

  async function preview(choice: Choice) {
    return client
      .rpc("handoff_change_impact", {
        p_family_id: familyId,
        p_circle_id: choice.circle,
        p_adult_family_id: choice.family,
        p_adult_id: choice.adult,
        p_child_id: choice.child,
      })
      .single();
  }

  function close() {
    dialog?.restore();
    setDialog(undefined);
  }

  async function save(
    choice: Choice,
    impact?: PracticeImpact,
    restore = captureFocus(),
  ) {
    const common = {
      p_family_id: familyId,
      p_circle_id: choice.circle,
      p_version: choice.version,
      p_impact: impact?.fingerprint,
    };
    const result = choice.child
      ? await client
          .rpc("set_child_handoff_adult", {
            ...common,
            p_child_id: choice.child,
            p_adult_id: choice.adult,
            p_adult_family_id: choice.family,
            p_approved: choice.enabled,
          })
          .single()
      : await client
          .rpc("set_handoff_availability", {
            ...common,
            p_available: choice.enabled,
          })
          .single();
    const outcome = practiceCommandResult(
      result.error,
      choice.child
        ? choice.enabled
          ? `${choice.name} added.`
          : `${choice.name} removed.`
        : choice.enabled
          ? "Availability saved."
          : "Availability paused.",
    );
    if (result.error?.message === "impact_changed") {
      const latest = await preview(choice);
      if (latest.data) setDialog({ choice, impact: latest.data, restore });
      setError(outcome.error ?? "");
      return;
    }
    setError(outcome.error ?? "");
    if (result.error) return;
    setNotice(outcome.message ?? "");
    setRides(
      result.data && "invalidated_rides" in result.data
        ? result.data.invalidated_rides
        : [],
    );
    close();
  }

  async function change(choice: Choice) {
    if (pending) return;
    const restore = captureFocus();
    setPending(true);
    setError("");
    setNotice("");
    setRides([]);
    try {
      if (choice.enabled) await save(choice, undefined, restore);
      else {
        const result = await preview(choice);
        if (result.error)
          setError(practiceCommandResult(result.error, "").error ?? "");
        else if (result.data.affected_count > 0)
          setDialog({ choice, impact: result.data, restore });
        else await save(choice, result.data, restore);
      }
    } finally {
      setPending(false);
    }
  }

  const back = ride
    ? `/app/rides/${ride}${initialChild && uuid.test(initialChild) ? `?handoff_child=${initialChild}` : ""}`
    : `/app/families/${familyId}`;
  const summaries = (dialog?.impact.summaries ?? []) as ImpactSummary[];
  const circles = [...(settings.data ?? [])].sort(
    (a, b) =>
      Number(b.circle_id === initialCircle) -
      Number(a.circle_id === initialCircle),
  );
  const volunteerFirst = Boolean(initialCircle && !initialChild);
  const availability = (
    <UI.Section>
      <UI.Heading2>When other families need help</UI.Heading2>
      <UI.Paragraph>
        Volunteering shares your name and family with guardians in that circle.
        You choose whether to accept each request.
      </UI.Paragraph>
      {settings.data?.length === 0 && (
        <UI.Paragraph>
          You can offer to help after your family joins a circle.
        </UI.Paragraph>
      )}
      {circles.map((circle) => (
        <View key={circle.circle_id} style={{ paddingVertical: spacing.sm }}>
          <UI.Heading3>{circle.circle_name}</UI.Heading3>
          <View style={[styles.row, { minHeight: 44 }]}>
            <UI.Small style={{ flex: 1 }}>
              Families can ask me to meet children at practice
            </UI.Small>
            <Switch
              accessibilityLabel={`Families in ${circle.circle_name} can ask me to meet children at practice`}
              style={{ minWidth: 44, minHeight: 44 }}
              disabled={pending || !user}
              value={circle.available}
              onValueChange={(enabled) => {
                if (user)
                  void change({
                    circle: circle.circle_id,
                    adult: user.id,
                    family: familyId,
                    version: circle.availability_version,
                    enabled,
                    name: "",
                  });
              }}
            />
          </View>
        </View>
      ))}
    </UI.Section>
  );
  return (
    <>
      <PageHeading title="Practice handoffs" />
      <Link className="button secondary" href={back}>
        {ride ? "Return to ride" : "Back to my family"}
      </Link>
      {settings.isError && (
        <UI.Paragraph role="alert">{settings.error.message}</UI.Paragraph>
      )}
      {settings.isPending && <UI.Loading />}
      {!!error && !dialog && <UI.Paragraph role="alert">{error}</UI.Paragraph>}
      {!!notice && <UI.Paragraph role="status">{notice}</UI.Paragraph>}
      {rides.map((id, index) => (
        <Link key={id} className="button secondary" href={`/app/rides/${id}`}>
          {rides.length === 1
            ? "Review affected ride"
            : `Review affected ride ${index + 1}`}
        </Link>
      ))}
      {volunteerFirst && availability}
      <UI.Section>
        <UI.Heading2>Who can meet my children</UI.Heading2>
        <UI.Paragraph>
          These are people your family can ask. You’ll still choose someone for
          each ride, and they’ll need to say yes.
        </UI.Paragraph>
        <UI.Paragraph>
          Guardians in your family share these choices. Pool confirms their
          email and circle membership. Choose someone you know and trust.
        </UI.Paragraph>
        {!children.length && (
          <UI.Paragraph>
            Your family hasn’t added any children yet.
          </UI.Paragraph>
        )}
        {children.length > 0 && settings.data?.length === 0 && (
          <UI.Paragraph>
            Family guardians only. Your family can add trusted adults after
            joining a circle.
          </UI.Paragraph>
        )}
        {children.map((child) => (
          <Disclosure
            key={child.id}
            title={child.display_name}
            open={initialChild === child.id || children.length === 1}
          >
            {settings.data?.map((circle) => {
              const adults = circle.adults.filter(
                (adult) =>
                  adult.available ||
                  adult.approvals?.some(
                    (approval) =>
                      approval.child_id === child.id && approval.approved,
                  ),
              );
              const approved = adults.filter((adult) =>
                adult.approvals?.some(
                  (approval) =>
                    approval.child_id === child.id && approval.approved,
                ),
              );
              return (
                <Disclosure
                  key={circle.circle_id}
                  title={circle.circle_name}
                  open={
                    initialCircle === circle.circle_id ||
                    settings.data?.length === 1
                  }
                >
                  <UI.Paragraph>
                    {approved.length
                      ? approved.map((adult) => adult.name).join(", ")
                      : "Family guardians only"}
                  </UI.Paragraph>
                  {!adults.some((adult) => adult.available) && (
                    <UI.Paragraph>
                      Other adults can offer to help from their Practice
                      handoffs settings.
                    </UI.Paragraph>
                  )}
                  <UI.List>
                    {adults.map((adult) => {
                      const approval = adult.approvals?.find(
                        (item) => item.child_id === child.id,
                      );
                      const enabled = !!approval?.approved;
                      return (
                        <UI.ListItem key={adult.adult_id}>
                          <View style={{ gap: spacing.xs }}>
                            <UI.Strong>{adult.name}</UI.Strong>
                            <UI.Small>
                              {adult.family_name}
                              {!adult.available ? " · Unavailable" : ""}
                            </UI.Small>
                            <UI.Button
                              className="quiet"
                              disabled={pending}
                              onPress={() =>
                                void change({
                                  circle: circle.circle_id,
                                  adult: adult.adult_id,
                                  family: adult.family_id,
                                  child: child.id,
                                  version: approval?.version ?? 0,
                                  enabled: !enabled,
                                  name: adult.name,
                                })
                              }
                            >
                              {enabled
                                ? `Remove ${adult.name}`
                                : `Add ${adult.name}`}
                            </UI.Button>
                          </View>
                        </UI.ListItem>
                      );
                    })}
                  </UI.List>
                </Disclosure>
              );
            })}
          </Disclosure>
        ))}
      </UI.Section>
      {!volunteerFirst && availability}
      <ActionDialog
        title={
          dialog?.choice.child ? "Remove trusted adult" : "Pause availability"
        }
        controlledOpen={!!dialog}
        onClose={close}
      >
        {dialog && (
          <>
            <UI.Paragraph role="status">
              {dialog.impact.affected_count === 1
                ? "This ends 1 meeting plan."
                : `This ends ${dialog.impact.affected_count} meeting plans.`}{" "}
              Started trips stay as planned.
            </UI.Paragraph>
            {summaries.map((summary, index) => (
              <UI.Paragraph key={index}>
                {summary.child_name} · {summary.destination} ·{" "}
                {rideTime(summary.ends_at, summary.timezone)}
              </UI.Paragraph>
            ))}
            {!!error && <UI.Paragraph role="alert">{error}</UI.Paragraph>}
            <UI.Button
              className="danger"
              disabled={pending}
              onPress={async () => {
                setPending(true);
                setError("");
                try {
                  await save(dialog.choice, dialog.impact, dialog.restore);
                } finally {
                  setPending(false);
                }
              }}
            >
              {dialog.choice.child
                ? "Remove trusted adult"
                : "Pause availability"}
            </UI.Button>
          </>
        )}
      </ActionDialog>
    </>
  );
}

export function PracticeSettingsLink({
  familyId,
  circleId,
}: {
  familyId?: string;
  circleId?: string;
}) {
  const settings = usePracticeSettings(familyId);
  if (!familyId) return null;
  if (circleId) {
    const available = settings.data?.find(
      (circle) => circle.circle_id === circleId,
    )?.available;
    return (
      <Link
        className="button quiet"
        href={`/app/families/${familyId}/handoffs?circle=${circleId}`}
      >
        {available
          ? "Manage practice handoffs"
          : "Offer to meet children at practice"}
      </Link>
    );
  }
  const trusted = settings.data?.some((circle) =>
    circle.adults.some((adult) =>
      adult.approvals?.some((approval) => approval.approved),
    ),
  );
  const volunteering = settings.data?.some((circle) => circle.available);
  return (
    <UI.Section>
      <Link
        className="button quiet"
        href={`/app/families/${familyId}/handoffs`}
      >
        Practice handoffs
      </Link>
      {settings.data && (
        <UI.Small style={{ color: colors.muted }}>
          {trusted ? "Trusted adults saved" : "Family guardians only"} ·{" "}
          {volunteering ? "Offering to help" : "Not offering to help"}
        </UI.Small>
      )}
    </UI.Section>
  );
}

function ScopedSettings(
  model: Awaited<ReturnType<typeof loadSettings>>["model"],
) {
  const { user } = useSession();
  return <Settings key={`${user?.id}:${model.familyId}`} {...model} />;
}

export default createScreen(loadSettings, (model) => (
  <ScopedSettings {...model} />
));
