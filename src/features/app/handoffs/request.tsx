import { useState } from "react";
import * as UI from "@/ui/elements";
import Link from "@/ui/link";
import { CommandForm } from "@/ui/command-form";
import { createScreen } from "@/ui/remote";
import { createClient } from "@/lib/supabase/client";
import { rideTime } from "@/lib/rides";
import { newRequestId } from "@/lib/request-id";
import {
  practiceCommandResult,
  type PracticeTask,
} from "@/services/practice-handoffs";
import { HandoffForm } from "../handoff-form";
import { PageHeading, StatusBadge } from "../presentation";

const today = (
  <Link className="button secondary" href="/app/attention">
    Back to Today
  </Link>
);
const unavailable = (
  <>
    <PageHeading title="Request unavailable" />
    <UI.Paragraph>This practice handoff is no longer available.</UI.Paragraph>
    {today}
  </>
);

async function loadRequest({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
    return { early: unavailable };
  const result = await createClient()
    .rpc("handoff_request_detail", { p_request_id: id })
    .maybeSingle();
  if (result.error && !["PT401", "PT404"].includes(result.error.code)) {
    // Drop previously displayed recipient details when refresh fails.
    return {
      early: (
        <>
          <PageHeading title="Practice handoff" />
          <UI.Paragraph role="alert">
            Pool couldn’t refresh this request.
          </UI.Paragraph>
          {today}
        </>
      ),
    };
  }
  return result.data ? { model: result.data } : { early: unavailable };
}

function Reply({
  task,
  action,
  label,
}: {
  task: PracticeTask;
  action: "accept" | "decline" | "withdraw";
  label: string;
}) {
  const [commandId] = useState(newRequestId);
  return (
    <CommandForm
      compact
      after="toast"
      label={label}
      secondary={action !== "accept"}
      action={async () => {
        const result = await createClient().rpc("respond_handoff", {
          p_command_id: commandId,
          p_request_id: task.request_id,
          p_version: task.handoff_version,
          p_action: action,
        });
        return practiceCommandResult(
          result.error,
          action === "accept" ? "Practice handoff accepted" : "Reply sent",
        );
      }}
    />
  );
}

export function taskAction(task: PracticeTask) {
  if (task.can_answer) return "Reply to request";
  if (task.can_confirm) return "Confirm receipt";
  if (task.state === "picked_up") return "On the way";
  return "Meeting at practice";
}

function Request({ task }: { task: PracticeTask }) {
  if (task.state === "completed")
    return (
      <>
        <PageHeading title="Handoff complete" />
        <UI.Paragraph role="status">
          Receipt confirmed {rideTime(task.completed_at, task.timezone)}.
        </UI.Paragraph>
        {today}
      </>
    );
  const started = !task.can_answer && !task.can_withdraw;
  const key = `${task.request_id}:${task.handoff_version}`;
  return (
    <>
      <PageHeading title={`Meet ${task.child_name} at practice`} />
      <UI.Section>
        <UI.Box aria-live="polite">
          <StatusBadge
            tone={
              task.can_answer || task.can_confirm ? "attention" : "positive"
            }
          >
            {taskAction(task)}
          </StatusBadge>
        </UI.Box>
        <UI.Paragraph>{`${task.guardian_name} · ${task.family_name} · ${task.circle_name}`}</UI.Paragraph>
        <UI.Strong>{task.destination_summary}</UI.Strong>
        {task.destination && <UI.Paragraph>{task.destination}</UI.Paragraph>}
        <UI.Paragraph>
          Drop-off {rideTime(task.ends_at, task.timezone)}
        </UI.Paragraph>
        {task.can_answer ? (
          <>
            <UI.Paragraph>
              Reply by {rideTime(task.reply_deadline, task.timezone)}.
            </UI.Paragraph>
            <UI.Paragraph>
              Say yes if you can be at the destination. You’ll confirm
              separately when {task.child_name} is with you.
            </UI.Paragraph>
            <Reply
              key={`accept:${key}`}
              task={task}
              action="accept"
              label={`I can meet ${task.child_name}`}
            />
            <Reply
              key={`decline:${key}`}
              task={task}
              action="decline"
              label="I can’t"
            />
          </>
        ) : (
          <>
            <UI.Paragraph>
              {task.driver_name
                ? `${task.driver_name} is driving.`
                : "Driver still needed."}
            </UI.Paragraph>
            {task.can_withdraw && (
              <Reply
                key={`withdraw:${key}`}
                task={task}
                action="withdraw"
                label="I can’t make it"
              />
            )}
            {started && task.state === "accepted" && (
              <UI.Paragraph>
                Waiting for {task.child_name} to be picked up.
              </UI.Paragraph>
            )}
            {started && (
              <UI.Paragraph>
                If you can’t make it, contact the driver and family directly.
              </UI.Paragraph>
            )}
            {task.can_confirm && (
              <>
                <UI.Heading2
                  id={`journey-${task.ride_id}-${task.child_id}`}
                  tabIndex={-1}
                >
                  Arrived
                </UI.Heading2>
                <UI.Paragraph>
                  Tap when {task.child_name} is with you.
                </UI.Paragraph>
                <HandoffForm
                  key={`receipt:${key}`}
                  command="confirmHandoff"
                  label={`I have ${task.child_name}`}
                  fields={{
                    ride_id: task.ride_id,
                    child_id: task.child_id,
                    revision: String(task.ride_revision),
                    version: String(task.handoff_version),
                  }}
                />
              </>
            )}
          </>
        )}
      </UI.Section>
      {today}
    </>
  );
}

export default createScreen(loadRequest, (task) => <Request task={task} />);
