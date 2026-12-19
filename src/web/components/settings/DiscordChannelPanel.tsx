import { useCallback, useEffect, useState } from "react";
import { useCopyFeedback } from "../../hooks/useCopyFeedback.js";
import { plainErrorMessage } from "../../lib/api-errors.js";
import { type ChannelStats, type NotificationChannelRecord, api } from "../../lib/api.js";

const field = "block w-full rounded border border-border bg-background px-3 py-2 mt-1";
const button = "rounded border border-border px-3 py-1 hover:bg-muted disabled:opacity-50";
type Entry = NotificationChannelRecord & { stats?: ChannelStats };

/** Ids separated by commas or white space. The server judges them; this only splits. */
function parseReviewerIds(text: string): string[] {
	return text.split(/[\s,]+/).filter(Boolean);
}

export function DiscordChannelPanel() {
	const endpoint = `${window.location.origin}/api/v1/channels/discord/interactions`;
	const { copy } = useCopyFeedback();
	const [channels, setChannels] = useState<Entry[]>([]);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const load = useCallback(async () => {
		const result = await api.getChannels();
		const discord = result.channels.filter((channel) => channel.kind === "discord");
		const entries = await Promise.all(
			discord.map(async (channel) => {
				const stats = await api.getChannelStats(channel.id).catch(() => null);
				return { ...channel, stats: stats?.stats };
			}),
		);
		setChannels(entries);
	}, []);

	useEffect(() => {
		load().catch((error) => setMessage(plainErrorMessage(error)));
	}, [load]);

	async function run(action: () => Promise<unknown>, success: string) {
		setBusy(true);
		setMessage("");
		try {
			await action();
			await load();
			setMessage(success);
		} catch (error) {
			setMessage(plainErrorMessage(error));
		} finally {
			setBusy(false);
		}
	}

	function remove(channel: Entry) {
		const count = channel.stats?.assignedSessionCount;
		const warning =
			count === undefined
				? "Assigned sessions may stop receiving notifications."
				: `${count} assigned sessions will lose this destination.`;
		if (window.confirm(`Delete ${channel.label}? ${warning}`)) {
			run(() => api.deleteChannel(channel.id), "Channel deleted.");
		}
	}

	return (
		<fieldset disabled={busy} className="mt-3 space-y-4 text-sm">
			<p>
				Use a webhook owned by your Discord application, so the messages can carry buttons. Enroll
				the channel first, then save this public HTTPS Interactions Endpoint URL in the Discord
				Developer Portal. The channel stays unverified, and no button works, until Discord has
				pinged that URL with your application's key.
			</p>
			<div className="flex flex-wrap items-center gap-2">
				<code className="break-all text-xs">{endpoint}</code>
				<button type="button" className={button} onClick={() => copy(endpoint)}>
					Copy URL
				</button>
			</div>
			<p className="text-xs text-muted-foreground">
				Minimal hides prompts and allows declines only. Full shows redacted prompts and report
				notes. Only the reviewers you list can use the buttons, and only from the server and channel
				the webhook posts to; a click from anyone else is refused. A reviewer acts with the channel
				owner’s permissions, so list only people you trust to release a prompt to an agent.
			</p>
			<form
				className="grid gap-3 sm:grid-cols-2"
				onSubmit={(event) => {
					event.preventDefault();
					const form = event.currentTarget;
					const data = new FormData(form);
					const read = (key: string) => String(data.get(key) ?? "").trim();
					run(async () => {
						await api.createChannel({
							kind: "discord",
							label: read("label"),
							webhookUrl: read("webhookUrl"),
							publicKey: read("publicKey"),
							reviewerIds: parseReviewerIds(read("reviewerIds")),
							detail: read("detail") === "full" ? "full" : "minimal",
						});
						form.reset();
					}, "Channel enrolled. Save the endpoint in Discord to verify it, then send a test.");
				}}
			>
				<label>
					Label (optional)
					<input className={field} name="label" maxLength={80} />
				</label>
				<label>
					Webhook URL
					<input className={field} name="webhookUrl" type="password" autoComplete="off" required />
				</label>
				<label>
					Application public key
					<input className={field} name="publicKey" pattern="[a-fA-F0-9]{64}" required />
				</label>
				<label>
					Reviewer Discord user ids
					<input
						className={field}
						name="reviewerIds"
						placeholder="123456789012345678, 234567890123456789"
						autoComplete="off"
						required
					/>
					<span className="text-xs text-muted-foreground">
						1 to 10 numeric ids, separated by commas or spaces. Turn on Developer Mode in Discord,
						then right-click a user and choose Copy User ID.
					</span>
				</label>
				<label>
					Message detail
					<select className={field} name="detail">
						<option value="minimal">Minimal</option>
						<option value="full">Full</option>
					</select>
				</label>
				<button type="submit" className={`${button} self-end py-2`}>
					Enroll Discord channel
				</button>
			</form>
			<output className="block">{message}</output>
			{channels.map((channel) => {
				const { id, label, config, stats } = channel;
				const full = config?.detail === "full";
				return (
					<div key={id} className="space-y-2 border-t border-border pt-3">
						<strong>{label}</strong>
						<p className="text-xs text-muted-foreground">
							Webhook {String(config?.webhookHint)} · Key {String(config?.publicKeyHint)} ·{" "}
							{String(config?.reviewerCount ?? 0)} reviewer(s)
						</p>
						{!channel.verifiedAt && (
							<p className="text-xs">
								Not verified yet. Save the endpoint in the Discord Developer Portal; until Discord
								pings it, this channel sends nothing and no button works.
							</p>
						)}
						{channel.needsRelink === "unowned_channel" && (
							<p>Unowned channel. Enroll again as a team member to enable approvals.</p>
						)}
						<p className="text-xs">
							{stats
								? `${stats.assignedSessionCount} sessions · ${stats.hitlOpen} open · ${stats.hitlResolved} resolved`
								: "Stats unavailable"}
						</p>
						<div className="flex flex-wrap items-center gap-2">
							<select
								aria-label={`Message detail for ${label}`}
								className={button}
								value={full ? "full" : "minimal"}
								onChange={(event) => {
									const detail = event.target.value === "full" ? "full" : "minimal";
									run(() => api.updateChannelConfig(id, { detail }), "Detail updated.");
								}}
							>
								<option value="minimal">Minimal</option>
								<option value="full">Full</option>
							</select>
							<button
								type="button"
								className={button}
								onClick={() => run(() => api.testChannel(id), "Test sent.")}
							>
								Test
							</button>
							<button type="button" className={button} onClick={() => remove(channel)}>
								Delete
							</button>
						</div>
						<form
							className="flex flex-wrap items-center gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								const form = event.currentTarget;
								const ids = parseReviewerIds(String(new FormData(form).get("reviewerIds") ?? ""));
								run(async () => {
									await api.updateChannelConfig(id, { reviewerIds: ids });
									form.reset();
								}, "Reviewers replaced.");
							}}
						>
							<input
								className={`${field} mt-0 w-auto min-w-64 flex-1`}
								name="reviewerIds"
								aria-label={`Replace reviewers for ${label}`}
								placeholder="New reviewer ids (replaces the list)"
								autoComplete="off"
								required
							/>
							<button type="submit" className={button}>
								Replace reviewers
							</button>
						</form>
					</div>
				);
			})}
		</fieldset>
	);
}
