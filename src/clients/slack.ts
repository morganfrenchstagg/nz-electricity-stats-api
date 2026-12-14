import { env } from "cloudflare:workers";

// failures are logged rather than thrown, so Slack being down doesn't stop the sync that's sending the message
export async function sendSlackMessage(text: string) {
  const url = env.SLACK_WEBHOOK_URL;
  if (!url) {
    console.error("Failed to send Slack message: SLACK_WEBHOOK_URL isn't set");
    return;
  }
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text }),
    });
    if (!response.ok) {
      console.error(`Failed to send Slack message: ${response.status}`);
    }
  } catch (e) {
    console.error("Failed to send Slack message", e);
  }
}
